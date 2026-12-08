import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import { EventLog } from "../conversations/event-log.js";
import type { ConversationKind, KernelSchemaDb } from "../db/kernel-schema.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { KyselyCheckpointSaver } from "./checkpointer.js";
import { ConversationLock } from "./conversation-lock.js";
import { QueueLostJobs } from "./queue-lost-jobs.js";
import { RunDeletion } from "./run-deletion.js";
import { notifyFinished, RunFinish } from "./run-finish.js";
import { RunJobs, runJobId, runQueueNameFor } from "./run-jobs.js";
import { isLive } from "./run-liveness.js";
import { RunQueue } from "./run-queue.js";
import { Waits } from "./waits.js";

/** The check's `@LockedInterval` job name (its run lock key: `cron:run-orphan-check`). */
export const RUN_ORPHAN_CHECK_JOB = "run-orphan-check";

/** The check's period: a fixed constant, not a config field. */
export const RUN_ORPHAN_CHECK_PERIOD_MS = 60_000;

/**
 * How long a run must have been in its state (queued, or running since its last start) before it
 * can count as an orphan: a transition in flight is never repaired.
 */
export const RUN_ORPHAN_MIN_AGE_MS = 60_000;

/** The candidates one page of a pass reads (a keyset page over the state's start time and id). */
export const RUN_ORPHAN_CHECK_BATCH = 500;

/**
 * The most pages one pass reads: a bound on its work. Healthy long runs and queued runs waiting
 * for a quota slot are passed over page by page, so a real orphan behind them is still reached;
 * the shared cursor resumes after the last inspected row on the next pass.
 */
export const RUN_ORPHAN_CHECK_MAX_PAGES = 10;

/** A pass's bounds: the candidates one page reads and the most pages one pass reads. */
export interface RunOrphanCheckBounds {
  batch: number;
  maxPages: number;
}

/**
 * Optional provider: smaller pass bounds than {@link RUN_ORPHAN_CHECK_BATCH} and
 * {@link RUN_ORPHAN_CHECK_MAX_PAGES} (tests reach a run beyond one pass without thousands of rows).
 */
export const RUN_ORPHAN_CHECK_BOUNDS = Symbol("RUN_ORPHAN_CHECK_BOUNDS");

/** The error the canary logs (transactional outbox spec §8.3). */
export const QUEUE_LOST_JOBS_MESSAGE = "queued run without a job: the queue lost jobs";

/** What one pass of {@link RunOrphanCheck.check} repaired. */
export interface RunOrphanCheckResult {
  /** `running` runs nobody runs, failed `run.orphaned`. */
  runningRepaired: number;
  /** `queued` runs whose job was lost, owed again (each one is the canary). */
  queuedReadded: number;
}

/** An active run that may be an orphan, with where its job lives. */
export interface OrphanCandidate {
  runId: string;
  conversationId: string;
  orgId: string;
  kind: ConversationKind;
  status: "queued" | "running";
  deleted: boolean;
  /** The run's job id (a resume's `runs.job_id`, else its trigger's) and queue. */
  jobId: string;
  queue: string;
  /** When the run entered its state, as PG prints it (compared again in the repair). */
  since: string;
}

/** The SQL of the time a run entered its current state (queued, or its last start). */
const SINCE = sql<Date>`GREATEST(COALESCE(r.queued_at, r.created_at), COALESCE(r.started_at, r.created_at))`;

/**
 * One page of the active runs of chat and sub-agent conversations in `statuses` that entered their
 * state more than `minAgeMs` ago, by (state start, id), after `after` (an eval's hidden
 * conversation drives its runs itself). Deleted rows are included for cancellation recovery;
 * their intentionally removed jobs are never interpreted as queue loss or re-added.
 */
export async function orphanCandidates(
  db: KernelSchemaDb,
  statuses: readonly ("queued" | "running")[],
  minAgeMs: number,
  limit: number,
  after?: Pick<OrphanCandidate, "since" | "runId">,
): Promise<OrphanCandidate[]> {
  let q = db
    .selectFrom("runs as r")
    .innerJoin("conversations as c", "c.id", "r.conversation_id")
    .innerJoin("orgs as o", "o.id", "c.org_id")
    .select([
      "r.id",
      "r.conversation_id",
      "r.status",
      "r.job_id",
      "r.trigger_seq",
      "c.kind",
      "c.org_id",
      "c.deleted_at as conversation_deleted",
      "o.deleted_at as org_deleted",
      sql<string>`${SINCE}::text`.as("since"),
    ])
    .where("r.status", "in", statuses)
    .where("c.kind", "in", ["chat", "subagent"])
    .where(SINCE, "<", sql<Date>`now() - ${minAgeMs}::integer * interval '1 millisecond'`);
  if (after !== undefined) {
    q = q.where(sql<boolean>`(${SINCE}, r.id) > (${after.since}::timestamptz, ${after.runId})`);
  }
  const rows = await q.orderBy(SINCE).orderBy("r.id").limit(limit).execute();
  return rows.map((r) => ({
    runId: r.id,
    conversationId: r.conversation_id,
    orgId: r.org_id,
    kind: r.kind,
    status: r.status as "queued" | "running",
    deleted: !isLive(r.conversation_deleted, r.org_deleted),
    jobId: r.job_id ?? runJobId(r.conversation_id, Number(r.trigger_seq)),
    queue: runQueueNameFor(r.kind),
    since: r.since,
  }));
}

