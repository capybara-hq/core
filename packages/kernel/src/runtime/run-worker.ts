import type { ExtensionContext, Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Job, Worker } from "bullmq";
import type { AgentDefinition } from "../agents/definition.js";
import { EventLog } from "../conversations/event-log.js";
import type { ConversationEvent } from "../conversations/events.js";
import { resolveConversationOrg } from "../conversations/job-org.js";
import { PromptSuggestionQueue } from "../conversations/prompt-suggestions.js";
import type { Selection } from "../conversations/selection.js";
import { TitleQueue } from "../conversations/titles.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { SettingsService } from "../identity/settings.js";
import { waitWithin } from "../infra/close-within.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import { SkillsCatalogService } from "../skills/catalog.js";
import { ToolRegistry } from "../tools/registry.js";
import { RunAbort } from "./abort.js";
import { KyselyCheckpointSaver } from "./checkpointer.js";
import { CompactionService, type CompactOrigin } from "./compaction.service.js";
import { ConversationLock } from "./conversation-lock.js";
import { IdleArm } from "./idle-arm.js";
import { IdleReturn } from "./idle-return.js";
import type { AgentLoop } from "./loop.js";
import type { StreamSink } from "./model-call.js";
import { PluginContextService } from "./plugin-context.service.js";
import { ProjectKnowledgeService } from "./project/knowledge.service.js";
import { ProviderRegistry } from "./providers.js";
import { type OrgQuota, RUN_QUOTA } from "./quota.js";
import { RunContextService } from "./run-context.service.js";
import { RunDrafts, streamSink } from "./run-drafts.js";
import { RunExecution } from "./run-execution.js";
import { type FinishRunArgs, RunFinish } from "./run-finish.js";
import type { RunJobData } from "./run-jobs.js";
import { RunQueue } from "./run-queue.js";
import { AgentLoops, RunSteps } from "./run-steps.js";
import {
  childFinishedOp,
  dropCheckpointsOp,
  ensureAfterRunOp,
  onJobFailedOp,
  stopChildrenOp,
} from "./run-worker/helpers.js";
import type { RunWorkerHost } from "./run-worker/host.js";
import { processJob } from "./run-worker/process.js";
import { appendRunStartedTx, fallBackInTx, markRunningTx } from "./run-worker/start.js";
import {
  type ActiveRun,
  type AppendRunStartedResult,
  type CompletedKind,
  FOLLOW_UP_MIN_WAIT_MS,
  type ProcessResult,
  RUN_HOOKS,
  type RunHooks,
  type RunStartRow,
} from "./run-worker/types.js";
import { Waits } from "./waits.js";

export {
  MAX_STALLED_COUNT,
  type ProcessResult,
  RUN_HOOKS,
  type RunHooks,
} from "./run-worker/types.js";

/**
 * Run worker (consumed only by processes with the `worker` role): claims jobs from
 * `cap-kernel-runs` and `cap-kernel-subagent-runs` (two `@Processor`s in `run-processors.ts`),
 * acquires the conversation lock and org quota slot, invokes `AgentLoop`, writes terminal events
 * and advances `consumed_seq`, then runs a post-completion `ensureRun` to pick up messages that
 * arrived while the run was finishing (Review Focus 2).
 */
@Injectable()
export class RunWorker {
  /** The two run queues' BullMQ workers (spec §7.4), once {@link start}ed on the worker role. */
  private workers: Worker<RunJobData, ProcessResult>[] = [];
  private readonly active = new Map<string, ActiveRun>();
  /** In-flight post-job follow-ups (ensureRun, failure settlement): awaited during shutdown before closing queues. */
  private readonly followUps = new Set<Promise<unknown>>();
  private closing = false;
  /** Aborted when `close()` starts so ensureRun retries skip backoff delays. */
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
    /** Deletes the run's checkpoint thread (`thread_id = runId`) once terminal (used only for resume). */
    @Inject(KyselyCheckpointSaver)
    private readonly checkpoints: Pick<KyselyCheckpointSaver, "deleteThread">,
    /** Moves a suspended run to `waiting` (after releasing lock and quota) and manages child lifecycles. */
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

