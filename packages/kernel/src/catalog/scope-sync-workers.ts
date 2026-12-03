import { OnWorkerEvent, WorkerHost } from "@nestjs/bullmq";
import { Inject, Injectable, Module } from "@nestjs/common";
import type { Job, Worker } from "bullmq";
import { configuredProcessor } from "../infra/queue/configured-processor.js";
import { runJob } from "../infra/queue/run-job.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { CatalogModule } from "./catalog.module.js";
import { type EffectJob, PLUGIN_EFFECT_JOB, PLUGIN_EFFECT_QUEUE } from "./effect-work.js";
import { PLUGIN_SCOPE_CONCURRENCY, PluginScopeSync } from "./scope-sync.js";

/** Runs one generation of effects for one org and item. */
@Injectable()
export class PluginScopeSyncProcessor extends WorkerHost<Worker<EffectJob>> {
  private readonly stopping = new AbortController();

  constructor(
    @Inject(PluginScopeSync) private readonly sync: PluginScopeSync,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "error">,
  ) {
    super();
  }

  process(job: Job<EffectJob>): Promise<void> {
    return runJob(PLUGIN_EFFECT_QUEUE, job, () => {
      if (job.name !== PLUGIN_EFFECT_JOB) throw new Error(`unknown plugin effect job ${job.name}`);
      if (job.id === undefined) throw new Error("a plugin effect job has no id");
      return this.sync.process(job.data, job.id, this.stopping.signal);
    });
  }

  /** Starts consuming (worker role, after the extensions loaded; built with `autorun: false`). */
  start(): void {
    void this.worker.run().catch((err) => this.error(err));
  }

  /** Stops between pairs and closes the worker. */
  async close(): Promise<void> {
    this.stopping.abort();
    await this.worker.close();
  }

  @OnWorkerEvent("failed")
  failed(job: Job<EffectJob> | undefined, err: Error): void {
    const meta = { name: job?.name, jobId: job?.id, attempt: job?.attemptsMade, err };
    this.log.error("plugin effect job failed", meta);
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.log.error("plugin scope worker error", { err });
  }
}

/**
 * The plugin scope queue's consumer: {@link PluginScopeSyncProcessor}. Imported only by the worker
 * role (`WorkerModule`), so other roles get no processor and no BullMQ worker. It never starts by
 * itself: the worker role (`WorkerRole`) starts it after the extensions loaded.
 */
@Module({
  imports: [CatalogModule],
  providers: [
    configuredProcessor(PluginScopeSyncProcessor, PLUGIN_EFFECT_QUEUE, {
      concurrency: PLUGIN_SCOPE_CONCURRENCY,
    }),
  ],
  exports: [PluginScopeSyncProcessor],
})
export class PluginScopeWorkersModule {}