/** Whether delivery is still owed by a pending outbox row; dead copies are not active work.
 */
// org-filter: outbox rows looked up by queue and deterministic kernel job id (unique across the
// deployment) in the deployment-wide orphan check; outbox.org_id is nullable
export async function jobInOutbox(
  db: KernelSchemaDb,
  queue: string,
  jobId: string,
): Promise<boolean> {
  return asPlatform("orphan check: outbox rows by kernel job id", async () => {
    const row = await db
      .selectFrom("outbox")
      .select("id")
      .where("queue", "=", queue)
      .where("job_id", "=", jobId)
      .where("dead_at", "is", null)
      .executeTakeFirst();
    return row !== undefined;
  });
}

/** Every page of {@link orphanCandidates}, at most `bounds.maxPages`. */
async function* candidatePages(
  db: KernelSchemaDb,
  statuses: readonly ("queued" | "running")[],
  minAgeMs: number,
  bounds: RunOrphanCheckBounds,
  after?: Pick<OrphanCandidate, "since" | "runId">,
): AsyncGenerator<OrphanCandidate[]> {
  for (let page = 0; page < bounds.maxPages; page++) {
    const rows = await orphanCandidates(db, statuses, minAgeMs, bounds.batch, after);
    if (rows.length > 0) yield rows;
    if (rows.length < bounds.batch) return;
    after = rows[rows.length - 1];
  }
}

/**
 * The `queued` runs (in their state for over `minAgeMs`) whose job is neither in the outbox (owed,
 * or dead) nor in BullMQ (`jobExists`), and that are still queued after both looks: the run queue
 * lost their jobs. The outbox is read before BullMQ (a row is deleted only after its job was added)
 * and the run again after both (a job that finished took its run out of `queued` first), so a run
 * in flight is never reported. The `run-orphan-check` uses it; so does the dual-replica test
 * harness, which asserts at its teardown that the kernel left none (`minAgeMs` 0).
 */
export async function queuedRunsWithoutJob(
  db: KernelSchemaDb,
  jobExists: (queue: string, jobId: string) => Promise<boolean>,
  opts: { minAgeMs: number },
): Promise<OrphanCandidate[]> {
  const out: OrphanCandidate[] = [];
  const pages = candidatePages(db, ["queued"], opts.minAgeMs, {
    batch: RUN_ORPHAN_CHECK_BATCH,
    maxPages: RUN_ORPHAN_CHECK_MAX_PAGES,
  });
  for await (const page of pages) {
    for (const c of page) {
      if (c.deleted) continue;
      if (await jobInOutbox(db, c.queue, c.jobId)) continue;
      if (await jobExists(c.queue, c.jobId)) continue;
      const now = await db
        .selectFrom("runs")
        .select("status")
        .where("id", "=", c.runId)
        .executeTakeFirst();
      if (now?.status === "queued") out.push(c);
    }
  }
  return out;
}

/**
 * The `run-orphan-check` (transactional outbox spec §6 "Replica death during a run", §8.3): once a
 * minute across replicas (worker role), the one repair of a run nobody runs. A run counts when it
 * has been in its state for over {@link RUN_ORPHAN_MIN_AGE_MS} with neither its BullMQ job nor a
 * conversation lock holder:
 * - `running`: its replica died while running it (BullMQ's stalled re-deliveries ran out, or the
 *   process died inside `onFailed`; run jobs are `attempts: 1, removeOnFail`). It is failed
 *   `run.orphaned` (its terminal transaction cancels its waits and owes what every run end owes),
 *   then, after the commit, its checkpoints are dropped, its fork child stopped (`run.orphaned`), a
 *   sub-agent's failure delivered to its parent at once and the conversation's next run started.
 * - `queued`, with no pending or current-generation dead delivery: a canary. Every queued run has its job
 *   owed in its own transaction, so this means Redis lost data. It is logged as an error, counted
 *   for the admin overview ({@link QueueLostJobs}) and its job owed again so the run is not stuck.
 * Redis is read before each repair's transaction, which then re-reads the run under its
 * conversation row lock and acts only if it is still in the same state since the same time. Read
 * paths never repair runs.
 */
