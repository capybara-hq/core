import type { Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, type OnApplicationShutdown } from "@nestjs/common";
import { DelayedError, type Job } from "bullmq";
import { BackgroundTaskStopper } from "../background/stop.js";
import { EventLog } from "../conversations/event-log.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { ApprovalsService } from "../tools/approvals.service.js";
import { ToolPipeline } from "../tools/pipeline.js";
import { QuestionsService } from "../tools/questions.service.js";
import { RunAbort, type RunAbortBy, type RunAbortDetail } from "./abort.js";
import { KyselyCheckpointSaver } from "./checkpointer.js";
import type { WaitingFor } from "./loop.js";
import { MAINTENANCE_QUEUE_NAME } from "./maintenance-queue.js";
import { notifyFinished, RunFinish } from "./run-finish.js";
import { RunResume, resumeJobId } from "./run-jobs.js";
import { RunQueue } from "./run-queue.js";
import { SubagentDeliveries } from "./subagents/deliveries.js";
import { abortWaitingRunIn } from "./waits/abort.js";
import {
  handleChildFinished,
  stopActiveRun,
  stopConversationTree,
  stopDescendantsOfStoppedRun,
  stopForkChildren,
} from "./waits/subagents.js";
import { isWaitSettled, surfaceWaitInRoot, suspendRunIn } from "./waits/suspend.js";
import { WAIT_TIMEOUT_JOB, type WaitTimeoutData, waitTimeoutJobId } from "./waits/types.js";

/** Kernel maintenance queue hosting wait timeout jobs (see maintenance.ts). */
/** Wait timeout job name, id helper, and payload type. */
/** A resumed run's job id (`run-<conversationId>-resume-<waitId>`; `RunResume` owes it). */
export {
  MAINTENANCE_QUEUE_NAME,
  resumeJobId,
  WAIT_TIMEOUT_JOB,
  type WaitTimeoutData,
  waitTimeoutJobId,
};

/**
 * Runs waiting for a person (spec 4.4 / Task 9): suspend, resume, timeout and stop. All state is in
 * PG (`runs.status = 'waiting'`, the `approvals` / `questions` rows); delays and retries are BullMQ
 * jobs (the maintenance queue's `wait-timeout`) owed through the outbox; no in-process state.
 *
 * One resume only: a resume locks the run row and moves it `waiting → queued` only when it waits on
 * nothing else, owing the run job `run-<conversationId>-resume-<waitId>` in the same transaction
 * (transactional outbox spec §6). A decision does it in its own transaction
 * (`RunResume.resumeIn`); the timeout job, the suspend's re-check and a fork child's finish
 * through {@link resume}. Whichever comes first, the run resumes once.
 */
@Injectable()
export class Waits implements OnApplicationShutdown {
  /** Drops the `run.orphaned` subscription (the events may outlive this instance). */
  private readonly unsubscribe: () => void;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(EventLog) private readonly eventLog: EventLog,
    @Inject(ApprovalsService)
    private readonly approvals: Pick<ApprovalsService, "expire" | "cancelPendingIn">,
    @Inject(QuestionsService)
    private readonly questions: Pick<QuestionsService, "expire" | "cancelPendingIn">,
    /** Stops a queued or running sub-agent no worker holds directly ({@link stopRun}). */
    @Inject(RunQueue) private readonly runQueue: Pick<RunQueue, "abortIfOrphaned">,
    /**
     * Writes, in the caller's transaction, the results of a stopped run's open `Agent` calls;
     * `fire` runs their observe hooks after the commit.
     */
    @Inject(ToolPipeline) private readonly pipeline: Pick<ToolPipeline, "stopOpenAgentCalls">,
    @Inject(RunFinish) private readonly finisher: Pick<RunFinish, "finishIn">,
    /** Deletes the checkpoint thread of a run aborted while waiting. */
    @Inject(KyselyCheckpointSaver)
    private readonly checkpoints: Pick<KyselyCheckpointSaver, "deleteThread">,
    /**
     * The run's stop marker (`RunAbort.requested`): between suspending and becoming `waiting` the
     * run has no subscriber, so a stop arriving then only sits in the marker; checked once after
     * `waiting` is set. Children are stopped through `request`.
     */
    @Inject(RunAbort) private readonly abort: Pick<RunAbort, "requested" | "request">,
    /** Owes the wait timeout jobs (`MaintenanceProcessor` consumes them) with the suspend. */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    /** The resume of a waiting run, in the caller's transaction ({@link resume}). */
    @Inject(RunResume) private readonly resumes: Pick<RunResume, "resumeIn">,
    @Inject(KernelEvents) events: KernelEvents,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "error" | "warn">,
    /** Stops a finished sub-agent run's background tasks ({@link childFinished}). */
    @Inject(BackgroundTaskStopper)
    private readonly background: Pick<BackgroundTaskStopper, "stopSubagentTasks">,
    /** Delivers a background child's finish to its parent ({@link childFinished}). */
    @Inject(SubagentDeliveries)
    private readonly deliveries: Pick<SubagentDeliveries, "childFinished">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {
    // an orphaned parent run (failed by the `run-orphan-check`) stops its fork child at once
    // (background children keep running, agent map spec §5.4); the `stop-tree` job its terminal
    // transaction owed is the backstop
    this.unsubscribe = events.on("run.orphaned", ({ runId }) =>
      this.stopChildren(runId, null)
        .then(() => {})
        .catch((err) =>
          this.log.error("cannot stop the sub-agents of an orphaned run", { runId, err }),
        ),
    );
  }

