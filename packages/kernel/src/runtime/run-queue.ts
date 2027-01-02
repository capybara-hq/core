import type { Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { directChatSql } from "../agents/direct.js";
import { EventLog } from "../conversations/event-log.js";
import type { IdleMode, KernelSchemaDb } from "../db/kernel-schema.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { RunAbort, type RunAbortDetail } from "./abort.js";
import { KyselyCheckpointSaver } from "./checkpointer.js";
import { ConversationLock } from "./conversation-lock.js";
import { notifyFinished, RunFinish } from "./run-finish.js";
import { RunJobs } from "./run-jobs.js";
import { isLive } from "./run-liveness.js";
import { abortOrphanRunIn, abortQueuedRunIn } from "./run-queue/abort.js";
import {
  preemptIdleRunIn,
  startIdleCompactionTxIn,
  startManualCompactionIn,
} from "./run-queue/compaction.js";
import { ensureRunTxIn } from "./run-queue/ensure.js";
import { heldTree } from "./run-queue/queries.js";
import type { EnsureState } from "./run-queue/types.js";

export {
  ACTIVE_RUN_STATUSES,
  ENSURE_RUN_BACKSTOP_MS,
  ENSURE_RUN_JOB,
  type EnsureRunJobData,
  ensureRunJobId,
  RUN_QUEUE_NAME,
  type RunJobData,
  runJobId,
  runQueueNameFor,
  SUBAGENT_RUN_QUEUE_NAME,
} from "./run-jobs.js";

/**
 * Test seam (`KernelOverride`): returns true to make {@link RunQueue.ensureRun} throw before it
 * does anything (Redis unreachable, or a direct call after a commit that never happened). The
 * kernel never provides it.
 */
export const ENSURE_RUN_FAILS = Symbol("ENSURE_RUN_FAILS");

/**
 * Run queue producer: `ensureRun` inserts a `runs` row and enqueues its job when a conversation
 * has unconsumed user input and no active run. PG is the source of truth for whether a run is
 * active (checked under the conversation row lock for queued/running/waiting runs), alongside the
 * conversation lock holder. Concurrent calls across replicas serialize per conversation so at most
 * one run is active at a time.
 */
@Injectable()
export class RunQueue {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(EventLog) private readonly eventLog: EventLog,
    @Inject(ConversationLock) private readonly lock: Pick<ConversationLock, "holder">,
    @Inject(RunJobs) private readonly jobs: RunJobs,
    @Inject(RunFinish) private readonly finisher: Pick<RunFinish, "finishIn">,
    /** An orphan aborted directly loses its checkpoint thread (thread_id = runId). */
    @Inject(KyselyCheckpointSaver)
    private readonly checkpoints: Pick<KyselyCheckpointSaver, "deleteThread">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "error" | "warn">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    /** Preemption of an idle compact run: the cross-replica stop its worker watches. */
    @Inject(RunAbort) private readonly abort: Pick<RunAbort, "requestIfAbsent">,
    @Optional()
    @Inject(ENSURE_RUN_FAILS)
    private readonly ensureFails: () => boolean = () => false,
  ) {}

  // A queue behind a waiting run may see no dispatch attempt throughout a rollback.
  // Record the hold before accepting jobs. Concurrent worker starts are idempotent.
  async holdDirectQueues(): Promise<void> {
    if (this.config.get().directChat) return;
    // Advance over committed prefixes. A pass that reaches the end must
    // check again from the beginning for late inserts with smaller IDs.
    let after: string | undefined;
    do {
      after = await this.holdDirectBatch(after);
    } while (after !== undefined);
  }

  // Lock in the same order on every replica. Wait for contended rows: skipping
  // one could admit jobs before another worker commits its hold.
  @Transactional({ propagation: "requires_new" })
  private async holdDirectBatch(after?: string): Promise<string | undefined> {
    return asPlatform("hold queued direct messages on worker startup", async () => {
      // org-filter: deployment-wide hold on direct queues before starting consumers
      const scan = this.db
        .selectFrom("conversations")
        .select("id")
        .where("id", "in", this.db.selectFrom("conversation_queue").select("conversation_id"))
        .where("queue_paused", "=", false)
        .where("kind", "=", "chat")
        .where(directChatSql)
        .orderBy("id")
        .limit(100)
        .forUpdate();
      // Wrap only on an empty page, so a transaction never takes locks
      // in reverse order. Every nonempty batch pauses its rows before returning.
      let batch = await (after === undefined ? scan : scan.where("id", ">", after)).execute();
      if (!batch.length && after !== undefined) batch = await scan.execute();
      const last = batch.at(-1);
      if (!last) return undefined;
      // org-filter: deployment-wide update of the locked direct queues above
      await this.db
        .updateTable("conversations")
        .set({ queue_paused: true, queue_pause_reason: "direct_disabled" })
        .where(
          "id",
          "in",
          batch.map((row) => row.id),
        )
        .execute();
      return last.id;
    });
  }

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * When a conversation has unconsumed user messages (newest `user_message` seq > `consumed_seq`),
   * no conversation lock holder, and no queued / running / waiting run: inserts a `queued` row in
   * `runs` and returns `runId`; otherwise returns null. The run's job is owed in the same
   * transaction (transactional outbox spec §6): the outbox delivers it after the commit, so a
   * queued run never lacks its job.
   *
   * The boundary (`trigger_seq`) is that newest message; with none unconsumed, the queue's head
   * once it is sent; with no head either, a wake-eligible finished background task or sub-agent
   * delivery (background Bash spec §3, agent map spec §5.3): the run is then attributed to the
   * event's trigger account and joins the tree's budget window, and an event inside the wake
   * window owes the delayed `bg-wake` job instead. A sub-agent's conversation is only woken this
   * way.
   *
   * An active run (queued, running or waiting) is left alone: a run nobody runs any more is the
   * `run-orphan-check`'s to repair (transactional outbox spec §6), never this call's, and reads
   * never call it. A conversation whose agent is soft-deleted starts no run.
   *
   * Pending input (an unconsumed message, a queue head that goes out, a wake) preempts an active
   * idle compact run (idle compaction spec §5.2): one nobody claimed yet is ended in this call's
   * transaction and the input's run is created in its place; one a worker runs (the conversation
   * lock is held, so this call returns before its transaction) hears a `superseded` stop through
   * {@link RunAbort} after the commit, and its finish starts the input's run.
   */
  async ensureRun(
    conversationId: string,
    /** From the `bg-wake` job: it fired `wakeRetry - 1` times before its window ended. */
    opts: { wakeRetry?: number } = {},
  ): Promise<string | null> {
    if (this.ensureFails()) throw new Error("ensureRun failure (test seam)");
    if ((await this.lock.holder(conversationId)) !== null) {
      // a worker holds the conversation: an idle compact run it runs is preempted from here (S2)
      const idle = await this.preemptIdleIn(conversationId);
      if (idle !== null) await this.supersede(idle);
      return null;
    }
    const st: EnsureState = {
      dispatchedSeq: null,
      dispatchedSwitch: false,
      dispatchedUnarchived: false,
      pausedNow: false,
      wakeRetry: opts.wakeRetry ?? 0,
      preempt: null,
      superseded: null,
    };
    const created = await this.ensureRunIn(conversationId, st);
    await this.publishEnsureEffects(conversationId, st);
    return created;
  }

  /** Publishes post-commit notifications and preemption signals decided by `ensureRunIn`. */
  private async publishEnsureEffects(conversationId: string, st: EnsureState): Promise<void> {
    if (st.superseded !== null) {
      await notifyFinished(this.eventLog, conversationId, st.superseded.toSeq, "aborted");
      await this.dropCheckpoints(st.superseded.runId);
    }
    if (st.preempt !== null) await this.supersede(st.preempt);
    // a pause is published too (batch 5 review I1): the page shows the reason without a reload
    if (st.pausedNow) await this.eventLog.publishChanged(conversationId, "queue");
    if (st.dispatchedSeq !== null) {
      await this.eventLog.notify(conversationId, st.dispatchedSeq);
      await this.eventLog.publishChanged(conversationId, "queue");
      if (st.dispatchedSwitch) await this.eventLog.publishChanged(conversationId, "selection");
      if (st.dispatchedUnarchived) await this.eventLog.publishChanged(conversationId, "archived");
    }
  }

  /**
   * Starts a manual compaction run (context compaction spec §4.7): a `queued` run marked
   * `compact` whose worker path calls the shared compaction execution and finishes without a model
   * step. Returns its id.
   */
  async startCompaction(conversationId: string, accountId: string): Promise<string> {
    return this.startCompactionIn(conversationId, accountId);
  }

  /** {@link startCompaction}'s transaction: the active-run check, the run row and its owed job. */
  @Transactional({ propagation: "requires_new" })
  private async startCompactionIn(conversationId: string, accountId: string): Promise<string> {
    return startManualCompactionIn(
      this.db,
      { jobs: this.jobs, log: this.log },
      conversationId,
      accountId,
    );
  }

  /**
   * Starts an idle compact run (idle compaction spec §5.1), or returns null and never throws: the
   * idle job calls it at fire time, and a refusal or a failure only means no idle compaction now
   * (the next run's finish arms again).
   */
  async startIdleCompaction(
    conversationId: string,
    armedSeq: number,
    mode: IdleMode,
  ): Promise<string | null> {
    try {
      return await this.startIdleCompactionIn(conversationId, armedSeq, mode);
    } catch (err) {
      this.log.warn("idle compaction run not started", { conversationId, err });
      return null;
    }
  }

  /** {@link startIdleCompaction}'s transaction: the re-checks, the run row and its owed job. */
  @Transactional({ propagation: "requires_new" })
  private async startIdleCompactionIn(
    conversationId: string,
    armedSeq: number,
    mode: IdleMode,
  ): Promise<string | null> {
    return startIdleCompactionTxIn(
      this.db,
      { jobs: this.jobs, log: this.log, config: this.config },
      conversationId,
      armedSeq,
      mode,
    );
  }

  /** {@link ensureRun}'s transaction: what it decided goes back through `st`. */
  @Transactional({ propagation: "requires_new" })
  private async ensureRunIn(conversationId: string, st: EnsureState): Promise<string | null> {
    return ensureRunTxIn(
      this.db,
      {
        eventLog: this.eventLog,
        jobs: this.jobs,
        finisher: this.finisher,
        log: this.log,
        config: this.config,
      },
      conversationId,
      st,
    );
  }

  /** {@link ensureRun}'s check while a worker holds the conversation (idle compaction spec §5.2). */
  @Transactional({ propagation: "requires_new" })
  private async preemptIdleIn(conversationId: string): Promise<string | null> {
    return preemptIdleRunIn(this.db, this.config, conversationId);
  }

  /**
   * Sends the `superseded` stop of an idle compact run, after the commit that decided it. A stop
   * already requested (a person's, racing the input) is left as it is: it is never relabelled
   * (SET NX on the marker, {@link RunAbort.requestIfAbsent}).
   */
  private async supersede(runId: string): Promise<void> {
    await this.abort.requestIfAbsent(runId, null, { reason: "superseded" });
  }

  /**
   * Re-derives the wakes a paused root held for its tree (agent map spec §5.3: a paused root queue
   * holds the wakes of the whole tree): after the root's queue is unpaused, {@link ensureRun} on
   * every sub-agent conversation below it that has an unconsumed wake event or message and no
   * active run (the root itself is the caller's own `ensureRun`). Errors are logged; the
   * ensure-run backstop the releasing transaction owed ({@link oweHeldTreeIn}) wakes it later.
   */
  async wakeHeldTree(rootId: string): Promise<void> {
    for (const c of await heldTree(this.db, rootId)) {
      try {
        await this.ensureRun(c.id);
      } catch (err) {
        this.log.warn("cannot wake a held sub-agent", { conversationId: c.id, err });
      }
    }
  }

  /**
   * Owes, in the caller's transaction (the one that unpauses the root's queue or sends its item
   * now), the ensure-run backstop of every sub-agent {@link wakeHeldTree} would wake after the
   * commit, under the sub-agent's newest seq (transactional outbox spec §6): a process that dies
   * before that call leaves no held wake behind. A root whose queue is still paused (or that is
   * deleted) releases nothing and owes nothing.
   */
  // org-filter: every caller (QueueService resume / remove / sendNow) checked
  // writable(orgId, rootId, ...) first
  @Transactional({ propagation: "mandatory" })
  async oweHeldTreeIn(rootId: string): Promise<void> {
    const root = await this.db
      .selectFrom("conversations")
      .select(["queue_paused", "deleted_at"])
      .where("id", "=", rootId)
      .executeTakeFirst();
    if (!root || root.queue_paused || !isLive(root.deleted_at)) return;
    for (const c of await heldTree(this.db, rootId)) {
      await this.jobs.oweEnsureRun(c.id, c.seq, c.org_id);
    }
  }

  /**
   * Owes the ensure-run backstop of `conversationId` in the caller's transaction
   * ({@link oweEnsureRun}): `seq` is the event the transaction wrote, `orgId` the conversation's.
   */
  oweEnsureRun(conversationId: string, seq: number | string, orgId: string): Promise<boolean> {
    return this.jobs.oweEnsureRun(conversationId, seq, orgId);
  }

  /**
   * Stops an orphaned run directly (`POST .../abort`, a tree stop): a `running` run whose
   * conversation lock is free and whose BullMQ job is gone hears no stop broadcast, so its
   * `run_aborted` is written here (status aborted, `consumed_seq` at least to its trigger): true.
   * Not an orphan or already finished: false, and the caller broadcasts the stop.
   */
  async abortIfOrphaned(
    conversationId: string,
    runId: string,
    byAccountId: string | null,
    detail?: RunAbortDetail,
  ): Promise<boolean> {
    if ((await this.lock.holder(conversationId)) !== null) return false;
    const toSeq = await this.abortOrphanIn(conversationId, runId, byAccountId, detail);
    if (toSeq === null) return false;
    await notifyFinished(this.eventLog, conversationId, toSeq, "aborted");
    await this.dropCheckpoints(runId);
    return true;
  }

  @Transactional({ propagation: "requires_new" })
  private async abortOrphanIn(
    conversationId: string,
    runId: string,
    byAccountId: string | null,
    detail: RunAbortDetail | undefined,
  ): Promise<number | null> {
    return abortOrphanRunIn(
      this.db,
      { jobs: this.jobs, finisher: this.finisher, log: this.log },
      conversationId,
      runId,
      byAccountId,
      detail,
    );
  }

  /**
   * Ends a `queued` run in PG before any worker started it (an offboarded member's run, ruling
   * R27): with the conversation lock free, under the conversation row lock, a run still `queued` is
   * finished `aborted` with `run_aborted` (`consumed_seq` at least to its trigger), so a job that
   * runs later finds it finished and starts nothing.
   */
  async abortQueued(
    conversationId: string,
    runId: string,
    byAccountId: string | null,
  ): Promise<boolean> {
    if ((await this.lock.holder(conversationId)) !== null) return false;
    const toSeq = await this.abortQueuedIn(conversationId, runId, byAccountId);
    if (toSeq === null) return false;
    await notifyFinished(this.eventLog, conversationId, toSeq, "aborted");
    await this.dropCheckpoints(runId);
    return true;
  }

  @Transactional({ propagation: "requires_new" })
  private async abortQueuedIn(
    conversationId: string,
    runId: string,
    byAccountId: string | null,
  ): Promise<number | null> {
    return abortQueuedRunIn(this.db, this.finisher, conversationId, runId, byAccountId);
  }

  /** Deletes the checkpoint thread of a finished run (logs on failure). */
  private async dropCheckpoints(runId: string): Promise<void> {
    await this.checkpoints
      .deleteThread(runId)
      .catch((err) => this.log.warn("checkpoint delete failed", { runId, err }));
  }
}