  /** Live adapter for submodules; reads dependencies/state lazily and routes calls through `this`. */
  private host(): RunWorkerHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get eventLog() {
        return self.eventLog;
      },
      get lock() {
        return self.lock;
      },
      get quota() {
        return self.quota;
      },
      get abort() {
        return self.abort;
      },
      get queue() {
        return self.queue;
      },
      get settings() {
        return self.settings;
      },
      get loop() {
        return self.loop;
      },
      get compaction() {
        return self.compaction;
      },
      get config() {
        return self.config;
      },
      get log() {
        return self.log;
      },
      get bus() {
        return self.bus;
      },
      get checkpoints() {
        return self.checkpoints;
      },
      get waits() {
        return self.waits;
      },
      get events() {
        return self.events;
      },
      get titles() {
        return self.titles;
      },
      get suggestions() {
        return self.suggestions;
      },
      get models() {
        return self.models;
      },
      get skillsCatalog() {
        return self.skillsCatalog;
      },
      get runContext() {
        return self.runContext;
      },
      get pluginContext() {
        return self.pluginContext;
      },
      get projectKnowledge() {
        return self.projectKnowledge;
      },
      get tools() {
        return self.tools;
      },
      get execution() {
        return self.execution;
      },
      get finisher() {
        return self.finisher;
      },
      get drafts() {
        return self.drafts;
      },
      get idleArm() {
        return self.idleArm;
      },
      get idleReturn() {
        return self.idleReturn;
      },
      get hooks() {
        return self.hooks;
      },
      get active() {
        return self.active;
      },
      get closing() {
        return self.closing;
      },
      get closingSignal() {
        return self.closingSignal.signal;
      },
      sinkFor: (conversationId) => self.sinkFor(conversationId),
      stopChildren: (runId) => self.stopChildren(runId),
      childFinished: (runId) => self.childFinished(runId),
      ensureAfterRun: (conversationId, runId) => self.ensureAfterRun(conversationId, runId),
      track: (p) => self.track(p),
      completed: (orgId, conversationId, runId, kind) =>
        self.completed(orgId, conversationId, runId, kind),
      appendRunStarted: (...a) => self.appendRunStarted(...a),
      fallBackIn: (...a) => self.fallBackIn(...a),
      markRunning: (runId) => self.markRunning(runId),
      dropCheckpoints: (runId) => self.dropCheckpoints(runId),
      finish: (...a) => self.finish(...a),
    };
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

  private async stopChildren(runId: string): Promise<void> {
    return stopChildrenOp(this.host(), runId);
  }

  private async childFinished(runId: string): Promise<void> {
    return childFinishedOp(this.host(), runId);
  }

  private async ensureAfterRun(conversationId: string, runId: string): Promise<void> {
    return ensureAfterRunOp(this.host(), conversationId, runId);
  }

  /** Tracks a post-job follow-up promise and removes it once settled. */
  private track(p: Promise<unknown>): void {
    this.followUps.add(p);
    void p.finally(() => this.followUps.delete(p));
  }

  private async onJobFailed(data: RunJobData, err: Error): Promise<void> {
    return onJobFailedOp(this.host(), data, err);
  }

  /**
   * Graceful shutdown: pauses workers, signals active runs to stop at the next step boundary
   * (`interrupted`, requeuing their jobs), and waits within `budgetMs`. Runs still active past the
   * budget are abandoned (stopping lease renewal and force-closing workers) so BullMQ stalled
   * recovery hands them to another worker.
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
    // Finish follow-ups registered during shutdown (ensureRun, etc.) before the caller closes the
    // run queue, bounded by remaining budget with a small minimum floor.
    if (this.followUps.size > 0) {
      await waitWithin(
        Promise.allSettled([...this.followUps]),
        Math.max(FOLLOW_UP_MIN_WAIT_MS, deadline - Date.now()),
      );
    }
  }

  /** One run job (the `@Processor`s of both run queues call it). */
  async process(job: Job<RunJobData>, token: string | undefined): Promise<ProcessResult> {
    return processJob(this.host(), job, token);
  }

  private completed(
    orgId: string,
    conversationId: string,
    runId: string,
    kind: CompletedKind,
  ): void {
    // a completed run enqueues the conversation's title job and, for completed / max_steps, its
    // prompt suggestion job; both are hints after the commit and never throw
    void this.titles.maybeEnqueue(orgId, conversationId);
    void this.suggestions.maybeEnqueue(conversationId, runId, kind);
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
    run: RunStartRow,
    /** The definition so far (a sub-agent's frozen one is final). */
    current: AgentDefinition,
    saved: AgentDefinition | undefined,
    compact: CompactOrigin | null = null,
  ): Promise<AppendRunStartedResult> {
    return appendRunStartedTx(this.host(), conversationId, run, current, saved, compact);
  }

  /** Fallback selection write: returns null when the person switched again meanwhile. */
  @Transactional({ propagation: "requires_new" })
  private async fallBackIn(
    conversationId: string,
    runId: string,
    sel: Selection,
  ): Promise<ConversationEvent | null> {
    return fallBackInTx(this.host(), conversationId, runId, sel);
  }

  /** Transition only an active run, within the execution fence. */
  @Transactional({ propagation: "requires_new" })
  private async markRunning(runId: string) {
    return markRunningTx(this.db, runId);
  }

  /** Delete a terminal run's checkpoint thread; log cleanup failures. */
  private async dropCheckpoints(runId: string): Promise<void> {
    return dropCheckpointsOp(this.host(), runId);
  }

  /**
   * Writes terminal state (via `RunFinish.finish`: only when non-terminal, advancing `consumed_seq`
   * and updating `runs.status` in one transaction), notifies listeners after commit, and invokes
   * the `beforeRelease` test hook. Returns the terminal event seq, or null if already terminal.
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