@Injectable()
export class RunOrphanCheck {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(RunJobs) private readonly jobs: Pick<RunJobs, "getJob" | "owe">,
    @Inject(ConversationLock) private readonly lock: Pick<ConversationLock, "holder">,
    @Inject(RunFinish) private readonly finisher: Pick<RunFinish, "finishIn">,
    @Inject(EventLog) private readonly eventLog: Pick<EventLog, "notify" | "publishChanged">,
    @Inject(KyselyCheckpointSaver)
    private readonly checkpoints: Pick<KyselyCheckpointSaver, "deleteThread">,
    /** A failed sub-agent run reports to its parent at once ({@link Waits.childFinished}). */
    @Inject(Waits) private readonly waits: Pick<Waits, "childFinished">,
    /** The conversation's next run, after a repaired run's end. */
    @Inject(RunQueue) private readonly queue: Pick<RunQueue, "ensureRun">,
    @Inject(RunDeletion) private readonly deletion: Pick<RunDeletion, "stopDeletedConversation">,
    @Inject(QueueLostJobs) private readonly lostJobs: Pick<QueueLostJobs, "report">,
    @Inject(KernelEvents) private readonly events: KernelEvents,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
    /** A pass's bounds. */
    @Optional()
    @Inject(RUN_ORPHAN_CHECK_BOUNDS)
    private readonly bounds: RunOrphanCheckBounds = {
      batch: RUN_ORPHAN_CHECK_BATCH,
      maxPages: RUN_ORPHAN_CHECK_MAX_PAGES,
    },
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  @LockedInterval(RUN_ORPHAN_CHECK_JOB, () => RUN_ORPHAN_CHECK_PERIOD_MS)
  async run(): Promise<void> {
    await this.check();
  }

  /** One pass: repairs the orphans it finds (each on its own; a failure is logged). */
  async check(): Promise<RunOrphanCheckResult> {
    const out: RunOrphanCheckResult = { runningRepaired: 0, queuedReadded: 0 };
    const lost: OrphanCandidate[] = [];
    const cursor = await this.db
      .selectFrom("run_recovery_cursors")
      .select(["run_id", sql<string | null>`since::text`.as("since")])
      .where("name", "=", "active-runs")
      .executeTakeFirst();
    const after =
      cursor?.since && cursor.run_id ? { since: cursor.since, runId: cursor.run_id } : undefined;
    const pages = candidatePages(
      this.db,
      ["queued", "running"],
      RUN_ORPHAN_MIN_AGE_MS,
      this.bounds,
      after,
    );
    let inspected = 0;
    for await (const page of pages) {
      inspected++;
      for (const c of page) {
        try {
          const repaired = await withOrgScope(c.orgId, () => this.repair(c));
          if (repaired) out[repaired]++;
          if (repaired === "queuedReadded") lost.push(c);
        } catch (err) {
          this.log.error("run-orphan-check: cannot repair a run", { runId: c.runId, err });
        }
      }
      const last = page.at(-1);
      if (last) await this.saveCursorIn(last);
    }
    if (inspected < this.bounds.maxPages) await this.saveCursorIn(null);
    if (lost.length > 0) {
      this.log.error(QUEUE_LOST_JOBS_MESSAGE, {
        count: lost.length,
        runs: lost.map((c) => ({ runId: c.runId, conversationId: c.conversationId })),
      });
      await this.lostJobs.report(lost.length);
    }
    return out;
  }

  private async repair(c: OrphanCandidate): Promise<keyof RunOrphanCheckResult | undefined> {
    if (c.deleted) {
      await this.deletion.stopDeletedConversation(c.conversationId, null);
      return;
    }
    if (!(await this.withoutJobOrHolder(c))) return;
    if (c.status === "running") return (await this.failRunning(c)) ? "runningRepaired" : undefined;
    if (await this.hasDeadDelivery(c)) {
      await this.failRunning(c, true);
      return;
    }
    return (await this.oweAgainIn(c)) ? "queuedReadded" : undefined;
  }

  @Transactional({ propagation: "requires_new" })
  private async saveCursorIn(
    cursor: Pick<OrphanCandidate, "since" | "runId"> | null,
  ): Promise<void> {
    const values = {
      since: cursor === null ? null : sql<Date>`${cursor.since}::timestamptz`,
      run_id: cursor?.runId ?? null,
    };
    await this.db
      .insertInto("run_recovery_cursors")
      .values({ name: "active-runs", ...values })
      .onConflict((oc) => oc.column("name").doUpdateSet(values))
      .execute();
  }

  // org-filter: outbox rows looked up by queue and deterministic kernel job id (unique across the
  // deployment) in the deployment-wide orphan check; outbox.org_id is nullable
  private async hasDeadDelivery(c: OrphanCandidate): Promise<boolean> {
    return asPlatform("orphan check: outbox rows by kernel job id", async () => {
      return (
        (await this.db
          .selectFrom("outbox")
          .select("id")
          .where("queue", "=", c.queue)
          .where("job_id", "=", c.jobId)
          .where("dead_at", ">=", sql<Date>`${c.since}::timestamptz`)
          .executeTakeFirst()) !== undefined
      );
    });
  }

