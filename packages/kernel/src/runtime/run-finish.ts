import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { z } from "zod";
import { AutomationRunTracker } from "../automations/run-tracker.js";
import { agentIdOf } from "../conversations/conversation-agent.js";
import { type AppendEvent, EventLog } from "../conversations/event-log.js";
import type { ConversationEvent } from "../conversations/events.js";
import { pauseQueueIn } from "../conversations/queue.js";
import { oweRunLifecycleFor } from "../extensions/run-lifecycle-owe.js";
import { GitRunEnd, oweGitFetchAudit } from "../git/run-end.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { recordRun } from "../infra/metrics/kernel-metrics.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { ApprovalsService } from "../tools/approvals.service.js";
import { ToolPipeline } from "../tools/pipeline.js";
import { QuestionsService } from "../tools/questions.service.js";
import { oweIdleCompaction } from "./idle-compaction-jobs.js";
import { assistantIdemKey } from "./model-call.js";
import {
  ACTIVE_RUN_STATUSES,
  lockWaitRowsIn,
  oweEnsureRun,
  TERMINAL_STATUSES,
  type TerminalStatus,
} from "./run-jobs.js";
import { isLive } from "./run-liveness.js";
import { pairStoppedForks } from "./subagents/skill-fork.js";
import { oweDeliverToParent, oweStopChildren } from "./subagents/tree-jobs.js";

// Only display fields are needed to format a recorded result. A missing or malformed
// assistant input must never prevent a run from ending.
const commandInput = z
  .object({
    command: z.string().catch(""),
    description: z.string().optional().catch(undefined),
    timeout: z.number().optional().catch(undefined),
  })
  .catch({ command: "" });

export interface FinishRunArgs {
  conversationId: string;
  runId: string;
  status: TerminalStatus;
  /** loop 吸收到的位置；null 表示未知（仍至少推进到触发消息）。 */
  consumed: number | null;
  /** 终态事件（run_finished / run_failed / run_aborted），幂等键为 `<type>:<runId>`。 */
  event: Pick<AppendEvent, "type" | "payload">;
  /**
   * consumed_seq 是否至少推进到 `runs.trigger_seq`，默认 true（失败、中止、完成）。
   * 超时（max_duration）传 false：loop 没吸收的消息没有被回复，必须留给下一轮（R34）。
   */
  floorToTrigger?: boolean;
  /**
   * The idle compaction intent of a chat run that passed the arm decision (idle compaction spec
   * §4.2, S4): computed by the run worker before the finish, outside any transaction
   * (`IdleArm.decide`). The `idle-compaction` job is owed only when this call writes the terminal
   * event, with `armedSeq` = that event's seq.
   */
  idleCompaction?: IdleCompactionIntent;
}

/**
 * What {@link FinishRunArgs.idleCompaction} carries (`runAt` and `expiresAt` in epoch ms), by the
 * job's mode (compaction model spec §6.2): a cache-mode job carries the armed call and its expiry,
 * a compaction-model job only its due time.
 */
export type IdleCompactionIntent =
  | { orgId: string; mode: "cache"; cacheCallSeq: number; expiresAt: number; runAt: number }
  | { orgId: string; mode: "compaction_model"; runAt: number };

/**
 * Writes runs' terminal states (one instance; the run worker, the run queue's orphan abort, the
 * `run-orphan-check`, the waits and the eval replays finish runs through it).
 */
