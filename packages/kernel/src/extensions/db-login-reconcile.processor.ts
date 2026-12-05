import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject, Injectable, Module } from "@nestjs/common";
import { type Job, UnrecoverableError, type Worker } from "bullmq";
import { runJob } from "../infra/queue/run-job.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import {
  EXTENSION_DB_RECONCILE_JOB,
  EXTENSION_DB_RECONCILE_QUEUE,
  type ExtensionDbReconcileJobData,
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
        const outcome = await this.reconciler.reconcile(job.data.name);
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

/** The reconcile queue's consumer; imported only by the worker role (`WorkerModule`). */
@Module({
  imports: [ExtensionDbLoginReconcileModule],
  providers: [ExtensionDbReconcileProcessor],
  exports: [ExtensionDbReconcileProcessor],
})
export class ExtensionDbReconcileWorkersModule {}