  /**
   * Neither a conversation lock holder nor the run's job in BullMQ (nor, queued, in the outbox: an
   * owed row is delivered by the relay; a dead current delivery is settled visibly).
   */
  private async withoutJobOrHolder(c: OrphanCandidate): Promise<boolean> {
    if ((await this.lock.holder(c.conversationId)) !== null) return false;
    if (c.status === "queued" && (await jobInOutbox(this.db, c.queue, c.jobId))) return false;
    return (await this.jobs.getJob(c.jobId, c.queue)) === undefined;
  }

  /**
   * Fails a `running` orphan (`run.orphaned`), then does what its end causes after the commit:
   * the open pages hear it, its checkpoints go, its fork child stops, a sub-agent reports to its
   * parent and the conversation's next run starts (each also owed by the terminal transaction).
   */
  private async failRunning(c: OrphanCandidate, deliveryFailed = false): Promise<boolean> {
    const seq = await this.failIn(c, deliveryFailed);
    if (seq === null) return false;
    this.log.warn("run-orphan-check: failed a running run nobody runs", {
      runId: c.runId,
      conversationId: c.conversationId,
    });
    await notifyFinished(this.eventLog, c.conversationId, seq, "failed");
    await this.checkpoints
      .deleteThread(c.runId)
      .catch((err) => this.log.warn("checkpoint delete failed", { runId: c.runId, err }));
    await this.events.emit("run.orphaned", { runId: c.runId });
    await this.waits.childFinished(c.runId).catch((err) =>
      this.log.error("cannot report an orphaned sub-agent run to its parent", {
        runId: c.runId,
        err,
      }),
    );
    await this.queue.ensureRun(c.conversationId).catch((err) =>
      this.log.error("cannot start the next run after an orphan", {
        conversationId: c.conversationId,
        err,
      }),
    );
    return true;
  }

  /** {@link failRunning}'s transaction: the terminal state, if the run is still the same orphan. */
  @Transactional({ propagation: "requires_new" })
  private async failIn(c: OrphanCandidate, deliveryFailed = false): Promise<number | null> {
    if (!(await this.stillIn(c))) return null;
    if (deliveryFailed) {
      // Lock dead rows against admin retry. A pending retry always takes precedence over a
      // historical dead copy. Producers of replacement jobs also hold this conversation lock.
      // org-filter: deployment-wide outbox rows by deterministic job id, including older unowned rows
      const deliveries = await asPlatform("lock the orphan's outbox deliveries by job id", () =>
        this.db
          .selectFrom("outbox")
          .select("dead_at")
          .where("queue", "=", c.queue)
          .where("job_id", "=", c.jobId)
          .where((eb) =>
            eb.or([
              eb("dead_at", "is", null),
              eb("dead_at", ">=", sql<Date>`${c.since}::timestamptz`),
            ]),
          )
          .forUpdate()
          .execute(),
      );
      if (deliveries.length === 0 || deliveries.some((row) => row.dead_at === null)) return null;
    }
    return this.finisher.finishIn({
      conversationId: c.conversationId,
      runId: c.runId,
      status: "failed",
      consumed: null,
      event: {
        type: "run_failed",
        payload: {
          error: deliveryFailed
            ? {
                code: "run.delivery_failed",
                message: "The run could not be delivered. Send a new message to retry.",
              }
            : { code: "run.orphaned", message: "The run was lost and will not continue" },
        },
      },
    });
  }

  /** Owes a lost queued run's job again under its own id, if it is still the same orphan. */
  @Transactional({ propagation: "requires_new" })
  private async oweAgainIn(c: OrphanCandidate): Promise<boolean> {
    if (!(await this.stillIn(c))) return false;
    const data = { runId: c.runId, conversationId: c.conversationId };
    return this.jobs.owe(data, c.jobId, c.kind, c.orgId);
  }

  /**
   * Under the conversation row lock (the first lock of every path that changes a run's state): the
   * run is still in the state and since the time the pass read. Not `FOR UPDATE` on the run: the
   * terminal transaction locks it after the run's wait rows.
   */
  private async stillIn(c: OrphanCandidate): Promise<boolean> {
    await this.db
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", c.conversationId)
      .where("org_id", "=", c.orgId)
      .forUpdate()
      .executeTakeFirst();
    const r = await this.db
      .selectFrom("runs as r")
      .select(["r.status", sql<string>`${SINCE}::text`.as("since")])
      .where("r.id", "=", c.runId)
      .executeTakeFirst();
    return r?.status === c.status && r.since === c.since;
  }
}