  /** Unsubscribes after the stop phases: events emitted while they drain are still handled. */
  onApplicationShutdown(): void {
    this.unsubscribe();
  }

  /** The context's handle (the transaction of a `@Transactional` method, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * After the loop returned `suspended` (the worker released the conversation lock and the quota):
   * in one transaction the conditional `running → waiting` (recording `waiting_since`) and the
   * wait's timeout job (`runAt` = `expiresAt`); then a re-check whether the wait is already
   * settled: a decision that came while the run was still `running` did not resume it, so the
   * re-check does.
   */
  async suspend(
    runId: string,
    conversationId: string,
    waitingFor: WaitingFor,
    abort?: RunAbortBy,
  ): Promise<void> {
    if (!(await this.suspendIn(runId, waitingFor))) {
      this.log.warn("run is no longer running; not suspending", { runId });
      return;
    }
    const stop = abort ?? (await this.abort.requested(runId)) ?? null;
    if (stop && (await this.abortWaiting(conversationId, runId, stop.byAccountId, stop.detail))) {
      return;
    }
    await surfaceWaitInRoot(this.db, this.eventLog, this.log, runId, conversationId, waitingFor);
    // A decision that locked the run while it was still `running` wrote nothing to it
    // (`RunResume.resumeIn`: "still-running"); its row lock held this suspend's update until it
    // committed, so this read, a new statement after that commit, sees the decided wait.
    if (await isWaitSettled(this.db, waitingFor, runId)) await this.resume(runId, waitingFor.id);
  }

  /**
   * {@link suspend}'s transaction: the conditional `running → waiting` and the wait's timeout job
   * owed with it. False when the run was no longer running (nothing written).
   */
  // a run loop hot-path write: shared admission under the run fence (`RunExecution`); it updates
  // only the run row and owes its timeout
  @Transactional({ propagation: "requires_new", admission: "shared" })
  private async suspendIn(runId: string, waitingFor: WaitingFor): Promise<boolean> {
    return suspendRunIn(this.db, this.outbox, runId, waitingFor);
  }

  /**
   * Resumes the run in its own transaction (`RunResume.resumeIn`: locks the run row and, when it
   * is `waiting` on nothing else, sets it `queued` and owes its resume job); true when this call
   * queued it.
   */
  @Transactional()
  async resume(runId: string, waitId: string): Promise<boolean> {
    return (await this.resumes.resumeIn(runId, waitId)) === "queued";
  }

  /**
   * Timeout (`wait-timeout` job): if still pending and due, marks expired and writes the
   * decision/answer event; then (whether this call expired it or not) attempts to resume as a
   * backstop in case resume after a human decision failed. If not yet due, returns `notDueUntil`
   * so the job can be re-delayed.
   */
  async expire(
    kind: WaitingFor["kind"],
    id: string,
    at?: { runId: string; step: number },
  ): Promise<{ notDueUntil?: number; acted?: boolean }> {
    if (kind === "subagents") {
      // A safety net (spec §7.2, §12) of a fork invocation's wait: its child, still active, is
      // stopped and reports to the parent, which then resumes. The resume tried here
      // covers a step whose children were all done already.
      if (!at) {
        this.log.warn("sub-agent wait timeout without its run; ignored", { id });
        return {};
      }
      const { runId, step } = at;
      const stopped = await this.stopChildren(runId, null, { step, detail: "wait_timeout" });
      if (stopped > 0) {
        this.log.warn("sub-agent wait timed out; stopping its sub-agents", {
          runId,
          id,
          stopped,
        });
      }
      const resumed = await this.resume(runId, id);
      return { acted: stopped > 0 || resumed };
    }
    const r =
      kind === "approval" ? await this.approvals.expire(id) : await this.questions.expire(id);
    if (r.outcome === "not_due" && r.record) {
      return { notDueUntil: new Date(r.record.expiresAt).getTime() };
    }
    if (r.record) await this.resume(r.record.runId, id);
    return {};
  }

