import type { ConversationSource, ExtensionContext, Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { DelayedError, type Job, type Worker } from "bullmq";
import { sql } from "kysely";
import { type AgentDefinition, normalizeStoredDefinition } from "../agents/definition.js";
import {
  type AgentConversationKind,
  agentIdOf,
  agentKindOf,
} from "../conversations/conversation-agent.js";
import { EventLog } from "../conversations/event-log.js";
import {
  type AbsorbableEvent,
  type ConversationEvent,
  isAbsorbable,
} from "../conversations/events.js";
import { resolveConversationOrg, resolveRunOrg } from "../conversations/job-org.js";
import { PromptSuggestionQueue } from "../conversations/prompt-suggestions.js";
import {
  effectiveDefinition,
  NO_SELECTION,
  readSelection,
  type Selection,
  sameModel,
  sameSelection,
} from "../conversations/selection.js";
import { TitleQueue } from "../conversations/titles.js";
import type { IdleMode, KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { SettingsService } from "../identity/settings.js";
import { waitWithin } from "../infra/close-within.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import type { LeaseHandle } from "../infra/lock/lock.service.js";
import { requeueNow } from "../infra/queue/requeue.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import { parseOrgSettings } from "../orgs/settings.service.js";
import { SkillsCatalogService } from "../skills/catalog.js";
import { ToolRegistry } from "../tools/registry.js";
import { RunAbort, type RunAbortBy, type RunAbortDetail, type RunAbortReason } from "./abort.js";
import { KyselyCheckpointSaver } from "./checkpointer.js";
import { CompactionService, type CompactOrigin } from "./compaction.service.js";
import { ConversationLock, type Lease } from "./conversation-lock.js";
import { IdleArm } from "./idle-arm.js";
import { IdleReturn } from "./idle-return.js";
import { runDeadline, tightestLimit } from "./limits.js";
import type { AgentLoop, LoopOutcome, SubagentParent, WaitingFor } from "./loop.js";
import { RunError, type StreamSink } from "./model-call.js";
import { PluginContextService } from "./plugin-context.service.js";
import { ProjectKnowledgeService } from "./project/knowledge.service.js";
import { ProviderListError, ProviderRegistry } from "./providers.js";
import { ORG_QUOTA_LEASE_MS, type OrgQuota, orgRunLimit, RUN_QUOTA } from "./quota.js";
import { RunContextService } from "./run-context.service.js";
import { RunDrafts, streamSink } from "./run-drafts.js";
import { type ExecutionClaim, ExecutionRevoked, RunExecution } from "./run-execution.js";
import { type FinishRunArgs, RunFinish } from "./run-finish.js";
import { type RunJobData, TERMINAL_STATUSES } from "./run-jobs.js";
import { runPrincipalAccount } from "./run-principal.js";
import { RunQueue } from "./run-queue.js";
import { AgentLoops, RunSteps } from "./run-steps.js";
import { dispatchOfChildRun, rootConversationOf } from "./subagents/child.js";
import { childRunDefinition } from "./subagents/definition.js";
import { forkBoundary } from "./subagents/skill-fork.js";
import { Waits } from "./waits.js";

/** 会话锁被占用时任务延后的时间。 */
const LOCK_BUSY_DELAY_MS = 1000;
/** 组织配额已满时任务延后的时间。 */
const QUOTA_FULL_DELAY_MS = 2000;
/** BullMQ stalled 检测允许的最大次数（超过则任务失败）。 */
export const MAX_STALLED_COUNT = 3;
/** 停机时等待任务结束后处理（ensureRun 等）的最短时间。 */
const FOLLOW_UP_MIN_WAIT_MS = 250;
/** 读插话的分页大小。 */
const READ_PAGE = 500;
/**
 * Retry delays when the post-run ensureRun fails (3 retries after the first try). In-process timers:
 * this is follow-up work for a job this process just finished, tracked and time-bounded by close().
 * If every try fails the conversation is not stuck: the `run-orphan-check` repairs it (SSE and reads
 * no longer call ensureRun). The ladder only shortens recovery from common transient failures.
 */
const ENSURE_RETRY_DELAYS_MS = [200, 1000, 3000] as const;

/** Optional provider: the run worker's {@link RunHooks} (tests). */
export const RUN_HOOKS = Symbol("RUN_HOOKS");

/** 测试钩子与参数。 */
export interface RunHooks {
  /** 终态事件已写入、释放配额与会话锁之前调用（用于构造「运行结束瞬间到达的消息」）。 */
  beforeRelease?(runId: string, conversationId: string): Promise<void>;
  /** 会话锁 TTL（毫秒），默认 `runtime.jobLockMs`；测试调短以快速触发续租。 */
  lockTtlMs?: number;
  /** 任务结束后的每次 ensureRun 尝试之前调用（attempt 从 0 起）；抛错即模拟该次尝试失败。 */
  beforeEnsureRun?(conversationId: string, attempt: number): Promise<void>;
  /** Called after a run job read the run's status, before it takes the conversation lock. */
  afterRunRead?(runId: string, conversationId: string): Promise<void>;
  /** Called with the conversation lock held, before a queued run's `run_started` is written. */
  beforeRunStarted?(runId: string, conversationId: string): Promise<void>;
  /** Called with the conversation lock held, before a queued run's status becomes `running`. */
  beforeRunning?(runId: string, conversationId: string): Promise<void>;
}

/** 本进程正在执行的运行（本进程持有的资源）。 */
interface ActiveRun {
  shutdown: AbortController;
  executionAbort: AbortController;
  /** 停机超出预算：放弃本进程的执行，交给 BullMQ stalled 机制由其他 worker 续跑。 */
  abandoned: boolean;
  /** 会话锁已丢失（续租发现被他人持有）：按停机处理，不写终态、不释放锁，任务回到队列。 */
  leaseLost: boolean;
  lease: Lease;
  /** The org quota slot (renewed by the lock service's watchdog while held). */
  quota?: LeaseHandle;
  /** 清除本运行的定时器（截止时间）。 */
  stopTimers: () => void;
  done: Promise<void>;
  /** loop 返回 `suspended`：等待对象，以及暂停时是否已收到用户中止。 */
  suspended?: { waitingFor: WaitingFor; abort?: RunAbortBy };
}

/** 处理函数的返回值：`ensure` 表示任务完成后再调用一次 ensureRun。 */
export type ProcessResult = "ensure" | undefined;

/**
 * `broken`：编排自身出错，已尽力标记失败。之后仍 ensureRun：标记成功时触发消息已被消费，只有更新的消息才起新一轮；
 * 标记也失败时运行停在 running，而任务此时已完成并移除，`run-orphan-check` 会把它标记为失败——
 * 每一轮都要有新的用户消息，不会形成无限重试。
 */
type ExecResult = "finished" | "interrupted" | "abandoned" | "broken" | "suspended";

/**
 * The job goes back to its queue without using up an attempt: at once for no delay (straight to
 * waiting, never the delayed set "due now", which runs only once a worker promotes it), else
 * after `delayMs`.
 */
async function requeue(
  job: Job<RunJobData>,
  token: string | undefined,
  delayMs: number,
): Promise<never> {
  if (delayMs <= 0) return requeueNow(job, token);
  await job.moveToDelayed(Date.now() + delayMs, token);
  throw new DelayedError();
}

/** An account's display name ("" when it is gone). */
async function accountName(db: KernelSchemaDb, accountId: string): Promise<string> {
  const row = await db
    .selectFrom("accounts")
    .select("display_name")
    .where("id", "=", accountId)
    .executeTakeFirst();
  return row?.display_name ?? "";
}

/**
 * 运行 worker（只在含 `worker` 角色的进程消费）：领取 `cap-kernel-runs` 与 `cap-kernel-subagent-runs` 的任务
 * （两个 `@Processor`，见 run-processors.ts），取会话锁与组织配额，调用 AgentLoop，按结果写终态事件并推进
 * `consumed_seq`；结束后再调用一次 `ensureRun` 处理运行期间到达但没被吸收的消息（Review Focus 2）。
 */
@Injectable()
export class RunWorker {
  /** The two run queues' BullMQ workers (spec §7.4), once {@link start}ed on the worker role. */
  private workers: Worker<RunJobData, ProcessResult>[] = [];
  private readonly active = new Map<string, ActiveRun>();
  /** 进行中的「任务结束后」处理（完成后的 ensureRun、失败标记）：停机时等它们做完再关闭队列。 */
  private readonly followUps = new Set<Promise<unknown>>();
  private closing = false;
  /** close() 开始时触发：ensureRun 重试不再等待退避间隔。 */
  private readonly closingSignal = new AbortController();
  private readonly loop: AgentLoop;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(EventLog) private readonly eventLog: EventLog,
    @Inject(ConversationLock) private readonly lock: ConversationLock,
    @Inject(RUN_QUOTA) private readonly quota: OrgQuota,
    @Inject(RunAbort) private readonly abort: RunAbort,
    @Inject(RunQueue) private readonly queue: Pick<RunQueue, "ensureRun">,
    @Inject(SettingsService) private readonly settings: Pick<SettingsService, "get">,
    @Inject(AgentLoops) loops: AgentLoops,
    @Inject(RunSteps) steps: RunSteps,
    @Inject(CompactionService) private readonly compaction: Pick<CompactionService, "force">,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) private readonly log: Logger,
    @Inject(KERNEL_BUS) private readonly bus: ExtensionContext["bus"],
    /** 运行到达终态后删除该运行（thread_id = runId）的 checkpoint thread（只用于续跑，结束后无用）。 */
    @Inject(KyselyCheckpointSaver)
    private readonly checkpoints: Pick<KyselyCheckpointSaver, "deleteThread">,
    /** loop 返回 `suspended` 后把运行置为 waiting（释放会话锁与配额之后）; the child lifecycle. */
    @Inject(Waits)
    private readonly waits: Pick<
      Waits,
      "suspend" | "childFinished" | "stopChildren" | "stopDescendantsOfStopped"
    >,
    /** `run.started` (the channel outbound enqueues the conversation's IM delivery). */
    @Inject(KernelEvents) private readonly events: KernelEvents,
    /** A completed run enqueues the conversation's title job. */
    @Inject(TitleQueue) private readonly titles: Pick<TitleQueue, "maybeEnqueue">,
    /** A completed or max_steps run enqueues its prompt suggestion job (a hint, never throws). */
    @Inject(PromptSuggestionQueue)
    private readonly suggestions: Pick<PromptSuggestionQueue, "maybeEnqueue">,
    /** Resolves a switched-to model at run start (fallback when it is gone; UI refresh B). */
    @Inject(ProviderRegistry) private readonly models: Pick<ProviderRegistry, "resolve">,
    /** Run start's skills catalog snapshot. */
    @Inject(SkillsCatalogService)
    private readonly skillsCatalog: Pick<SkillsCatalogService, "record">,
    /** Run start's run context (run context spec §5): who the agent is, the day, the person. */
    @Inject(RunContextService) private readonly runContext: Pick<RunContextService, "record">,
    /** Run start's plugin context (memory plugin spec §6.1): the `context@1` providers' text. */
    @Inject(PluginContextService)
    private readonly pluginContext: Pick<PluginContextService, "record">,
    /** Run start's project knowledge (project root spec §4.4): a bound project's AGENTS.md, skills. */
    @Inject(ProjectKnowledgeService)
    private readonly projectKnowledge: Pick<ProjectKnowledgeService, "record">,
    /** The run's resolved tools, for the plugin context's `tools` (chat runs with providers). */
    @Inject(ToolRegistry) private readonly tools: Pick<ToolRegistry, "forAgent">,
    @Inject(RunExecution) private readonly execution: RunExecution,
    @Inject(RunFinish) private readonly finisher: Pick<RunFinish, "finish">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The steps' live drafts this process writes for the runs it executes. */
    @Inject(RunDrafts) private readonly drafts: RunDrafts,
    /** A chat run's finish decides, outside any transaction, whether it arms idle compaction. */
    @Inject(IdleArm) private readonly idleArm: Pick<IdleArm, "decide">,
    /** A chat run's start logs a return to an idle conversation (best effort). */
    @Inject(IdleReturn) private readonly idleReturn: Pick<IdleReturn, "record">,
    @Optional() @Inject(RUN_HOOKS) private readonly hooks?: RunHooks,
  ) {
    this.loop = loops.create(steps.deps);
  }

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * Starts consuming (worker role only): `workers` are the `@Processor` workers of both run queues
   * (built with `runtime.workerConcurrency`, `jobLockMs`, `stalledIntervalMs`; never autorun).
   */
  start(workers: Worker<RunJobData, ProcessResult>[]): void {
    if (this.workers.length > 0 || this.closing) return;
    this.workers = workers;
    for (const w of workers) {
      void w.run().catch((err) => this.onError(err, w.name));
    }
  }

  /** A worker's `error` event. */
  onError(err: Error, queue: string): void {
    this.log.error("run worker error", { err, queue });
  }

  /**
   * A job completed (the worker's `completed` event). ensureRun after a run goes after its job
   * completed and left the queue: when the latest unconsumed message is this run's own trigger
   * (e.g. a run ended by its deadline without absorbing it, R34), the new job has this job's id
   * and would be dropped as a duplicate while this one is still active. Relies on BullMQ moving
   * the job to completed (deleted by removeOnComplete) before emitting "completed" (pinned by the
   * R34 test).
   */
  onCompleted(job: Job<RunJobData>, result: ProcessResult): void {
    if (result !== "ensure") return;
    const { conversationId, runId } = job.data;
    this.track(
      this.inConversationOrg(conversationId, () =>
        this.ensureAfterRun(conversationId, runId),
      ).catch((err) => this.log.error("cannot run completion follow-up", { runId, err })),
    );
  }

  private async inConversationOrg(
    conversationId: string,
    handle: () => Promise<void>,
  ): Promise<void> {
    const orgId = await resolveConversationOrg(this.db, conversationId);
    if (orgId !== undefined) await withOrgScope(orgId, handle);
  }

  /** A job failed (the worker's `failed` event). */
  onFailed(job: Job<RunJobData> | undefined, err: Error): void {
    this.log.error("run job failed", { jobId: job?.id, runId: job?.data.runId, err });
    if (job) {
      this.track(
        this.inConversationOrg(job.data.conversationId, () =>
          this.onJobFailed(job.data, err),
        ).catch((e) =>
          this.log.error("cannot mark failed run job", { runId: job.data.runId, err: e }),
        ),
      );
    }
  }

  /**
   * The run's stream sink: deltas on the conversation's topic (any replica's subscribers get them)
   * and the steps' live drafts in Redis ({@link streamSink}, spec 2026-11-07 §3.2).
   */
  private sinkFor(conversationId: string): StreamSink {
    return streamSink(conversationId, { bus: this.bus, drafts: this.drafts, log: this.log });
  }

  /**
   * After any terminal commit of a run that is not a sub-agent's (sub-agents spec §12): stops its
   * active fork invocation child on its behalf (no account); background `Agent` children keep
   * running (agent map spec §5.4), unless a person stopped the run: then the sub-agents of its
   * windows stop too, also one it dispatched after the stop read the tree (agent map spec §6,
   * changed in acceptance 2026-11-13). The terminal transaction owed the same stops
   * (`stop-tree`), the backstop when this call never happens.
   */
  private async stopChildren(runId: string): Promise<void> {
    try {
      await this.waits.stopChildren(runId, null);
    } catch (err) {
      this.log.error("cannot stop the sub-agents of a finished run", { runId, err });
    }
    try {
      await this.waits.stopDescendantsOfStopped(runId);
    } catch (err) {
      this.log.error("cannot stop the sub-agents of a stopped run", { runId, err });
    }
  }

  /**
   * After a sub-agent run's terminal state committed (sub-agents spec §7.3): reports it to the
   * parent. Called with any run id whose conversation may be a child; runs that were not
   * dispatched are ignored. Errors are logged: the terminal transaction owed the same delivery
   * (`deliver-to-parent`) and stop (`stop-tree`), which repair a missed call.
   */
  private async childFinished(runId: string): Promise<void> {
    try {
      await this.waits.childFinished(runId);
    } catch (err) {
      this.log.error("cannot report finished sub-agent run to its parent", { runId, err });
    }
    // a sub-agent a person stopped stops its descendants too, also one it dispatched after the
    // tree stop read the tree (agent map spec §6); any other end leaves them running
    try {
      await this.waits.stopDescendantsOfStopped(runId);
    } catch (err) {
      this.log.error("cannot stop the descendants of a stopped sub-agent", { runId, err });
    }
  }

  /**
   * 任务结束后的 ensureRun，失败按 {@link ENSURE_RETRY_DELAYS_MS} 退避重试；停机开始后不再等待间隔
   * （剩余的尝试立即进行，close() 以剩余预算为限等待）。全部失败只记日志，不抛出。
   */
  private async ensureAfterRun(conversationId: string, runId: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.hooks?.beforeEnsureRun?.(conversationId, attempt);
        await this.queue.ensureRun(conversationId);
        return;
      } catch (err) {
        const delay = ENSURE_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) {
          this.log.error("ensureRun after run failed; giving up", {
            conversationId,
            runId,
            attempts: attempt + 1,
            err,
          });
          return;
        }
        this.log.warn("ensureRun after run failed; retrying", {
          conversationId,
          runId,
          attempt,
          err,
        });
        await this.retryDelay(delay);
      }
    }
  }

  /** 等待 ms 毫秒；停机开始时立即返回。 */
  private retryDelay(ms: number): Promise<void> {
    const signal = this.closingSignal.signal;
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const t = setTimeout(done, ms);
      t.unref();
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /** 登记一个任务结束后的处理，做完自动移除。 */
  private track(p: Promise<unknown>): void {
    this.followUps.add(p);
    void p.finally(() => this.followUps.delete(p));
  }

  /**
   * A final BullMQ failure settles the run and revokes its PG claim. Never release a Redis
   * acquisition by run id: another execution of that same run may now own it. The abandoned
   * acquisition expires; terminal follow-up consumes the trigger and clears its checkpoints.
   */
  private async onJobFailed(data: RunJobData, err: Error): Promise<void> {
    const { runId, conversationId } = data;
    const stalled = /stalled/i.test(err.message);
    // Never release by run id: a newer acquisition may own the same run. The terminal
    // transaction revokes the persisted claim; the acquisition itself expires or releases.
    // 运行已进入 waiting（暂停后任务才失败）：它有自己的续跑路径（人工决定 / 超时任务），不标记失败。
    const cur = await this.db
      .selectFrom("runs")
      .select("status")
      .where("id", "=", runId)
      .executeTakeFirst();
    if (cur?.status === "waiting") {
      this.log.warn("run job failed after the run was suspended; leaving it waiting", { runId });
      return;
    }
    await this.finish(
      conversationId,
      runId,
      "failed",
      null,
      {
        type: "run_failed",
        payload: {
          error: stalled
            ? {
                code: "run.stalled",
                message: "The run was interrupted too many times and will not continue",
              }
            : { code: "run.internal", message: "The run failed unexpectedly" },
        },
      },
      false,
    );
    await this.dropCheckpoints(runId);
    // the kind is not loaded here: both are no-ops for the other kind
    await this.childFinished(runId);
    await this.stopChildren(runId);
    await this.ensureAfterRun(conversationId, runId);
  }

  /**
   * 优雅停机：停止领取新任务 → 向本进程的运行发停机信号（loop 在下一个步骤边界返回 `interrupted`，
   * 任务回到队列）→ 在 budgetMs 内等它们结束。超出预算的运行放弃执行（停止续租会话锁、强制关闭
   * worker，不再续任务锁），由 BullMQ 的 stalled 机制交给其他 worker 续跑。
   */
  async close(budgetMs: number): Promise<void> {
    const workers = this.workers;
    if (workers.length === 0) return;
    const deadline = Date.now() + Math.max(0, budgetMs);
    this.workers = [];
    this.closing = true;
    this.closingSignal.abort();
    await Promise.all(
      workers.map((w) =>
        w.pause(true).catch((err) => this.log.warn("run worker pause failed", { err })),
      ),
    );
    for (const a of this.active.values()) a.shutdown.abort();
    const all = Promise.all([...this.active.values()].map((a) => a.done));
    const finished = await waitWithin(all, budgetMs);
    if (!finished) {
      for (const [runId, a] of this.active) {
        a.abandoned = true;
        a.lease.abandon();
        a.quota?.abandon();
        a.stopTimers();
        this.log.warn(
          "run did not reach a step boundary before shutdown; leaving it to another worker",
          {
            runId,
          },
        );
      }
    }
    await Promise.all(workers.map((w) => w.close(!finished)));
    // 关闭期间完成 / 失败的任务登记的后续处理（ensureRun 等）要在调用方关闭运行队列之前做完，
    // 否则投递半途被打断，待处理的消息无人处理。以剩余预算为限（至少留一点时间）。
    if (this.followUps.size > 0) {
      await waitWithin(
        Promise.allSettled([...this.followUps]),
        Math.max(FOLLOW_UP_MIN_WAIT_MS, deadline - Date.now()),
      );
    }
  }

  /** One run job (the `@Processor`s of both run queues call it). */
  async process(job: Job<RunJobData>, token: string | undefined): Promise<ProcessResult> {
    if (this.closing) return requeue(job, token, 0);
    const { runId, conversationId } = job.data;
    const orgId = await resolveRunOrg(this.db, runId, conversationId);
    if (orgId === undefined) {
      // An inconsistent delivery must not delete a different conversation's checkpoints.
      if ((await resolveRunOrg(this.db, runId)) !== undefined) return;
      await this.dropCheckpoints(runId);
      return (await resolveConversationOrg(this.db, conversationId)) !== undefined
        ? "ensure"
        : undefined;
    }
    return withOrgScope(orgId, () => this.processInOrg(job, token));
  }

  private async processInOrg(
    job: Job<RunJobData>,
    token: string | undefined,
  ): Promise<ProcessResult> {
    const { runId, conversationId } = job.data;
    const run = await this.db
      .selectFrom("runs")
      .select([
        "id",
        "status",
        "agent_version",
        "trigger_account_id",
        "trigger_seq",
        "automation_run_id",
        "started_at",
        "waited_ms",
        "budget_run_id",
        "compact",
        "compact_origin",
        "idle_mode",
      ])
      .where("conversation_id", "=", conversationId)
      .where("id", "=", runId)
      .executeTakeFirst();
    // 重复投递的任务发现运行已不存在或已结束（例如上一个处理者写完终态后、做后续检查前崩溃）：
    // 仍做一次结束后的 ensureRun，避免那时到达的消息无人处理。
    if (!run || TERMINAL_STATUSES.has(run.status)) {
      await this.dropCheckpoints(runId);
      // a sub-agent run whose finisher may have crashed before reporting to the parent (idempotent)
      if (run) await this.childFinished(runId);
      return "ensure";
    }
    // 运行在等人处理（例如暂停后本任务被 stalled 机制重新投递）：不执行，续跑由处理 / 超时发起的新任务负责。
    if (run.status === "waiting") return;
    await this.hooks?.afterRunRead?.(runId, conversationId);
    const found = await this.db
      .selectFrom("conversations")
      .innerJoin("orgs", "orgs.id", "conversations.org_id")
      .select([
        "org_id",
        "agent_id",
        "kind",
        "subagent_depth",
        "source",
        "account_id",
        "orgs.settings",
      ])
      .where("conversations.id", "=", conversationId)
      .executeTakeFirst();
    if (!found) return;
    // the run makes it an agent conversation (an external one has no runs)
    const conv = { ...found, agent_id: agentIdOf(found), kind: agentKindOf(found.kind) };

    // 会话锁 TTL 与任务锁一致：持有者崩溃后，任务被判定 stalled 时会话锁也差不多同时过期。
    const lease = await this.lock.acquire(
      conversationId,
      runId,
      this.hooks?.lockTtlMs ?? this.config.get().runtime.jobLockMs,
    );
    if (!lease) return requeue(job, token, LOCK_BUSY_DELAY_MS);

    // A sub-agent stopped while still queued (its parent's stop or wait timeout) ends here, before
    // taking an org run slot: under a full quota it would otherwise wait for a slot only to be
    // aborted, and its parent would stay waiting meanwhile (final review m7)
    if (conv.kind === "subagent" && run.status === "queued") {
      const stop = await this.abort.requested(runId);
      if (stop !== null) {
        try {
          await this.finish(conversationId, runId, "aborted", null, {
            type: "run_aborted",
            payload: {
              byAccountId: stop.byAccountId,
              reason: "user",
              ...(stop.detail !== undefined && { detail: stop.detail }),
            },
          });
        } finally {
          await lease
            .release()
            .catch((err) => this.log.warn("conversation lock release failed", { runId, err }));
        }
        await this.dropCheckpoints(runId);
        await this.childFinished(runId);
        return "ensure";
      }
    }

    let settle!: () => void;
    const state: ActiveRun = {
      shutdown: new AbortController(),
      executionAbort: new AbortController(),
      abandoned: false,
      leaseLost: false,
      lease,
      stopTimers: () => {},
      done: new Promise<void>((r) => {
        settle = r;
      }),
    };
    this.active.set(runId, state);
    // 停机开始后才登记的运行（close() 的快照之后）：同样在步骤边界停下。
    if (this.closing) state.shutdown.abort();
    // Lease loss cancels the in-flight request now; PG claim fencing rejects stale writes.
    lease.onLost(() => {
      state.leaseLost = true;
      state.shutdown.abort();
      state.executionAbort.abort();
      state.quota?.abandon();
      if (this.active.get(runId) === state) this.drafts.release(runId);
    });
    let claim: ExecutionClaim | null = null;
    let entered = false;
    let delayMs: number | null = null;
    try {
      const limit = await orgRunLimit(this.settings, this.config, conv.org_id);
      const memberLimit = Math.min(
        limit,
        parseOrgSettings(conv.settings).memberRunConcurrency ??
          this.config.get().runtime.memberRunConcurrency,
      );
      // Fair scheduling also needs the persisted initiator when member run limits are off.
      // A lookup failure must fail the job before any model call can enter the service queue.
      const accountId = await runPrincipalAccount(this.db, run, conv.kind);
      const slot = await this.quota.enter(
        conv.org_id,
        `${runId}/${lease.executionId}`,
        limit,
        ORG_QUOTA_LEASE_MS,
        accountId && memberLimit > 0 ? { accountId, limit: memberLimit } : undefined,
      );
      if (slot !== undefined) state.quota = slot;
      entered = slot !== undefined;
      if (!entered) {
        delayMs = QUOTA_FULL_DELAY_MS;
      } else {
        claim = await this.execution.claim(
          conversationId,
          runId,
          lease.executionId,
          () => !lease.lost && !state.abandoned,
        );
        if (claim === null) return "ensure";
        const r = await this.execution
          .withClaim(
            claim,
            () => !lease.lost && !state.abandoned,
            async () => {
              const result = await this.execute(run, { id: conversationId, ...conv }, state);
              if (state.suspended) {
                await this.waits.suspend(
                  runId,
                  conversationId,
                  state.suspended.waitingFor,
                  state.suspended.abort,
                );
              }
              return result;
            },
            accountId,
          )
          .catch(async (err: unknown): Promise<ExecResult> => {
            if (state.abandoned) return "abandoned";
            if (state.leaseLost || err instanceof ExecutionRevoked) return "interrupted";
            // 编排自身出错（如写事件失败）：尽力把运行标记为失败，避免会话卡在 running。
            this.log.error("run orchestration failed", { conversationId, runId, err });
            try {
              await this.execution.withClaim(
                claim as ExecutionClaim,
                () => !lease.lost && !state.abandoned,
                () =>
                  this.finish(conversationId, runId, "failed", null, {
                    type: "run_failed",
                    payload: {
                      error: { code: "run.internal", message: "The run failed unexpectedly" },
                    },
                  }),
              );
            } catch (failure) {
              if (failure instanceof ExecutionRevoked) return "interrupted";
              this.log.error("cannot mark run as failed", { runId, err: failure });
            }
            return "broken";
          });
        if (r === "interrupted") delayMs = 0;
      }
    } finally {
      state.stopTimers();
      if (!state.abandoned) {
        // releasing the slot stops its renewal and leaves (a failure is logged by the lock service)
        if (entered) await state.quota?.release();
        // 锁已丢失时不释放（已不属于本运行；RELEASE 虽比对 runId，这里也不再触碰）。
        if (!state.leaseLost) {
          await lease
            .release()
            .catch((err) => this.log.warn("conversation lock release failed", { runId, err }));
        }
      }
      if (this.active.get(runId) === state) this.active.delete(runId);
      settle();
    }
    if (state.abandoned) return;
    if (delayMs !== null) return requeue(job, token, delayMs);
    // Suspension was committed under the execution fence before releasing the lease. Keep its
    // checkpoint; the decision/timeout owns resumption and this job starts no follow-up run.
    if (state.suspended) return;
    // Terminal states are immutable. A stale execution cannot delete a running/waiting
    // successor's checkpoint, while a completed run no longer needs any checkpoint.
    const settled = await this.db
      .selectFrom("runs")
      .select("status")
      .where("id", "=", runId)
      .executeTakeFirst();
    if (!settled || !TERMINAL_STATUSES.has(settled.status)) return;
    await this.dropCheckpoints(runId);
    if (conv.kind === "subagent") await this.childFinished(runId);
    else await this.stopChildren(runId);
    return "ensure";
  }

  private async execute(
    run: {
      id: string;
      status: string;
      agent_version: number;
      trigger_account_id: string;
      trigger_seq: string;
      automation_run_id: string | null;
      started_at: Date | null;
      waited_ms: string;
      budget_run_id: string | null;
      compact: boolean;
      compact_origin: CompactOrigin | null;
      idle_mode: IdleMode | null;
    },
    conv: {
      id: string;
      org_id: string;
      agent_id: string;
      kind: AgentConversationKind;
      subagent_depth: number;
      source: ConversationSource;
      account_id: string;
    },
    state: ActiveRun,
  ): Promise<ExecResult> {
    const runId = run.id;
    const conversationId = conv.id;
    const runtime = this.config.get().runtime;
    let agent: AgentDefinition;
    // a chat run's saved agent version, under the conversation's model switch (UI refresh B); a
    // sub-agent has none: it never takes a selection
    let saved: AgentDefinition | undefined;
    /** The run's step limit; `undefined` = no limit (`runtime.maxSteps` 0). */
    let maxSteps = tightestLimit(runtime.maxSteps);
    let parent: SubagentParent | undefined;
    /** A sub-agent's name in its run context: the roster name, or the forked skill's. */
    let childName: string | undefined;
    if (conv.kind === "subagent") {
      // a sub-agent runs its effective definition frozen at dispatch, never agent_versions
      // (spec §6.3), and works for the parent call that dispatched this run
      const started = await this.eventLog.findByIdem(conversationId, "subagent_started");
      if (started?.type !== "subagent_started") {
        throw new Error(`sub-agent conversation ${conversationId} has no subagent_started`);
      }
      // a follow-up runs with its task message's narrowing (final review I1): the frozen tools
      // and org skills the current version still allows, recorded at its dispatch
      const trigger = (
        await this.eventLog.readAfter(conversationId, Number(run.trigger_seq) - 1, 1)
      )[0];
      agent = childRunDefinition(
        normalizeStoredDefinition(started.payload.definition),
        trigger?.type === "user_message" && trigger.seq === Number(run.trigger_seq)
          ? trigger.payload.dispatch?.narrowed
          : undefined,
      );
      // the tighter of the logged limit and the deployment's (0 in either = no limit there)
      maxSteps = tightestLimit(started.payload.maxSteps, runtime.maxSteps);
      childName = started.payload.template.invokedSkill?.name ?? started.payload.agentType;
      const row = await dispatchOfChildRun(this.db, runId);
      const otherAgent = started.payload.template.source === "agent";
      const parentConversationId =
        row?.parentConversationId ?? started.payload.parent.conversationId;
      if (conv.subagent_depth < 1)
        throw new Error(`Invalid depth for sub-agent conversation ${conversationId}`);
      const depth = conv.subagent_depth - 1;
      const rootConversationId =
        depth === 0
          ? parentConversationId
          : await rootConversationOf(this.db, parentConversationId);
      // the tree's budget window of THIS run (agent map spec §6): its own `budget_run_id`, set when
      // it was created (a dispatch, or a wake run from the root's current window), else its
      // dispatch's; never derived from the parent run, which for a wake run is the first dispatch's
      const budgetRunId = run.budget_run_id ?? row?.budgetRunId;
      parent = row
        ? {
            conversationId: row.parentConversationId,
            runId: row.parentRunId,
            callId: row.parentCallId,
            depth,
            rootConversationId,
            otherAgent,
            ...(budgetRunId !== undefined && { budgetRunId }),
            ...(row.forSkill === true && { forSkill: true }),
          }
        : {
            conversationId: started.payload.parent.conversationId,
            runId: started.payload.parent.runId,
            callId: started.payload.parent.callId,
            depth,
            rootConversationId,
            otherAgent,
            ...(budgetRunId !== undefined && { budgetRunId }),
          };
    } else {
      const version = await this.db
        .selectFrom("agent_versions")
        .select("definition")
        .where("agent_id", "=", conv.agent_id)
        .where("version", "=", run.agent_version)
        .executeTakeFirstOrThrow();
      saved = normalizeStoredDefinition(version.definition);
      agent = saved;
    }

    // the trigger account's role, read once per run for the plugin context and plugin tool
    // handlers (memory plugin spec §6.2); an account no longer in the org counts as a guest
    const role =
      (
        await this.db
          .selectFrom("memberships")
          .select("role")
          .where("org_id", "=", conv.org_id)
          .where("account_id", "=", run.trigger_account_id)
          .executeTakeFirst()
      )?.role ?? "guest";

    let startedAt = run.started_at;
    // The model / effort switch in effect (UI refresh B): the latest `model_switched` before this
    // run's `run_started`, read under the conversation lock when the run starts, so a replay
    // (`selectionAt`) sees exactly what the run used.
    // A sub-agent (no `saved`) runs its frozen definition as is.
    const existingStart = await this.eventLog.findByIdem(conversationId, `run_started:${runId}`);
    if (existingStart && saved !== undefined) {
      agent = effectiveDefinition(
        saved,
        await readSelection(this.db, conversationId, existingStart.seq),
      );
    }
    // a manual compaction run (context compaction spec §4.7): the shared compaction execution
    // instead of the agent loop, no model step, nothing absorbed
    if (run.compact) {
      return this.executeCompaction(run, conv, agent, saved, startedAt, state);
    }
    if (run.status === "queued" || startedAt === null) {
      if (!existingStart) {
        await this.hooks?.beforeRunStarted?.(runId, conversationId);
        if (saved !== undefined)
          await this.fallBackIfUnavailable(conv.org_id, conversationId, runId, saved);
        const started = await this.appendRunStarted(conversationId, run, agent, saved);
        // the status was read before the conversation lock: a stop that ended the run meanwhile
        // (a queued run's direct abort, an orphan abort) wins, and the run never starts
        if (started.terminal) return "finished";
        agent = started.agent;
        const toSeq = started.toSeq;
        if (toSeq !== undefined) await this.eventLog.notify(conversationId, toSeq);
        // a return to an idle conversation (idle compaction spec S11): off the run's path, never
        // throws; this branch is a non-compact run's first start
        if (conv.kind === "chat") this.track(this.idleReturn.record(conv, runId));
      }
      // Skills catalog snapshot (ruling M17): written before the run is running, and again on a
      // crash retry (deduped by its idem key). Both records re-read the run under the conversation
      // and run row locks in their append transactions: a stop that ended it meanwhile (a retried
      // start reads `queued` before any lock) wins, nothing is appended after its end, and the run
      // never starts.
      const catalogged = await this.skillsCatalog.record(
        {
          orgId: conv.org_id,
          agentId: conv.agent_id,
          conversationId,
          runId,
          agent,
        },
        { log: this.log },
      );
      if (!catalogged) return "finished";
      // run context (spec §5): after the catalog, before the run is running, so before any
      // compaction and model call; a retried run start finds its event or no change
      const contexted = await this.runContext.record({
        orgId: conv.org_id,
        conversationId,
        runId,
        triggerSeq: Number(run.trigger_seq),
        agent,
        ...(parent !== undefined && {
          subagent: {
            parentConversationId: parent.conversationId,
            parentRunId: parent.runId,
            name: childName ?? agent.name,
          },
        }),
      });
      if (!contexted) return "finished";
      // plugin context (memory plugin spec §6.1): after the run context, still before the run is
      // running; the providers are asked outside any transaction, a chat run only, so a stop may
      // end the run meanwhile: its append transaction re-reads the run under the locks
      const pluginContexted = await this.pluginContext.record({
        orgId: conv.org_id,
        conversationId,
        runId,
        agentId: conv.agent_id,
        agentName: agent.name,
        ownerAccountId: conv.account_id,
        // only a chat run asks the providers
        ownerName: conv.kind === "chat" ? await accountName(this.db, conv.account_id) : "",
        triggerAccountId: run.trigger_account_id,
        source: conv.source,
        role,
        kind: conv.kind,
        toolKeysByPlugin: () => this.pluginToolKeys(conv, agent),
        // the run's own abort watch starts with its execution below: until then, the shutdown
        signal: state.shutdown.signal,
      });
      if (!pluginContexted) return "finished";
      // project knowledge (project root spec §4.4): a conversation bound to a project reads its
      // AGENTS.md and skills on the device before the first model call, outside any transaction;
      // a free one reads nothing, a sub-agent copies its root's latest snapshot. Its append
      // re-reads the run under the locks, as above.
      const projectRead = await this.projectKnowledge.record({
        orgId: conv.org_id,
        conversationId,
        runId,
        kind: conv.kind,
        // a sub-agent copies its root's snapshot: it works in the root's project
        ...(parent !== undefined && { rootConversationId: parent.rootConversationId }),
        signal: state.shutdown.signal,
      });
      if (!projectRead) return "finished";
      await this.hooks?.beforeRunning?.(runId, conversationId);
      // never over a terminal status: a run finished meanwhile stays finished
      const updated = await this.markRunning(runId);
      if (updated === undefined) return "finished";
      startedAt = updated.started_at as Date;
    }
    // the run executes (a first start, a resume, a stalled takeover): a hint to the side paths (the
    // channel outbound delivers its output to IM), after the start went through, never for a run a
    // stop ended first; a failure does not affect the run
    void this.events.emit("run.started", { conversationId, runId });
    // 截止时间以首次开始为准：停机后在其他 worker 续跑也不重新计时；等人处理的时长（waited_ms）不计入。
    // `runtime.maxRunSeconds` 0: no deadline, no timer (the run ends when the model stops or is stopped)
    const deadline = runDeadline(
      startedAt.getTime() + Number(run.waited_ms),
      runtime.maxRunSeconds,
    );

    const ac = new AbortController();
    let abortedBy: string | null | undefined;
    let abortDetail: RunAbortDetail | undefined;
    let deadlineHit = false;
    const deadlineTimer =
      deadline === undefined
        ? undefined
        : setTimeout(
            () => {
              deadlineHit = true;
              ac.abort();
            },
            Math.max(0, deadline - Date.now()),
          );
    state.stopTimers = () => {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    };

    let unwatch: (() => Promise<void>) | undefined;
    try {
      unwatch = await this.abort.watch(runId, (by, detail) => {
        abortedBy = by;
        abortDetail = detail;
        ac.abort();
      });

      // 取得会话锁之后再读 consumed_seq（锁内不会有别的运行推进它）。
      const { consumed_seq } = await this.db
        .selectFrom("conversations")
        .select("consumed_seq")
        .where("id", "=", conversationId)
        .where("org_id", "=", conv.org_id)
        .executeTakeFirstOrThrow();
      const startConsumed = Number(consumed_seq);
      let absorbed = startConsumed;
      const pendingAbsorbable = async (afterSeq: number): Promise<AbsorbableEvent[]> => {
        // loop 声明已吸收到 afterSeq（续跑时来自 checkpoint，可能包含之前进程吸收的消息）。
        absorbed = Math.max(absorbed, afterSeq);
        const out: AbsorbableEvent[] = [];
        let after = Math.max(afterSeq, startConsumed);
        for (;;) {
          const page = await this.eventLog.readAfter(conversationId, after, READ_PAGE);
          // messages and finished background tasks (spec 2026-11-05-background-bash-design §2.4)
          for (const e of page) if (isAbsorbable(e)) out.push(e);
          const last = page.at(-1);
          if (page.length < READ_PAGE || !last) break;
          after = last.seq;
        }
        // phase D run boundary: a fork invocation is absorbed only by the run it triggers, so it
        // always starts its own run (a chat's only; a child's task message is never cut)
        const kept = conv.kind === "chat" ? forkBoundary(out, Number(run.trigger_seq)) : out;
        for (const e of kept) absorbed = Math.max(absorbed, e.seq);
        return kept;
      };

      let outcome: LoopOutcome;
      try {
        const trigger =
          conv.kind === "chat" && conv.source === "web" && run.automation_run_id === null
            ? (await this.eventLog.readAfter(conversationId, Number(run.trigger_seq) - 1, 1))[0]
            : undefined;
        // abort-any(short): both roots are controllers of this run and end with it
        outcome = await this.loop.run({
          humanRoot:
            trigger?.type === "user_message" &&
            trigger.seq === Number(run.trigger_seq) &&
            trigger.payload.authorAccountId === run.trigger_account_id &&
            !trigger.payload.schedule &&
            !trigger.payload.automationEvent &&
            !trigger.payload.dispatch,
          restoreConsumed: (seq) => {
            absorbed = Math.max(absorbed, seq);
          },
          orgId: conv.org_id,
          conversationId,
          runId,
          agentId: conv.agent_id,
          triggerAccountId: run.trigger_account_id,
          source: conv.source,
          ownerAccountId: conv.account_id,
          role,
          agent,
          agentVersion: run.agent_version,
          signal: AbortSignal.any([ac.signal, state.executionAbort.signal]),
          shutdown: state.shutdown.signal,
          sink: (() => {
            const sink = this.sinkFor(conversationId);
            return (delta) => {
              if (!state.lease.lost && !state.abandoned && this.active.get(runId) === state)
                sink(delta);
            };
          })(),
          pendingAbsorbable,
          limits: {
            ...(maxSteps !== undefined && { maxSteps }),
            ...(deadline !== undefined && { deadline }),
          },
          // a sub-agent's conversation fires hooks like a chat, with `parent` set (spec §11)
          conversationKind:
            conv.kind === "eval" ? "eval" : conv.kind === "subagent" ? "subagent" : "chat",
          ...(parent !== undefined && { parent }),
        });
      } catch (e) {
        if (state.abandoned) return "abandoned";
        if (state.leaseLost || e instanceof ExecutionRevoked) return "interrupted";
        const err =
          e instanceof RunError ? e : new RunError("run.internal", "The run failed unexpectedly");
        if (!(e instanceof RunError)) {
          this.log.error("agent loop threw", { conversationId, runId, err: e });
        }
        // 失败也推进 consumed_seq 到已吸收的位置：否则结束时的 ensureRun 会对同一条消息无限重试；
        // 用户看到 run_failed 后可以重发。
        await this.finish(conversationId, runId, "failed", absorbed, {
          type: "run_failed",
          payload: {
            error: {
              code: err.code,
              message: err.message,
              ...(err.budgetDetail && { budget: err.budgetDetail }),
            },
          },
        });
        return "finished";
      } finally {
        // the execution here ended: what this process held of the run's drafts goes
        if (this.active.get(runId) === state) this.drafts.release(runId);
      }
      if (state.abandoned) return "abandoned";
      // 锁在运行中丢失：无论 loop 返回什么都不写终态，任务回到队列由持锁者续跑。
      if (state.leaseLost) return "interrupted";

      // loop 因截止时间停下但按中止返回：按超时收尾。
      if (outcome.kind === "aborted" && abortedBy === undefined && deadlineHit) {
        outcome = { kind: "max_duration", consumedUpToSeq: absorbed };
      }
      switch (outcome.kind) {
        case "interrupted":
          return "interrupted";
        case "suspended":
          // 暂停与用户中止同时发生：仍先置 waiting，再按「等待中中止」取消等待并结束（见 Waits.suspend）。
          state.suspended = {
            waitingFor: outcome.waitingFor,
            ...(abortedBy !== undefined && {
              abort: {
                byAccountId: abortedBy,
                ...(abortDetail !== undefined && { detail: abortDetail }),
              },
            }),
          };
          return "suspended";
        case "aborted":
          await this.finish(conversationId, runId, "aborted", absorbed, {
            type: "run_aborted",
            payload: {
              byAccountId: abortedBy === undefined ? (outcome.byAccountId ?? null) : abortedBy,
              reason: "user",
              ...(abortDetail !== undefined && { detail: abortDetail }),
            },
          });
          break;
        case "max_duration": {
          // 超时只消费 loop 实际吸收的消息，不按触发消息兜底（R34）：截止时间可能在第一次吸收之前就已过
          // （如续跑时已超过 started_at + maxRunSeconds），这些消息没有被回复，留给结束后的 ensureRun 起新一轮。
          const consumed = Math.max(outcome.consumedUpToSeq, startConsumed);
          // idle compaction spec §4.2 (S4): decided before the terminal transaction, never throws
          const idleCompaction = await this.idleArm.decide(run, conv, outcome.kind);
          // decide awaited (possibly the model registry): the lease may have gone meanwhile
          if (state.abandoned) return "abandoned";
          if (state.leaseLost) return "interrupted";
          await this.finish(
            conversationId,
            runId,
            "completed",
            consumed,
            { type: "run_finished", payload: { reason: outcome.kind, consumedUpToSeq: consumed } },
            true,
            false,
            idleCompaction,
          );
          this.completed(conv.org_id, conversationId, runId, outcome.kind);
          break;
        }
        default: {
          // completed / max_steps / budget: the loop always absorbed the trigger message; still
          // floor to it
          const consumed = Math.max(outcome.consumedUpToSeq, Number(run.trigger_seq));
          const idleCompaction = await this.idleArm.decide(run, conv, outcome.kind);
          // decide awaited (possibly the model registry): the lease may have gone meanwhile
          if (state.abandoned) return "abandoned";
          if (state.leaseLost) return "interrupted";
          await this.finish(
            conversationId,
            runId,
            "completed",
            consumed,
            { type: "run_finished", payload: { reason: outcome.kind, consumedUpToSeq: consumed } },
            true,
            true,
            idleCompaction,
          );
          this.completed(conv.org_id, conversationId, runId, outcome.kind);
        }
      }
      return "finished";
    } finally {
      state.stopTimers();
      await unwatch?.().catch((err) => this.log.warn("abort unwatch failed", { runId, err }));
    }
  }

  /**
   * A compaction run (context compaction spec §4.7, a person's; idle compaction spec §5.1, the
   * idle job's): starts it (`run_started` with `trigger: "compact"`, and `compactOrigin: "idle"`
   * for an idle one; no skills/run/plugin context — nothing reaches the model as a request), runs
   * the shared compaction execution with the conversation's effective definition (an idle run
   * requires the in-context summary and never falls back to the transcript), and writes the
   * terminal state. The run records the summary and its usage only; nothing is absorbed and no
   * model step runs. A person's stop aborts it (`run_aborted`, no partial summary), and so does
   * input preempting an idle run (`reason: "superseded"`, no account); a shutdown or a lost lease
   * leaves it to another replica.
   */
  private async executeCompaction(
    run: {
      id: string;
      status: string;
      agent_version: number;
      trigger_account_id: string;
      trigger_seq: string;
      started_at: Date | null;
      compact_origin: CompactOrigin | null;
      idle_mode: IdleMode | null;
    },
    conv: {
      id: string;
      org_id: string;
      agent_id: string;
      source: ConversationSource;
    },
    agent: AgentDefinition,
    saved: AgentDefinition | undefined,
    startedAt: Date | null,
    state: ActiveRun,
  ): Promise<ExecResult> {
    const runId = run.id;
    const conversationId = conv.id;
    const origin = run.compact_origin;
    if (origin === null) throw new Error(`Missing origin for compact run ${runId}`);
    const existingStart = await this.eventLog.findByIdem(conversationId, `run_started:${runId}`);
    if (run.status === "queued" || startedAt === null) {
      if (!existingStart) {
        await this.hooks?.beforeRunStarted?.(runId, conversationId);
        const started = await this.appendRunStarted(conversationId, run, agent, saved, origin);
        // a stop that ended the run meanwhile (a queued run's direct abort) wins
        if (started.terminal) return "finished";
        agent = started.agent;
        if (started.toSeq !== undefined) await this.eventLog.notify(conversationId, started.toSeq);
      }
      await this.hooks?.beforeRunning?.(runId, conversationId);
      // never over a terminal status: a run finished meanwhile stays finished
      const updated = await this.markRunning(runId);
      if (updated === undefined) return "finished";
    }
    // the conversation lock is held: nothing absorbed the trigger seq meanwhile, and the summary
    // request's boundary is the current consumed position
    const { consumed_seq } = await this.db
      .selectFrom("conversations")
      .select("consumed_seq")
      .where("id", "=", conversationId)
      .where("org_id", "=", conv.org_id)
      .executeTakeFirstOrThrow();

    const ac = new AbortController();
    let abortedBy: string | null | undefined;
    let abortDetail: RunAbortDetail | undefined;
    let abortReason: RunAbortReason | undefined;
    const unwatch = await this.abort.watch(runId, (by, detail, reason) => {
      abortedBy = by;
      abortDetail = detail;
      abortReason = reason;
      ac.abort();
    });
    // a shutdown (or a lost lease, which aborts this signal too) stops at the stream boundary
    const stopForShutdown = () => ac.abort();
    state.shutdown.signal.addEventListener("abort", stopForShutdown, { once: true });
    // the shutdown may have begun before the listener was added (it would never fire): leave the
    // run to another replica instead of compacting through the stop
    if (state.shutdown.signal.aborted) {
      state.shutdown.signal.removeEventListener("abort", stopForShutdown);
      await unwatch().catch((err) => this.log.warn("abort unwatch failed", { runId, err }));
      return "interrupted";
    }
    try {
      await this.compaction.force(
        {
          orgId: conv.org_id,
          conversationId,
          runId,
          accountId: run.trigger_account_id,
          agentId: conv.agent_id,
          agent,
          agentVersion: run.agent_version,
          source: conv.source,
          conversationKind: "chat",
          absorbedUpToSeq: Number(consumed_seq),
          signal: ac.signal,
        },
        // R13: an idle run never sets `manual`; it runs in the mode it was armed in (a row from
        // before 0200 has none: cache, the in-context summary or nothing)
        origin === "idle" ? { origin, idleMode: run.idle_mode ?? "cache" } : { origin },
      );
    } catch (err) {
      if (state.abandoned) return "abandoned";
      if (state.leaseLost) return "interrupted";
      if (abortedBy === undefined) {
        // a shutdown abort: nothing terminal, the job goes back for another replica
        if (state.shutdown.signal.aborted) return "interrupted";
        if (!(err instanceof RunError)) throw err;
        await this.finish(conversationId, runId, "failed", null, {
          type: "run_failed",
          payload: {
            error: {
              code: err.code,
              message: err.message,
              ...(err.budgetDetail && { budget: err.budgetDetail }),
            },
          },
        });
        return "finished";
      }
      await this.finish(conversationId, runId, "aborted", null, {
        type: "run_aborted",
        // input preempted an idle run (idle compaction spec §5.2): no account, no queue pause
        payload:
          abortReason === "superseded"
            ? { byAccountId: null, reason: "superseded" }
            : {
                byAccountId: abortedBy,
                reason: "user",
                ...(abortDetail !== undefined && { detail: abortDetail }),
              },
      });
      return "finished";
    } finally {
      await unwatch().catch((err) => this.log.warn("abort unwatch failed", { runId, err }));
      state.shutdown.signal.removeEventListener("abort", stopForShutdown);
    }
    if (state.abandoned) return "abandoned";
    if (state.leaseLost) return "interrupted";
    // a failed compaction is still a finished compact run: it wrote `compaction_failed` and the
    // next step falls back to the fit guard, exactly as after an automatic one
    await this.finish(conversationId, runId, "completed", null, {
      type: "run_finished",
      payload: { reason: "completed", consumedUpToSeq: Number(consumed_seq) },
    });
    return "finished";
  }

  private completed(
    orgId: string,
    conversationId: string,
    runId: string,
    kind: "completed" | "max_steps" | "max_duration" | "budget" | "max_output",
  ): void {
    // a completed run enqueues the conversation's title job and, for completed / max_steps, its
    // prompt suggestion job; both are hints after the commit and never throw
    void this.titles.maybeEnqueue(orgId, conversationId);
    void this.suggestions.maybeEnqueue(conversationId, runId, kind);
  }

  /**
   * The run's extension tool keys by plugin, resolved as a chat run's first step lists them
   * (disabled tools, org switches, the conversation's source): a provider's `tools`.
   */
  private async pluginToolKeys(
    conv: { id: string; org_id: string; source: ConversationSource },
    agent: AgentDefinition,
  ): Promise<Map<string, string[]>> {
    const { tools } = await this.tools.forAgent(conv.org_id, {
      disabledTools: agent.disabledTools,
      subagentTools: agent.subagentTools,
      subagents: agent.subagents,
      sandboxConversationId: conv.id,
      source: conv.source,
    });
    const out = new Map<string, string[]>();
    for (const t of tools) {
      if (t.source.kind !== "plugin") continue;
      const keys = out.get(t.source.plugin) ?? [];
      keys.push(t.key);
      out.set(t.source.plugin, keys);
    }
    return out;
  }

  /**
   * When the conversation was switched to a model that no longer resolves (provider disabled,
   * model removed), writes `model_switched { model: null, effort: null, reason: "unavailable" }`
   * for this run (idempotent) and clears the cached selection: the run and the next ones use the
   * agent's model. A provider that only failed to list its models is not "gone" (the run's ladder
   * handles it). Resolved for the conversation's org (its effective provider config).
   */
  private async fallBackIfUnavailable(
    orgId: string,
    conversationId: string,
    runId: string,
    agent: AgentDefinition,
  ): Promise<void> {
    const sel = await readSelection(this.db, conversationId);
    if (sel.model === null || sameModel(sel.model, agent.model)) return;
    try {
      await this.models.resolve(orgId, sel.model);
      return;
    } catch (e) {
      if (e instanceof ProviderListError) return;
      if (!(e instanceof ApiError && e.code === "agent.model_unavailable")) throw e;
    }
    this.log.warn("switched-to model unavailable; falling back to the agent's model", {
      conversationId,
      runId,
      model: sel.model,
    });
    const ev = await this.fallBackIn(conversationId, runId, sel);
    if (ev === null) return;
    await this.eventLog.notify(conversationId, ev.seq);
    await this.eventLog.publishChanged(conversationId, "selection");
  }

  /**
   * Whether the run is gone or terminal, read in the caller's transaction under the locks
   * (conversation, then run, as `RunFinish.finishIn`): the job read its status before taking the
   * conversation lock, and a stop may have ended it since.
   */
  // org-filter: locks the conversation of the run this worker holds (kernel-written job id)
  private async endedUnderLocks(conversationId: string, runId: string): Promise<boolean> {
    await this.db
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", conversationId)
      .forUpdate()
      .execute();
    const row = await this.db
      .selectFrom("runs")
      .select("status")
      .where("id", "=", runId)
      .forUpdate()
      .executeTakeFirst();
    return !row || TERMINAL_STATUSES.has(row.status);
  }

  /**
   * `run_started` under the conversation row lock, with the model / effort switch in effect then
   * (a chat run's `saved` version under the conversation's selection): what the run uses. A
   * compact run (`compact` its origin) is marked `trigger: "compact"` (context compaction spec
   * §4.7), an idle one also `compactOrigin: "idle"` (absent = manual; idle compaction spec §5.1).
   */
  @Transactional({ propagation: "requires_new" })
  private async appendRunStarted(
    conversationId: string,
    run: { id: string; agent_version: number; trigger_account_id: string; trigger_seq: string },
    /** The definition so far (a sub-agent's frozen one is final). */
    current: AgentDefinition,
    saved: AgentDefinition | undefined,
    compact: CompactOrigin | null = null,
  ): Promise<{ toSeq: number | undefined; agent: AgentDefinition; terminal?: true }> {
    const t = this.db;
    if (await this.endedUnderLocks(conversationId, run.id)) {
      return { toSeq: undefined, agent: current, terminal: true };
    }
    const agent =
      saved !== undefined
        ? effectiveDefinition(saved, await readSelection(t, conversationId))
        : current;
    // a wake run's boundary is a finished background task (background Bash §3) or a sub-agent's
    // delivery (agent map spec §5.3), not a message
    // org-filter: conversationId is the claimed run's conversation under its row lock
    const boundary = await t
      .selectFrom("conversation_events")
      .select(["type", "payload"])
      .where("conversation_id", "=", conversationId)
      .where("seq", "=", run.trigger_seq)
      .executeTakeFirst();
    const [ev] = await this.eventLog.appendIn(conversationId, [
      {
        type: "run_started",
        runId: run.id,
        idemKey: `run_started:${run.id}`,
        payload: {
          agentVersion: run.agent_version,
          model: agent.model,
          triggerAccountId: run.trigger_account_id,
          ...(compact !== null
            ? {
                trigger: "compact" as const,
                ...(compact === "idle" && { compactOrigin: "idle" as const }),
              }
            : {
                ...(boundary?.type === "background_task_finished" && {
                  trigger: "background_task" as const,
                  triggerSeq: Number(run.trigger_seq),
                }),
                ...(boundary?.type === "subagent_delivery" && {
                  trigger: "subagent" as const,
                  triggerSeq: Number(run.trigger_seq),
                }),
                // an automation's message (scheduled tasks spec §6), or an event automation's
                // (collaboration spec §4.6); display only
                ...(boundary?.type === "user_message" &&
                  (boundary.payload as { schedule?: unknown }).schedule !== undefined && {
                    trigger: "schedule" as const,
                  }),
                ...(boundary?.type === "user_message" &&
                  (boundary.payload as { automationEvent?: unknown }).automationEvent !==
                    undefined && {
                    trigger: "automation_event" as const,
                  }),
              }),
        },
      },
    ]);
    return { toSeq: ev?.seq, agent };
  }

  /** {@link fallBackIfUnavailable}'s write: null when the person switched again meanwhile. */
  // org-filter: the conversation of the run this worker holds (kernel-written job id)
  @Transactional({ propagation: "requires_new" })
  private async fallBackIn(
    conversationId: string,
    runId: string,
    sel: Selection,
  ): Promise<ConversationEvent | null> {
    const t = this.db;
    // re-check under the row lock: a person who switched again since the read above wins
    await t
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", conversationId)
      .forUpdate()
      .executeTakeFirst();
    if (!sameSelection(await readSelection(t, conversationId), sel)) return null;
    const [written] = await this.eventLog.appendIn(conversationId, [
      {
        type: "model_switched",
        runId,
        idemKey: `model_fallback:${runId}`,
        payload: { model: null, effort: null, byAccountId: null, reason: "unavailable" },
      },
    ]);
    await t
      .updateTable("conversations")
      .set({ selection: JSON.stringify(NO_SELECTION) })
      .where("id", "=", conversationId)
      .execute();
    return written ?? null;
  }

  /** Transition only an active run, within the execution fence. */
  @Transactional({ propagation: "requires_new" })
  private async markRunning(runId: string) {
    return this.db
      .updateTable("runs")
      .set({ status: "running", started_at: sql<Date>`COALESCE(started_at, now())` })
      .where("id", "=", runId)
      .where("status", "in", ["queued", "running"])
      .returning("started_at")
      .executeTakeFirst();
  }

  /** Delete a terminal run's checkpoint thread; log cleanup failures. */
  private async dropCheckpoints(runId: string): Promise<void> {
    await this.checkpoints
      .deleteThread(runId)
      .catch((err) => this.log.warn("checkpoint delete failed", { runId, err }));
  }

  /**
   * 写终态（见 `finishRun`：运行仍未结束才写，同一事务内推进 `consumed_seq` 并更新 `runs.status`），
   * 提交后发布会话通知，然后调用测试钩子。返回终态事件 seq；运行已是终态 → null。
   */
  private async finish(
    conversationId: string,
    runId: string,
    status: FinishRunArgs["status"],
    consumed: number | null,
    event: FinishRunArgs["event"],
    hook = true,
    floorToTrigger = true,
    /** A chat run's armed idle compaction intent ({@link IdleArm.decide}). */
    idleCompaction?: FinishRunArgs["idleCompaction"],
  ): Promise<number | null> {
    // the terminal transaction also writes the run's open fork report and cancels its waits, and
    // owes the idle compaction job when the run armed one
    const toSeq = await this.finisher.finish({
      conversationId,
      runId,
      status,
      consumed,
      event,
      floorToTrigger,
      ...(idleCompaction !== undefined && { idleCompaction }),
    });
    if (hook) await this.hooks?.beforeRelease?.(runId, conversationId);
    return toSeq;
  }
}
