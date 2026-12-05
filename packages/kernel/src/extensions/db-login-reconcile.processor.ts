import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject, Injectable, Module } from "@nestjs/common";
import { type Job, UnrecoverableError, type Worker } from "bullmq";
import { sql } from "kysely";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { runJob } from "../infra/queue/run-job.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import {
  EXTENSION_DB_RECONCILE_JOB,
  EXTENSION_DB_RECONCILE_QUEUE,
  type ExtensionDbReconcileJobData,
  oweExtensionDbReconcile,
} from "./db-login-jobs.js";
import {
  ExtensionDbLoginReconcileModule,
  ExtensionDbLoginReconciler,
} from "./db-login-reconcile.js";

/**
 * The consumer of {@link EXTENSION_DB_RECONCILE_QUEUE} (`cap-extension-db-reconcile`): each
 * `extension-db-reconcile` job reconciles one extension's login to its row's current desired
 * state (`ExtensionDbLoginReconciler`), outside any transaction, under the extension's lock and
 * with platform scope. A retryable outcome throws, so the queue retries it (registry `opts`); the
 * last attempt logs an error with the job id and extension only. Worker role only; built with
 * `autorun: false` and started by the worker role after the extensions loaded.
 */
@Injectable()
@Processor(EXTENSION_DB_RECONCILE_QUEUE, { autorun: false })
export class ExtensionDbReconcileProcessor extends WorkerHost<Worker<ExtensionDbReconcileJobData>> {
  constructor(
    @Inject(ExtensionDbLoginReconciler)
    private readonly reconciler: Pick<ExtensionDbLoginReconciler, "reconcile">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {
    super();
  }

  process(job: Job<ExtensionDbReconcileJobData>): Promise<unknown> {
    return runJob(
      EXTENSION_DB_RECONCILE_QUEUE,
      job,
      async () => {
        if (job.name !== EXTENSION_DB_RECONCILE_JOB) {
          throw new UnrecoverableError(`unknown extension login job ${job.name}`);
        }
        // the last attempt records a retryable outcome as failed instead of leaving the row stuck
        const lastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        const outcome = await this.reconciler.reconcile(job.data.name, { lastAttempt });
        this.log.info("extension database login reconciled", {
          plugin: job.data.name,
          jobId: job.id,
          ...outcome,
        });
        return outcome;
      },
      { platform: "Reconcile an extension database login" },
    );
  }

  /** Starts consuming (worker role, after the extensions loaded). */
  start(): void {
    void this.worker.run().catch((err) => this.error(err));
  }

  /** Closes the worker, waiting for the reconcile in flight. */
  async close(): Promise<void> {
    await this.worker.close();
  }

  @OnWorkerEvent("failed")
  failed(job: Job<ExtensionDbReconcileJobData> | undefined, err: Error): void {
    if (!job) return;
    const fields = {
      jobId: job.id,
      plugin: job.data.name,
      attempt: job.attemptsMade,
      error: err.message,
    };
    if (job.attemptsMade >= (job.opts.attempts ?? 1)) {
      this.log.error("extension database login reconcile failed on its last attempt", fields);
    } else this.log.warn("extension database login reconcile failed; retrying", fields);
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.log.error("extension login reconcile worker error", { err });
  }
}

/**
 * A reconcile outstanding this long is owed again by {@link ExtensionDbLoginSweep}. Above the
 * job's own retry window, so the sweep never runs a second job beside one still in backoff: the
 * registry gives 10 attempts with exponential backoff from 5 s, 9 waits of 5 s * (2^9 - 1) = 2555 s
 * (about 43 minutes) plus the attempts themselves.
 */
export const EXTENSION_DB_RECONCILE_OVERDUE_MS = 60 * 60_000;
export const EXTENSION_DB_LOGIN_SWEEP_JOB = "extension-db-login-sweep";

/**
 * Belt and braces for lost reconcile jobs (a lost outbox row, a dead job): every 5 minutes, once
 * across replicas, a row whose generation has been outstanding (`generation >
 * reconciled_generation`) for {@link EXTENSION_DB_RECONCILE_OVERDUE_MS} gets a new generation, like
 * the super admin's retry (a pending purge's confirmation moves with it; `desired_generation`
 * stays), and owes the reconcile under that new, never reused id. Worker role only.
 */
@Injectable()
export class ExtensionDbLoginSweep {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedInterval(EXTENSION_DB_LOGIN_SWEEP_JOB, () => 5 * 60_000)
  async sweep(): Promise<void> {
    const owed = await this.oweOverdue();
    if (owed.length > 0) this.log.warn("overdue extension login reconciles owed again", { owed });
  }

  /** One pass: bumps the overdue rows (at most 100), owes their new ids, returns their names. */
  @Transactional()
  async oweOverdue(overdueMs = EXTENSION_DB_RECONCILE_OVERDUE_MS): Promise<string[]> {
    const db = this.kdb.db;
    const rows = await db
      .updateTable("extension_db_logins")
      .set({
        generation: sql<number>`generation + 1`,
        updated_at: sql<Date>`now()` as unknown as Date,
      })
      .where(
        "name",
        "in",
        db
          .selectFrom("extension_db_logins")
          .select("name")
          .whereRef("generation", ">", "reconciled_generation")
          .where("updated_at", "<", sql<Date>`now() - make_interval(secs => ${overdueMs / 1000})`)
          .orderBy("updated_at")
          .limit(100)
          .forUpdate()
          .skipLocked(),
      )
      .returning(["name", "generation"])
      .execute();
    for (const row of rows) {
      await db
        .updateTable("extension_data_purges")
        .set({ generation: row.generation })
        .where("name", "=", row.name)
        .execute();
      await oweExtensionDbReconcile(this.outbox, row.name, row.generation);
    }
    return rows.map((row) => row.name);
  }
}

/** The reconcile queue's consumer and its sweep; imported only by the worker role (`WorkerModule`). */
@Module({
  imports: [ExtensionDbLoginReconcileModule],
  providers: [ExtensionDbReconcileProcessor, ExtensionDbLoginSweep],
  exports: [ExtensionDbReconcileProcessor, ExtensionDbLoginSweep],
})
export class ExtensionDbReconcileWorkersModule {}
