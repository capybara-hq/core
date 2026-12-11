import { randomUUID } from "node:crypto";
import {
  type ContentBlock,
  type ConversationSource,
  type Logger,
  ModelError,
  type ModelStreamEvent,
  type ModelUsage,
  type StopReason,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { type ModelRef, normalizeStoredDefinition } from "../agents/definition.js";
import { type AppendEvent, EventLog } from "../conversations/event-log.js";
import {
  type AbsorbableEvent,
  type ConversationEvent,
  isAbsorbable,
} from "../conversations/events.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { KyselyCheckpointSaver } from "../runtime/checkpointer.js";
import { pluginContextIdemKey } from "../runtime/context/plugin-context.js";
import { estimateTokens } from "../runtime/context/tokens.js";
import type { LoopDeps } from "../runtime/langgraph-loop.js";
import { runDeadline, tightestLimit } from "../runtime/limits.js";
import type { AgentLoop, LoopOutcome } from "../runtime/loop.js";
import { deltaChars, type MediaSourceDeps, RunError } from "../runtime/model-call.js";
import { projectRootIdemKey } from "../runtime/project/knowledge.js";
import {
  type BoundProvider,
  mapProviderStream,
  type ProviderRegistry,
} from "../runtime/providers.js";
import { runContextIdemKey } from "../runtime/run-context.service.js";
import type { RunFinish } from "../runtime/run-finish.js";
import { recordedSkillForks } from "../runtime/subagents/skill-fork.js";
import { skillsCatalogIdemKey } from "../skills/catalog.js";
import {
  ACTIVE_EVAL_STATUSES,
  addUsage,
  consumeTokens,
  TOO_MANY_ERRORS,
  usageTokens,
} from "./budget.js";
import {
  recordedPermissionContext,
  recordedRunPermissionDrift,
} from "./recorded-permission-context.js";
import { RecordedToolPipeline, recordedCalls } from "./recorded-tools.js";
import { type CaseSnapshot, type SnapshotEvent, toEvents } from "./snapshot.js";
import type { ResolvedCandidate } from "./step-replay.js";

/**
 * 整轮回放（D2 / C6）：在 `kind = 'eval'` 的隐藏对话里跑**同一个** `LangGraphLoop`，工具管线换成
 * {@link RecordedToolPipeline}（只回放记录的结果，不执行任何工具、沙箱、连接器或审批）。
 *
 * - 种子：原运行 `run_started` 之前的事件按原 seq 插入（`last_seq` 停在其前一位，新的 `run_started` 因此与原来同 seq），
 *   原运行开始时的 `skills_catalog` 与 `run_context` 照抄；然后写 `runs` 行与 `run_started`，`agent` 用候选定义。
 * - 插话：原运行中途吸收的可吸收事件（user_message, and finished background tasks: background Bash
 *   spec §4.4），在「原吸收步骤 ≤ 当前步骤」时追加进评测对话并交给 loop（a recorded finish is
 *   appended as recorded: no task starts, polls or stops; likewise a sub-agent's delivery, agent map
 *   spec §8: no child is dispatched, sent to or woken）。
 * - A wake run (its boundary a finished background task or a sub-agent's delivery, not a message)
 *   is seeded from that event.
 * - 计费（C7，与单步回放同一套）：每次模型请求（含压缩、重试、兜底）发出前查运行仍在执行、仍持有认领；
 *   收完按真实用量、没收完按估算 `consumeTokens`（越限即 `capped`，下一次请求前停下）。
 * - 附件按快照自己的组织与原对话取（C3）。
 * 崩溃后由调用方删掉旧的评测对话（{@link deleteEvalConversation}），从头重跑。
 */

export interface RunReplayResult {
  conversationId: string;
  outcome: LoopOutcome["kind"];
  toolCalls: { name: string; input: unknown }[];
  finalContent: ContentBlock[];
  stopReason: StopReason | null;
  usage: ModelUsage;
  steps: number;
  unmatched: number;
  /**
   * Set when an original request of the run cannot reproduce its recorded permission context from
   * the snapshot (permission context replay spec B4: original-coordinate diagnostics); the result
   * reports `permission_profile_changed`.
   */
  permissionContextDrift?: true;
  /**
   * Set when an original request of the run rebuilds another device sandbox block than its
   * recorded metadata names; the result reports `device_sandbox_changed`.
   */
  deviceSandboxDrift?: true;
  /**
   * Set when an original request of the run rebuilds other owner device rules than its recorded
   * metadata names; the result reports `device_rules_changed`.
   */
  deviceRulesDrift?: true;
}

/** 原运行（基线）的同形摘要。 */
export type RunBaseline = Omit<
  RunReplayResult,
  | "conversationId"
  | "outcome"
  | "unmatched"
  | "permissionContextDrift"
  | "deviceSandboxDrift"
  | "deviceRulesDrift"
>;

/** 测试钩子。 */
export interface EvalReplayHooks {
  /** 种子已写入（评测对话已记到结果上）、loop 开始之前调用：抛错即模拟此时崩溃。 */
  afterRunSeeded?(evalRunId: string, conversationId: string): Promise<void>;
  /** 每次请求前的检查（查运行状态与认领）之前调用：抛错即模拟检查时的 DB 故障。 */
  beforeCheck?(evalRunId: string): Promise<void>;
  /** 每次计费（`consumeTokens`）之前调用：抛错即模拟计费时的 DB 故障。 */
  beforeCharge?(evalRunId: string): Promise<void>;
  /** 删除评测对话之前调用：抛错即模拟删除时的 DB 故障。 */
  beforeDeleteConversation?(conversationId: string): Promise<void>;
  /** 每次评委请求之前调用（worker）：抛错即模拟「结果已 done、评委未做」时崩溃。 */
  beforeJudge?(evalRunId: string): Promise<void>;
}

export interface RunReplayDeps {
  /** The context-aware handle (reads, the eval conversation's cleanup). */
  readonly db: KernelSchemaDb;
  eventLog: EventLog;
  /** Writes the seed (the eval conversation, its events, the run) in a transaction of its own. */
  seeder: Pick<EvalReplaySeeder, "seed">;
  /** Writes the replayed run's terminal state. */
  runFinish: Pick<RunFinish, "finish">;
  config: Pick<KernelConfigService, "get">;
  log: Logger;
  registry: Pick<ProviderRegistry, "resolve">;
  media?: MediaSourceDeps;
  checkpoints?: Pick<KyselyCheckpointSaver, "deleteThread">;
  /**
   * 构建评测用的 loop：与运行时同一个 `LangGraphLoop`（同一工厂），只换掉工具管线、模型注册表（计费）与附件来源。
   */
  loop(
    d: Pick<LoopDeps, "toolPipeline" | "registry" | "media" | "skillForks" | "permissionContext">,
  ): AgentLoop;
  /** 本次执行是否仍持有结果的认领（失去认领 → 不再发请求）；不给 = 不检查。 */
  stillClaimed?: () => Promise<boolean>;
  /**
   * 种子事务内调用（its queries join the seed's transaction through the context-aware handle）：把评测对话记到结果上
   * （以认领为条件）。返回 false = 已失去认领，种子回滚、抛 {@link ReplayClaimLost}。
   */
  onSeeded?: (conversationId: string) => Promise<boolean>;
  hooks?: EvalReplayHooks;
}

/** 写种子时发现已失去认领或运行已不在执行：本次执行停下，不留评测对话。 */
export class ReplayClaimLost extends Error {
  constructor() {
    super("the eval result is no longer claimed by this execution");
    this.name = "ReplayClaimLost";
  }
}

/** What {@link EvalReplaySeeder.seed} writes. */
export interface ReplaySeed {
  evalRunId: string;
  orgId: string;
  agentId: string;
  /** The original conversation's source: the replay offers the tools of this source. */
  source: ConversationSource;
  accountId: string;
  conversationId: string;
  runId: string;
  /** The original run's `run_started` seq: the seeds are the events before it. */
  runStartedSeq: number;
  /** The conversation's `consumed_seq` when the original run started. */
  consumed: number;
  seeds: SnapshotEvent[];
  /** The run's trigger seq (its boundary: the last unconsumed message, or the waking finish). */
  trigger: number;
  agentVersion: number;
  model: ModelRef;
  /** The original run's `skills_catalog` event, its payload copied as is. */
  catalog: { payload: unknown } | undefined;
  /**
   * The original run's `run_context` event (run context spec §8), copied as is: a candidate sees
   * the original date, names and org, never the eval day's.
   */
  runContext: { payload: unknown } | undefined;
  /**
   * The original run's `plugin_context` events (memory spec §6.1), in log order, copied as is:
   * replays never call context providers.
   */
  pluginContexts: { payload: { plugin: string } }[];
  /**
   * The original run's `project_root` event (project root spec §5), copied as is: a candidate sees
   * the project as the original run read it; replays never read a device.
   */
  projectRoot: { payload: unknown } | undefined;
}

/**
 * The seed of a full-run replay (C6): the `kind = 'eval'` conversation with the events before the
 * original run at their original seqs, the run row and its `run_started` (and the original
 * `skills_catalog`, `run_context`, `plugin_context` and `project_root` events), in one transaction
 * of its own.
 */
@Injectable()
export class EvalReplaySeeder {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(EventLog) private readonly eventLog: Pick<EventLog, "appendIn">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  /**
   * Writes the seed; `onSeeded` runs inside the same transaction (false = the claim is lost: the
   * seed rolls back and {@link ReplayClaimLost} is thrown).
   */
  @Transactional({ propagation: "requires_new" })
  async seed(
    p: ReplaySeed,
    onSeeded?: (conversationId: string) => Promise<boolean>,
  ): Promise<void> {
    const { conversationId, runId, evalRunId } = p;
    // 运行行加共享锁并复核仍在执行：与取消 / 删除评测集（UPDATE 持行锁）互斥，删除之后不会再长出评测对话
    const live = await this.db
      .selectFrom("eval_runs")
      .select("id")
      .where("id", "=", evalRunId)
      .where("org_id", "=", p.orgId)
      .where("status", "in", [...ACTIVE_EVAL_STATUSES])
      .forShare()
      .executeTakeFirst();
    if (!live) throw new ReplayClaimLost();
    const seeded = await this.db
      .insertInto("conversations")
      .values({
        id: conversationId,
        org_id: p.orgId,
        agent_id: p.agentId,
        account_id: p.accountId,
        last_seq: p.runStartedSeq - 1,
        consumed_seq: p.consumed,
        kind: "eval",
        eval_run_id: evalRunId,
        source: p.source,
      })
      .returning("org_id")
      .executeTakeFirstOrThrow();
    for (let i = 0; i < p.seeds.length; i += SEED_BATCH) {
      await this.db
        .insertInto("conversation_events")
        .values(
          p.seeds.slice(i, i + SEED_BATCH).map((e: SnapshotEvent) => ({
            conversation_id: conversationId,
            org_id: seeded.org_id,
            seq: e.seq,
            type: e.type,
            run_id: e.runId,
            idem_key: null,
            payload: JSON.stringify(e.payload),
            created_at: new Date(e.createdAt),
          })),
        )
        .execute();
    }
    await this.db
      .insertInto("runs")
      .values({
        id: runId,
        conversation_id: conversationId,
        status: "running",
        agent_version: p.agentVersion,
        trigger_account_id: p.accountId,
        trigger_seq: p.trigger,
        started_at: new Date(),
      })
      .execute();
    await this.eventLog.appendIn(conversationId, [
      {
        type: "run_started",
        runId,
        idemKey: `run_started:${runId}`,
        payload: {
          agentVersion: p.agentVersion,
          model: p.model,
          triggerAccountId: p.accountId,
        },
      },
      ...(p.catalog
        ? [
            {
              type: "skills_catalog" as const,
              runId,
              idemKey: skillsCatalogIdemKey(runId),
              payload: p.catalog.payload,
            },
          ]
        : []),
      ...(p.runContext
        ? [
            {
              type: "run_context" as const,
              runId,
              idemKey: runContextIdemKey(runId),
              payload: p.runContext.payload,
            },
          ]
        : []),
      ...p.pluginContexts.map((c) => ({
        type: "plugin_context" as const,
        runId,
        idemKey: pluginContextIdemKey(runId, c.payload.plugin),
        payload: c.payload,
      })),
      ...(p.projectRoot
        ? [
            {
              type: "project_root" as const,
              runId,
              idemKey: projectRootIdemKey(runId),
              payload: p.projectRoot.payload,
            },
          ]
        : []),
    ]);
    if (onSeeded && !(await onSeeded(conversationId))) throw new ReplayClaimLost();
  }
}

/** 整轮回放被停下的原因（`run_aborted.detail`）。 */
export type StopDetail = "cancelled" | "capped" | "too_many_errors" | "claim_lost" | "shutdown";

/** 运行不再执行或失去认领时的原因；还能继续为 null。 */
async function stopReason(
  db: KernelSchemaDb,
  evalRunId: string,
  stillClaimed: (() => Promise<boolean>) | undefined,
): Promise<StopDetail | null> {
  const r = await db
    .selectFrom("eval_runs as r")
    .innerJoin("eval_sets as s", "s.id", "r.set_id")
    .innerJoin("agents as a", "a.id", "s.agent_id")
    .innerJoin("orgs as o", "o.id", "r.org_id")
    .select([
      "r.status",
      "r.error",
      sql<boolean>`a.deleted_at IS NOT NULL OR o.deleted_at IS NOT NULL`.as("gone"),
    ])
    .where("r.id", "=", evalRunId)
    .executeTakeFirst();
  // 运行行不在，或组织 / agent 已删除（删除时会显式取消运行，这里兜底）
  if (!r || r.gone) return "cancelled";
  if (r.status === "capped") return "capped";
  if (r.status === "cancelled") return "cancelled";
  if (r.status === "failed") {
    return (r.error as { code?: string } | null)?.code === TOO_MANY_ERRORS.code
      ? "too_many_errors"
      : "cancelled";
  }
  if (!(ACTIVE_EVAL_STATUSES as readonly string[]).includes(r.status)) return "cancelled";
  if (stillClaimed && !(await stillClaimed())) return "claim_lost";
  return null;
}

/** 种子插入的分批大小。 */
const SEED_BATCH = 500;
const READ_PAGE = 1000;

const ZERO: ModelUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

type Ev = { seq: number; type: string; runId: string | null; payload: unknown };

/** 一次运行的工具调用序列、最后的回复、停止原因、用量与步数（基线与候选同一算法）。 */
function summarize(events: readonly Ev[], runId: string): RunBaseline {
  const toolCalls: { name: string; input: unknown }[] = [];
  let usage = ZERO;
  let last: { content: ContentBlock[]; stopReason: string } | null = null;
  const steps = new Set<number>();
  for (const e of events) {
    if (e.runId !== runId) continue;
    if (e.type === "assistant_message") {
      const p = e.payload as { step: number; content: ContentBlock[]; stopReason: string };
      steps.add(p.step);
      for (const b of p.content) {
        if (b.type !== "tool_call") continue;
        toolCalls.push({ name: b.name, input: b.input });
      }
      last = { content: p.content, stopReason: p.stopReason };
    } else if (e.type === "usage") {
      const u = e.payload as Partial<ModelUsage>;
      usage = addUsage(usage, {
        inputTokens: u.inputTokens ?? 0,
        outputTokens: u.outputTokens ?? 0,
        cacheReadTokens: u.cacheReadTokens ?? 0,
        cacheWriteTokens: u.cacheWriteTokens ?? 0,
      });
    }
  }
  return {
    toolCalls,
    finalContent: last?.content ?? [],
    stopReason:
      last === null || last.stopReason === "aborted" ? null : (last.stopReason as StopReason),
    usage,
    steps: steps.size,
  };
}

/** 原运行（快照）的摘要，作为整轮回放的基线。 */
export function runBaseline(s: CaseSnapshot): RunBaseline {
  return summarize(s.events, s.runId);
}

/**
 * 删掉一个评测对话（崩溃重跑前清掉上一次的残留）：先删它各次运行的 checkpoint，再删对话（事件、运行随之级联删除）。
 * 只删 `kind = 'eval'` 的对话。
 */
// org-filter: the id is an eval result's own eval_conversation_id (kernel-written, read by the worker
// from the claimed result row), and only `kind = 'eval'` rows are deleted
export async function deleteEvalConversation(
  d: Pick<RunReplayDeps, "db" | "checkpoints" | "hooks">,
  conversationId: string,
): Promise<void> {
  await d.hooks?.beforeDeleteConversation?.(conversationId);
  const runs = await d.db
    .selectFrom("runs")
    .innerJoin("conversations", "conversations.id", "runs.conversation_id")
    .select("runs.id")
    .where("runs.conversation_id", "=", conversationId)
    .where("conversations.kind", "=", "eval")
    .execute();
  for (const r of runs) await d.checkpoints?.deleteThread(r.id);
  await d.db
    .deleteFrom("conversations")
    .where("id", "=", conversationId)
    .where("kind", "=", "eval")
    .execute();
}

/**
 * Where each step of the original run had taken in absorbable events (its first attempt's
 * `absorbedUpToSeq`).
 */
function absorbedByStep(s: CaseSnapshot): Map<number, number> {
  const out = new Map<number, number>();
  for (const e of toEvents(s)) {
    if (e.runId !== s.runId || e.type !== "model_call") continue;
    if (out.has(e.payload.step)) continue;
    out.set(e.payload.step, e.payload.request.absorbedUpToSeq);
  }
  return out;
}

/**
 * The replayed run's boundary (`trigger_seq`): a wake run's recorded one (`run_started.triggerSeq`,
 * background Bash spec §3, agent map spec §5.3); otherwise the newest message after `consumed`, else the newest finish
 * after it that could have woken the run (not reported, no `stoppedBy`), else the last
 * message (old logs, as before).
 */
function replayTrigger(started: unknown, seeds: SnapshotEvent[], consumed: number): number {
  const recorded = started as { trigger?: string; triggerSeq?: number };
  if (
    (recorded.trigger === "background_task" || recorded.trigger === "subagent") &&
    recorded.triggerSeq !== undefined
  ) {
    return recorded.triggerSeq;
  }
  const lastMessage = seeds.findLast((e) => e.type === "user_message")?.seq;
  if (lastMessage !== undefined && lastMessage > consumed) return lastMessage;
  const wake = seeds.findLast((e) => {
    if (e.type !== "background_task_finished" || e.seq <= consumed) return false;
    const p = e.payload as { reported: boolean; stoppedBy?: string };
    return !p.reported && p.stoppedBy === undefined;
  })?.seq;
  return wake ?? lastMessage ?? 0;
}

const readAll = async (
  eventLog: EventLog,
  conversationId: string,
): Promise<ConversationEvent[]> => {
  const out: ConversationEvent[] = [];
  let after = 0;
  for (;;) {
    const page = await eventLog.readAfter(conversationId, after, READ_PAGE);
    out.push(...page);
    const last = page.at(-1);
    if (page.length < READ_PAGE || !last) return out;
    after = last.seq;
  }
};

/** 整轮回放一个用例。见文件头注释。 */
export async function replayRun(
  d: RunReplayDeps,
  s: CaseSnapshot,
  candidate: ResolvedCandidate,
  evalRunId: string,
  signal: AbortSignal,
): Promise<RunReplayResult> {
  const { db, eventLog } = d;
  const start = s.events.find((e) => e.runId === s.runId && e.type === "run_started");
  if (!start) {
    throw new ApiError("eval.call_not_found", "The snapshot does not contain the run's start");
  }
  const run = await db
    .selectFrom("eval_runs")
    .select("created_by")
    .where("id", "=", evalRunId)
    .where("org_id", "=", s.orgId)
    .executeTakeFirstOrThrow();
  const accountId = run.created_by;
  if (accountId === null)
    throw new ApiError("forbidden", "Replay requires an existing evaluation run creator");
  const R = start.seq;
  const seeds = s.events.filter((e) => e.seq < R);
  // 原运行开始时会话的 consumed_seq：此前最近一次正常结束记下的位置（失败 / 中止的终态不带位置，取不到时为 0）
  let consumed = 0;
  for (const e of seeds) {
    if (e.type === "run_finished") {
      consumed = Math.max(consumed, (e.payload as { consumedUpToSeq: number }).consumedUpToSeq);
    }
  }
  const trigger = replayTrigger(start.payload, seeds, consumed);
  const catalog = s.events.find(
    (e) => e.runId === s.runId && e.type === "skills_catalog" && e.seq > R,
  );
  const runContext = s.events.find(
    (e) => e.runId === s.runId && e.type === "run_context" && e.seq > R,
  );
  const pluginContexts = s.events
    .filter((e) => e.runId === s.runId && e.type === "plugin_context" && e.seq > R)
    .map((e) => ({ payload: e.payload as { plugin: string } }));
  const projectRoot = s.events.find(
    (e) => e.runId === s.runId && e.type === "project_root" && e.seq > R,
  );

  // a sub-agent's case (spec §15.3) runs the effective definition frozen in its subagent_started
  // (the request renders that event's preamble and instructions; its tools come from it too), with
  // only the candidate's model and params, and the logged step limit
  const subagent = s.events.find((e) => e.type === "subagent_started")?.payload as
    | { definition: unknown; maxSteps: number }
    | undefined;
  const agent =
    subagent === undefined
      ? candidate.definition
      : {
          ...normalizeStoredDefinition(s.subagent?.definition ?? subagent.definition),
          model: candidate.model,
          modelParams: candidate.params,
        };

  const triggerEvent = s.events.find((e) => e.seq === trigger);
  const forkRun =
    triggerEvent?.type === "user_message" &&
    (triggerEvent.payload as { skill?: unknown; dispatch?: unknown }).skill !== undefined &&
    (triggerEvent.payload as { dispatch?: unknown }).dispatch !== undefined;

  // the original conversation's source (recorded in the case); a case taken before it was
  // recorded replays as its run did by default: a web conversation, or a sub-agent's for a child
  const source: ConversationSource = s.source ?? (subagent === undefined ? "web" : "subagent");

  const conversationId = randomUUID();
  const runId = randomUUID();
  // recorded permission context (spec B4), both before anything is seeded so an invalid recording
  // fails as `eval.snapshot_invalid` without an eval conversation: the original-coordinate
  // diagnostics, and the recorded-only feeder (undefined for a recording without markers)
  const permissionDrift = recordedRunPermissionDrift(s);
  const permissionContext = recordedPermissionContext(s, eventLog, { conversationId, runId });
  // the recorded tool results (reviews validated here) are read before the seed too, so an
  // invalid recording leaves no eval conversation either
  const recordings = recordedCalls(s);
  await d.seeder.seed(
    {
      evalRunId,
      orgId: s.orgId,
      agentId: s.agentId,
      source,
      accountId,
      conversationId,
      runId,
      runStartedSeq: R,
      consumed,
      seeds,
      trigger,
      agentVersion: candidate.agentVersion,
      model: agent.model,
      catalog,
      runContext,
      pluginContexts,
      projectRoot,
    },
    d.onSeeded,
  );
  await d.hooks?.afterRunSeeded?.(evalRunId, conversationId);

  // 停止：取消 / 越限 / 熔断 / 失去认领 / 截止时间 → 中止 loop（进行中的请求立即停下，loop 以 aborted 返回）
  const stopper = new AbortController();
  // abort-any(rare): once per eval run
  const loopSignal = AbortSignal.any([signal, stopper.signal]);
  /** 为什么停下（写进 `run_aborted.detail`，轨迹据此说明原因）。 */
  let stopped: StopDetail | undefined;
  /**
   * 检查与计费过程中的意外错误（PG 暂时故障等）：记下并中止 loop，loop 返回后按崩溃抛出
   * （交给 BullMQ 重试、从头重跑），不让它在模型调用里被当成供应商错误、走降级梯子。
   */
  let crash: unknown;
  const crashed = (err: unknown) => {
    crash ??= err;
    stopper.abort();
  };
  /**
   * 还能发下一次请求吗。取消只在请求之间生效（与单步回放一致）：进行中的请求做完，之后不再发。
   */
  const allowed = async (): Promise<boolean> => {
    if (loopSignal.aborted) return false;
    await d.hooks?.beforeCheck?.(evalRunId);
    const why = await stopReason(db, evalRunId, d.stillClaimed);
    if (why === null) return true;
    stopped ??= why;
    return false;
  };
  /** 同 {@link allowed}，但出错时记为崩溃（返回 false）。 */
  const allowedSafe = async (): Promise<boolean> => {
    try {
      return await allowed();
    } catch (err) {
      crashed(err);
      return false;
    }
  };
  /** 进行中的计费（提前结束的流在 finally 里计费，不阻塞调用方）；返回前等它们写完。 */
  const charges = new Set<Promise<unknown>>();
  const charge = (n: number): Promise<void> => {
    // 计费写不进去也按崩溃处理：不能让请求在预算之外继续发
    const p = (async () => {
      await d.hooks?.beforeCharge?.(evalRunId);
      await consumeTokens(db, evalRunId, n);
    })().then(() => {}, crashed);
    charges.add(p);
    void p.finally(() => charges.delete(p));
    return p;
  };
  const meter = (provider: BoundProvider): BoundProvider =>
    mapProviderStream(provider, async function* (req, stream): AsyncGenerator<ModelStreamEvent> {
      if (!(await allowedSafe())) {
        stopper.abort();
        throw new ModelError("aborted", "The eval run stopped before this request");
      }
      let chars = 0;
      let charged = false;
      try {
        for await (const ev of stream()) {
          if (ev.type === "message_complete") {
            charged = true;
            await charge(usageTokens(ev.usage));
          } else {
            chars += deltaChars(ev);
          }
          yield ev;
        }
      } finally {
        // Charge the estimated usage for an incomplete request before the loop can retry it.
        // The request already contains resolved media. estimateTokens applies the same media
        // accounting used to construct the request.
        if (!charged) {
          await charge(estimateTokens(req.messages, req.system, req.tools) + Math.ceil(chars / 4));
        }
      }
    });
  const registry: Pick<ProviderRegistry, "resolve"> = {
    // the case's org (its effective provider config), whatever the replayed step passes
    // (and its disabled lists: a candidate disabled there is refused, spec B §5.3)
    resolve: async (_orgId, ref, opts) => {
      const r = await d.registry.resolve(s.orgId, ref, opts);
      return { ...r, provider: meter(r.provider) };
    },
  };
  const media: MediaSourceDeps | undefined = d.media && {
    info: (_org, _conv, ids) => (d.media as MediaSourceDeps).info(s.orgId, s.conversationId, ids),
    fetch: (_org, _conv, ids, caps) =>
      (d.media as MediaSourceDeps).fetch(s.orgId, s.conversationId, ids, caps),
  };
  const pipeline = new RecordedToolPipeline({
    eventLog,
    recordings,
    // 出错直接抛出：tools 节点的异常让 loop 抛出，按崩溃处理
    beforeStep: async () => {
      if (await allowed()) return "continue";
      stopper.abort();
      return "stop";
    },
  });

  // 插话：原运行开始之后到达、且被原运行某一步吸收的可吸收事件（user_message /
  // background_task_finished / subagent_delivery）
  const absorbed = absorbedByStep(s);
  const stepsInOrder = [...absorbed.keys()].sort((a, b) => a - b);
  /** 第 k 步（含）之前原运行吸收到的最大位置；原运行没有模型调用时不设限。 */
  const capAt = (k: number): number => {
    const first = stepsInOrder[0];
    if (first === undefined) return Number.POSITIVE_INFINITY;
    let cap = absorbed.get(first) as number;
    for (const step of stepsInOrder)
      if (step <= k) cap = Math.max(cap, absorbed.get(step) as number);
    return cap;
  };
  const interjections = s.events
    .filter(
      (e) =>
        (e.type === "user_message" ||
          e.type === "background_task_finished" ||
          e.type === "subagent_delivery") &&
        e.seq > R,
    )
    .flatMap((e) => {
      const step = stepsInOrder.find((k) => (absorbed.get(k) as number) >= e.seq);
      return step === undefined ? [] : [{ event: e, step }];
    });
  /** 已追加的插话：原 seq → 评测对话里的 seq。 */
  const fed = new Map<number, number>();
  let prepared = 0;
  const pendingAbsorbable = async (afterSeq: number): Promise<AbsorbableEvent[]> => {
    prepared++;
    // loop 的步骤从 1 起（与运行时相同），每步的 prepare 调用一次：第 n 次调用即第 n 步
    const k = prepared;
    for (const x of interjections) {
      if (x.step > k || fed.has(x.event.seq)) continue;
      const [w] = await eventLog.append(conversationId, [
        {
          type: x.event.type,
          idemKey: `replay_interjection:${runId}:${x.event.seq}`,
          payload: x.event.payload,
        } as AppendEvent,
      ]);
      if (w) fed.set(x.event.seq, w.seq);
    }
    const cap = capAt(k);
    const fedSeqs = new Set(fed.values());
    const out: AbsorbableEvent[] = [];
    for (const e of await readAll(eventLog, conversationId)) {
      if (!isAbsorbable(e) || e.seq <= afterSeq) continue;
      if (fedSeqs.has(e.seq) || (e.seq < R && e.seq <= cap)) out.push(e);
    }
    return out;
  };

  const runtime = d.config.get().runtime;
  // 0 in the config or the logged child limit = no limit there
  const maxSteps = tightestLimit(subagent?.maxSteps, runtime.maxSteps);
  // `runtime.maxRunSeconds` 0: no deadline and no timer
  const deadline = runDeadline(Date.now(), runtime.maxRunSeconds);
  let deadlineHit = false;
  const timer =
    deadline === undefined
      ? undefined
      : setTimeout(
          () => {
            deadlineHit = true;
            stopper.abort();
          },
          Math.max(0, deadline - Date.now()),
        );
  timer?.unref();
  // a fork invocation's report is the recorded one: a replay never dispatches a sub-agent (A5)
  const skillForks = recordedSkillForks(
    eventLog,
    s.events.filter((e) => e.runId === s.runId),
  );
  const loop = d.loop({
    toolPipeline: pipeline,
    registry,
    skillForks,
    ...(media && { media }),
    ...(permissionContext !== undefined && { permissionContext }),
  });
  // a replay never executes a tool, so the role only completes the context
  const membership = await db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", s.orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  let outcome: LoopOutcome;
  try {
    outcome = await loop.run({
      orgId: s.orgId,
      conversationId,
      runId,
      agentId: s.agentId,
      triggerAccountId: accountId,
      // the seeded conversation's source (the original's): its tools are the original's
      source,
      ownerAccountId: accountId,
      role: membership?.role ?? "guest",
      agent,
      agentVersion: candidate.agentVersion,
      signal: loopSignal,
      shutdown: new AbortController().signal,
      sink: () => {},
      pendingAbsorbable,
      limits: {
        ...(maxSteps !== undefined && { maxSteps }),
        ...(deadline !== undefined && { deadline }),
      },
      // replays never fire plugin hooks (the loop deps omit them too, P-18)
      conversationKind: "eval",
      // a child case offers a sub-agent's message tools, as its recorded requests did (a fork
      // invocation's child, whose run a task with the invocation record started, has none)
      ...(subagent !== undefined && !forkRun && { subagent: true }),
    });
  } catch (e) {
    const err =
      e instanceof RunError ? e : new RunError("run.internal", "The run failed unexpectedly");
    await d.runFinish
      .finish({
        conversationId,
        runId,
        status: "failed",
        consumed: null,
        event: {
          type: "run_failed",
          payload: {
            error: {
              code: err.code,
              message: err.message,
              ...(err.budgetDetail && { budget: err.budgetDetail }),
            },
          },
        },
      })
      .catch((x) => d.log.warn("cannot finish eval replay run", { runId, err: x }));
    await Promise.allSettled([...charges]);
    throw crash ?? e;
  } finally {
    clearTimeout(timer);
    await d.checkpoints
      ?.deleteThread(runId)
      .catch((err) => d.log.warn("eval replay checkpoint delete failed", { runId, err }));
  }
  await Promise.allSettled([...charges]);
  if (crash !== undefined) throw crash;
  if (outcome.kind === "aborted" && deadlineHit && !signal.aborted && stopped === undefined) {
    outcome = { kind: "max_duration", consumedUpToSeq: 0 };
  }
  if (outcome.kind === "aborted" && stopped === undefined && signal.aborted) stopped = "shutdown";
  const finalConsumed = Math.max(0, ...fed.values(), trigger);
  await d.runFinish.finish({
    conversationId,
    runId,
    status: outcome.kind === "aborted" ? "aborted" : "completed",
    consumed: finalConsumed,
    event:
      outcome.kind === "aborted"
        ? {
            type: "run_aborted",
            payload: {
              byAccountId: null,
              reason: "eval_stopped",
              ...(stopped !== undefined && { detail: stopped }),
            },
          }
        : {
            type: "run_finished",
            payload: {
              reason:
                outcome.kind === "max_steps" ||
                outcome.kind === "max_duration" ||
                outcome.kind === "max_output"
                  ? outcome.kind
                  : "completed",
              consumedUpToSeq:
                "consumedUpToSeq" in outcome ? Math.max(outcome.consumedUpToSeq, trigger) : trigger,
            },
          },
  });
  await Promise.allSettled([...charges]);
  const summary = summarize(await readAll(eventLog, conversationId), runId);
  return {
    conversationId,
    outcome: outcome.kind,
    ...summary,
    unmatched: pipeline.unmatched(),
    ...(permissionDrift.includes("permission_profile_changed") && {
      permissionContextDrift: true as const,
    }),
    ...(permissionDrift.includes("device_sandbox_changed") && {
      deviceSandboxDrift: true as const,
    }),
    ...(permissionDrift.includes("device_rules_changed") && {
      deviceRulesDrift: true as const,
    }),
  };
}