@Injectable()
export class RunFinish {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(EventLog) private readonly eventLog: EventLog,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** An automation's run follows its kernel run's end in the same transaction (spec §6). */
    @Inject(AutomationRunTracker)
    private readonly taskRuns: Pick<AutomationRunTracker, "onRunFinished">,
    /** The run's git tickets are revoked after the commit (its fetch summaries are owed). */
    @Inject(GitRunEnd) private readonly gitRunEnd: Pick<GitRunEnd, "revokeTickets" | "hasFetches">,
    @Inject(ServiceNetworks) private readonly grantNetworks: Pick<ServiceNetworks, "invalidate">,
    /** The run's end owes the conversation's ensure-run backstop (transactional outbox spec §6). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    /** A finished run's pending approvals are cancelled in its terminal transaction. */
    @Inject(ApprovalsService) private readonly approvals: Pick<ApprovalsService, "cancelPendingIn">,
    /** ... and its pending input requests. */
    @Inject(QuestionsService) private readonly questions: Pick<QuestionsService, "cancelPendingIn">,
    @Inject(ToolPipeline) private readonly pipeline: Pick<ToolPipeline, "recoverBashIn">,
  ) {}

  /**
   * 在调用方的事务内写运行的终态：会话行锁 → 运行仍未结束才写终态事件、推进 `consumed_seq`、更新 `runs.status`。
   * It also owes the conversation's ensure-run backstop under the terminal event's seq, and the
   * `idle-compaction` job when the caller passed an armed intent (`idleCompaction`).
   *
   * A finished run waits on nothing: its pending approvals and input requests (one asked just
   * before the run failed, while it was still `running`) are cancelled before its terminal event
   * (`approval_decided` / `question_answered` with `cancelled`). Lock order, as every path that
   * writes them: the conversation row, the run's approval and input request rows, the run row.
   *
   * Sub-agents (transactional outbox spec §6): before the terminal event the run's open fork
   * invocation gets its report (`pairStoppedForks`; an `Agent` call has its result from its
   * dispatch), so no terminal path leaves an open call. After it, the stops and the delivery the
   * run's end causes are owed here (runtime/subagents/tree-jobs.ts), the caller still doing them
   * right after its commit: `stop-tree` when an active fork child remains or a run a person
   * stopped (a root's or a sub-agent's) has sub-agents below it, `deliver-to-parent` for a sub-agent's run. The
   * delivery is a job, not written here: this transaction holds the child's conversation and run
   * rows, and the parent's conversation row comes first in the dispatch's lock order (parent
   * conversation, parent run, budget run, child conversation).
   * 返回终态事件的 seq；运行已是终态（例如已被其他副本标记失败）→ 返回 null，什么都不写。
   *
   * `consumed_seq = GREATEST(consumed_seq, consumed, runs.trigger_seq)`：不回退，且失败 / 中止 / 完成都至少
   * 消费到触发该运行的消息——否则结束时的 ensureRun 会对同一条消息无限重试（失败）或卡住会话。
   * 超时（`floorToTrigger: false`）只取 `GREATEST(consumed_seq, consumed)`：没吸收的消息留给下一轮（R34）。
   * Lock order as `RunQueue.ensureRun` and the decisions take it: the conversation row, the run's
   * approval and input request rows, the run row; they never deadlock with each other.
   * 调用方在提交后对非 null 的返回值调用 {@link notifyFinished}。
   */
  // org-filter: ends a run by its kernel-resolved run and conversation ids (worker claim, stop and
  // decision paths that checked the org); the conversation's own org is read here
  @Transactional({ propagation: "mandatory" })
  async finishIn(a: FinishRunArgs): Promise<number | null> {
    const t = this.kdb.db;
    const conv = await t
      .selectFrom("conversations")
      .select((eb) => [
        "kind",
        "org_id",
        "device_id",
        "deleted_at",
        "agent_id",
        "subject",
        eb
          .exists(
            eb
              .selectFrom("orgs")
              .select("orgs.id")
              .whereRef("orgs.id", "=", "conversations.org_id")
              .where("orgs.deleted_at", "is", null),
          )
          .as("org_live"),
      ])
      .where("id", "=", a.conversationId)
      .forUpdate()
      .executeTakeFirst();
    const pending = await lockWaitRowsIn(t, a.runId);
    const run = await t
      .selectFrom("runs")
      .select(["status", "agent_version", "trigger_account_id", "compact", "compact_origin"])
      .where("id", "=", a.runId)
      .forUpdate()
      .executeTakeFirst();
    if (!run || TERMINAL_STATUSES.has(run.status)) return null;
    if (pending.approvals) await this.approvals.cancelPendingIn(a.runId);
    if (pending.questions) await this.questions.cancelPendingIn(a.runId);
    if (conv) await this.recoverCommands(a, conv.org_id, run.trigger_account_id);
    await pairStoppedForks(t, this.eventLog, a.runId);
    const [ev] = await this.eventLog.appendIn(a.conversationId, [
      { ...a.event, runId: a.runId, idemKey: `${a.event.type}:${a.runId}` },
    ]);
    // a root run a person stopped holds the root's tree (agent map spec §6, acceptance
    // 2026-11-13): marked with its terminal state, under the same row lock, so no wake decided
    // after this commit starts the root from a sub-agent's delivery
    const holdTree = conv?.kind === "chat" && personStopped(a.event);
    await t
      .updateTable("conversations")
      .set({
        ...(holdTree && { tree_stopped_at: sql<Date>`now()` }),
        consumed_seq:
          a.floorToTrigger === false
            ? sql`GREATEST(consumed_seq, ${a.consumed ?? 0}::bigint)`
            : sql`GREATEST(consumed_seq, ${a.consumed ?? 0}::bigint, (SELECT r.trigger_seq FROM capybara.runs r WHERE r.id = ${a.runId}))`,
      })
      .where("id", "=", a.conversationId)
      .execute();
    await t
      .updateTable("runs")
      .set({ status: a.status, finished_at: sql`now()`, execution_id: null })
      .where("id", "=", a.runId)
      .execute();
    if (conv?.device_id)
      await this.grantNetworks.invalidate(conv.org_id, conv.device_id, a.conversationId);
    await this.taskRuns.onRunFinished(a.runId, a.status, failureMessage(a.event));
    // the subject's plugin hears of the end in this transaction (observe-only, delivered later);
    // a compact run was never announced, so it has no end to tell
    if (conv?.subject && !run.compact) {
      await oweRunLifecycleFor(
        t,
        this.outbox,
        {
          orgId: conv.org_id,
          conversationId: a.conversationId,
          runId: a.runId,
          agentId: agentIdOf(conv),
          agentVersion: run.agent_version,
          accountId: run.trigger_account_id,
          subject: conv.subject,
        },
        { phase: lifecyclePhase(a.status) },
      );
    }
    // the terminal status is committed first, then the tickets go (the one place runs end)
    afterCommit(() => recordRun(a.status));
    afterCommit(() => this.gitRunEnd.revokeTickets(a.runId));
    // the run's `git.fetch` summaries are audit: owed here, so a crash after the commit keeps them
    if (conv && (await this.gitRunEnd.hasFetches(a.runId))) {
      await oweGitFetchAudit(this.outbox, a.runId, conv.org_id);
    }
    // a failed or stopped run pauses the queued messages until the person resumes (spec §5.7);
    // an idle compact run never does (idle compaction spec §5.2, S3): preempted by input, that
    // input (a queued message among them) goes out next; failed or stopped, its end is not in the
    // timeline, so a pause would have no visible cause
    if (a.status !== "completed" && run.compact_origin !== "idle") {
      await pauseQueueIn(t, a.conversationId);
    }
    const seq = (ev as ConversationEvent).seq;
    if (conv) await this.owePostFinishJobs(a, conv, seq);
    return seq;
  }

  private async owePostFinishJobs(
    a: FinishRunArgs,
    conv: { kind: string; org_id: string; deleted_at: Date | null; org_live: unknown },
    seq: number,
  ): Promise<void> {
    if (!conv.org_live) return;
    const live = isLive(conv.deleted_at);
    // what arrived during the run starts the next one after the commit (the run worker's post-job
    // ensureRun); owed here too, for when that never happens (an eval's hidden conversation never
    // starts runs)
    if (live && (conv.kind === "chat" || conv.kind === "subagent")) {
      await oweEnsureRun(this.outbox, a.conversationId, seq, conv.org_id);
    }
    // the idle compaction job armed for this run's end (idle compaction spec §4.2, S4): due before
    // the prompt cache expires (cache mode) or `idleDelayMinutes` after the run (compaction-model
    // mode), stale as soon as anything but a run-less side-call usage follows
    if (
      a.idleCompaction !== undefined &&
      live &&
      conv.kind === "chat" &&
      a.idleCompaction.orgId === conv.org_id
    ) {
      const intent = a.idleCompaction;
      const job = {
        orgId: intent.orgId,
        conversationId: a.conversationId,
        runId: a.runId,
        armedSeq: seq,
      };
      await oweIdleCompaction(
        this.outbox,
        intent.mode === "cache"
          ? {
              ...job,
              mode: "cache",
              cacheCallSeq: intent.cacheCallSeq,
              expiresAt: intent.expiresAt,
            }
          : { ...job, mode: "compaction_model" },
        intent.runAt,
      );
    }
    await this.oweTreeWork(a, conv.kind, conv.org_id);
  }

  /** Under both terminal locks, pair each started Bash call once, including repeated attempts. */
  private async recoverCommands(
    { conversationId, runId }: FinishRunArgs,
    orgId: string,
    accountId: string,
  ) {
    const starts = await this.kdb.db
      .selectFrom("conversation_events as start")
      .select("start.payload")
      .where("start.org_id", "=", orgId)
      .where("start.conversation_id", "=", conversationId)
      .where("start.run_id", "=", runId)
      .where("start.type", "=", "tool_call_started")
      .where(sql<boolean>`start.payload->>'toolKey' = 'Bash'`)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("conversation_events as result")
              .select("result.seq")
              .whereRef("result.org_id", "=", "start.org_id")
              .whereRef("result.conversation_id", "=", "start.conversation_id")
              .whereRef("result.run_id", "=", "start.run_id")
              .where("result.type", "=", "tool_result")
              .where(sql<boolean>`result.payload->>'callId' = start.payload->>'callId'`),
          ),
        ),
      )
      .orderBy("start.seq")
      .execute();
    const seen = new Set<string>();
    for (const row of starts) {
      const { step, callId } = row.payload as { step: number; callId: string };
      if (typeof callId !== "string" || !Number.isSafeInteger(step) || step < 0 || seen.has(callId))
        continue;
      seen.add(callId);
      const msg = await this.eventLog.findByIdem(conversationId, assistantIdemKey(runId, step));
      const call =
        msg?.type === "assistant_message" && Array.isArray(msg.payload?.content)
          ? msg.payload.content.find((b) => b?.type === "tool_call" && b.id === callId)
          : undefined;
      await this.pipeline.recoverBashIn(
        { orgId, accountId, conversationId, runId, step },
        {
          id: callId,
          input: commandInput.parse(call?.type === "tool_call" ? call.input : undefined),
        },
      );
    }
  }

  /** {@link finishIn}'s owed stops and delivery of a run's sub-agent tree. */
  private async oweTreeWork(a: FinishRunArgs, kind: string, orgId: string): Promise<void> {
    const t = this.kdb.db;
    if (kind === "subagent") await oweDeliverToParent(this.outbox, a.runId, orgId);
    const forkChild = await t
      .selectFrom("subagent_dispatches as sd")
      .innerJoin("runs as cr", "cr.id", "sd.child_run_id")
      .select("sd.child_run_id")
      .where("sd.parent_run_id", "=", a.runId)
      .where("sd.for_skill", "=", true)
      .where("cr.status", "in", ACTIVE_RUN_STATUSES)
      .limit(1)
      .executeTakeFirst();
    // a root's too (agent map spec §6, changed in acceptance 2026-11-13)
    const stoppedWithChildren =
      personStopped(a.event) &&
      (await t
        .selectFrom("conversations")
        .select("id")
        .where("parent_conversation_id", "=", a.conversationId)
        .where("org_id", "=", orgId)
        .where("kind", "=", "subagent")
        .limit(1)
        .executeTakeFirst()) !== undefined;
    if (forkChild || stoppedWithChildren) await oweStopChildren(this.outbox, a.runId, orgId);
  }

  /** 自开事务写终态并在提交后发布会话通知；返回值同 {@link finishIn}。 */
  async finish(a: FinishRunArgs): Promise<number | null> {
    const toSeq = await this.finishOwn(a);
    if (toSeq !== null) await notifyFinished(this.eventLog, a.conversationId, toSeq, a.status);
    return toSeq;
  }

  @Transactional({ propagation: "requires_new" })
  private finishOwn(a: FinishRunArgs): Promise<number | null> {
    return this.finishIn(a);
  }
}

