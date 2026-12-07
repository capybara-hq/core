import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject, Injectable, Module } from "@nestjs/common";
import type { Job } from "bullmq";
import { runJob } from "../infra/queue/run-job.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import {
  type ClientKillExposureJobData,
  ClientKillJob,
  type ClientKillNotificationJobData,
} from "./browser-kill.js";
import { ClientModule } from "./client.module.js";
import {
  CLIENT_KILL_EXPOSURE_JOB,
  CLIENT_KILL_EXPOSURE_QUEUE,
  CLIENT_KILL_NOTIFICATION_JOB,
  ClientKillExposureQueueModule,
} from "./kill-exposure-queue.js";

@Injectable()
@Processor(CLIENT_KILL_EXPOSURE_QUEUE, { autorun: false })
export class ClientKillExposureProcessor extends WorkerHost {
  constructor(
    @Inject(ClientKillJob)
    private readonly kill: Pick<ClientKillJob, "runExposure" | "runNotification">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "error">,
  ) {
    super();
  }

  process(job: Job): Promise<void> {
    return runJob(CLIENT_KILL_EXPOSURE_QUEUE, job, async () => {
      switch (job.name) {
        case CLIENT_KILL_NOTIFICATION_JOB:
          return this.kill.runNotification(job.data as ClientKillNotificationJobData);
        case CLIENT_KILL_EXPOSURE_JOB:
          return this.kill.runExposure(job.data as ClientKillExposureJobData);
        default:
          throw new Error(`Unknown browser kill job "${job.name}"`);
      }
    });
  }

  start(): void {
    void this.worker.run().catch((err) => this.error(err));
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.log.error("browser kill exposure worker error", { err });
  }

  @OnWorkerEvent("failed")
  failed(job: Job | undefined, err: Error): void {
    this.log.error("browser kill exposure job failed", { jobId: job?.id, err });
  }
}

@Module({
  imports: [ClientModule, ClientKillExposureQueueModule],
  providers: [ClientKillExposureProcessor],
  exports: [ClientKillExposureProcessor],
})
export class ClientKillExposureWorkersModule {}