  /**
   * Aborts a waiting run (`POST .../abort`): in one transaction locks the conversation and run
   * rows; if still `waiting`, cancels its pending approvals/questions, writes cancellation
   * `tool_result` events (and not-executed notes for later calls in the same step), and writes
   * terminal `run_aborted`; after commit deletes checkpoints. Returns false if no longer `waiting`.
   */
  async abortWaiting(
    conversationId: string,
    runId: string,
    byAccountId: string | null,
    detail?: RunAbortDetail,
  ): Promise<boolean> {
    const st: { stopped?: { fire: () => void } } = {};
    const toSeq = await this.abortWaitingIn(conversationId, runId, byAccountId, detail, st);
    const stopped = st.stopped;
    if (toSeq === null) return false;
    await notifyFinished(this.eventLog, conversationId, toSeq, "aborted");
    await this.checkpoints
      .deleteThread(runId)
      .catch((err) => this.log.warn("checkpoint delete failed", { runId, err }));
    stopped?.fire();
    // a stopped sub-agent reports to its parent now, not when the owed `deliver-to-parent` job
    // runs (a no-op for other runs)
    await this.childFinished(runId).catch((err) =>
      this.log.error("cannot report stopped sub-agent run", { runId, err }),
    );
    // a stopped run stops its fork child (spec §12), on its behalf (no account: it reports
    // "stopped with this run"); background children keep running; the `stop-tree` job the
    // terminal transaction owed is the backstop
    await this.stopChildren(runId, null).catch((err) =>
      this.log.error("cannot stop the sub-agents of a run", { runId, err }),
    );
    return true;
  }

  /** {@link abortWaiting}'s transaction; the open `Agent` calls it wrote go back through `st`. */
  @Transactional({ propagation: "requires_new" })
  private async abortWaitingIn(
    conversationId: string,
    runId: string,
    byAccountId: string | null,
    detail: RunAbortDetail | undefined,
    st: { stopped?: { fire: () => void } },
  ): Promise<number | null> {
    return abortWaitingRunIn(
      this.db,
      {
        eventLog: this.eventLog,
        approvals: this.approvals,
        questions: this.questions,
        pipeline: this.pipeline,
        finisher: this.finisher,
      },
      conversationId,
      runId,
      byAccountId,
      detail,
      st,
    );
  }

  /**
   * A `wait-timeout` job (dispatched by `MaintenanceProcessor`): expires the wait,
   * or delays the job again until the wait's expiry when it ran early.
   */
  async processTimeout(job: Job<WaitTimeoutData>, token: string | undefined): Promise<void> {
    const { kind, id, runId, step } = job.data;
    const at = runId !== undefined && step !== undefined ? { runId, step } : undefined;
    const r = await this.expire(kind, id, at);
    if (r.notDueUntil !== undefined) {
      await job.moveToDelayed(r.notDueUntil, token);
      throw new DelayedError();
    }
  }

  /**
   * After a child run's terminal state committed (sub-agents spec §7.3, agent map spec §4.5,
   * §5.2): delivers a background child's finish to its parent, or appends `subagent_finished` and
   * resumes the parent for a fork child, and cleans up background tasks accordingly.
   */
  async childFinished(childRunId: string): Promise<boolean> {
    return handleChildFinished(
      this.db,
      {
        eventLog: this.eventLog,
        log: this.log,
        background: this.background,
        deliveries: this.deliveries,
        resume: (runId, waitId) => this.resume(runId, waitId),
      },
      childRunId,
    );
  }

  /**
   * Stops the active fork invocation child of a parent run (sub-agents spec §12, phase D;
   * `for_skill`), or only one dispatched in `opts.step`. Returns the number of children asked to
   * stop.
   */
  async stopChildren(
    parentRunId: string,
    byAccountId: string | null,
    opts: { step?: number; detail?: RunAbortDetail } = {},
  ): Promise<number> {
    return stopForkChildren(
      this.db,
      (conv, runId, status, by, detail) => this.stopRun(conv, runId, status, by, detail),
      parentRunId,
      byAccountId,
      opts,
    );
  }

  /**
   * Stops a sub-agent with its descendants (agent map spec §6): every active run of
   * `conversationId` (unless `includeSelf` is false) and of each sub-agent conversation below it,
   * shallowest first, then sweeps background tasks unless `windowsUpTo` is set.
   */
  async stopTree(
    conversationId: string,
    byAccountId: string | null,
    opts: { includeSelf?: boolean; windowsUpTo?: string } = {},
  ): Promise<number> {
    return stopConversationTree(
      this.db,
      {
        log: this.log,
        background: this.background,
        stopRun: (conv, runId, status, by, detail) => this.stopRun(conv, runId, status, by, detail),
      },
      conversationId,
      byAccountId,
      opts,
    );
  }

  /**
   * After a run's terminal commit (its worker): a run a person stopped stops the active runs
   * below its conversation as well, scoped to `windowsUpTo` for root chat runs.
   */
  async stopDescendantsOfStopped(runId: string): Promise<number> {
    return stopDescendantsOfStoppedRun(
      this.db,
      (conversationId, byAccountId, opts) => this.stopTree(conversationId, byAccountId, opts),
      runId,
    );
  }

  private async stopRun(
    conv: string,
    runId: string,
    status: string,
    byAccountId: string | null,
    detail?: RunAbortDetail,
  ): Promise<boolean> {
    return stopActiveRun(
      this.db,
      {
        abortWaiting: (conversationId, id, by, d) => this.abortWaiting(conversationId, id, by, d),
        runQueue: this.runQueue,
        childFinished: (id) => this.childFinished(id),
        abort: this.abort,
      },
      conv,
      runId,
      status,
      byAccountId,
      detail,
    );
  }
}