function lifecyclePhase(status: TerminalStatus): "finished" | "aborted" | "failed" {
  if (status === "completed") return "finished";
  if (status === "aborted") return "aborted";
  return "failed";
}

/**
 * A `run_aborted` a person caused (an account and no `detail`): a run stopped that way stops its
 * descendants (`Waits.stopDescendantsOfStopped`, agent map spec §6; a root's, those of its windows).
 */
function personStopped(event: FinishRunArgs["event"]): boolean {
  if (event.type !== "run_aborted") return false;
  const p = event.payload as { byAccountId?: unknown; detail?: unknown } | undefined;
  return typeof p?.byAccountId === "string" && p.detail === undefined;
}

/** The message of a `run_failed` event's error, for the task run (undefined otherwise). */
function failureMessage(event: FinishRunArgs["event"]): string | undefined {
  if (event.type !== "run_failed") return undefined;
  const m = (event.payload as { error?: { message?: unknown } } | undefined)?.error?.message;
  return typeof m === "string" ? m : undefined;
}

/**
 * After a terminal event committed: notify the log, and for a failed or stopped run also send
 * `changed: queue` (the queue may have paused).
 */
export async function notifyFinished(
  eventLog: Pick<EventLog, "notify" | "publishChanged">,
  conversationId: string,
  toSeq: number,
  status: TerminalStatus,
): Promise<void> {
  await eventLog.notify(conversationId, toSeq);
  if (status !== "completed") await eventLog.publishChanged(conversationId, "queue");
}
