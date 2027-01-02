import { randomUUID } from "node:crypto";
import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject, Injectable, Module } from "@nestjs/common";
import { DelayedError, Job, type Worker } from "bullmq";
import { LockService } from "../../infra/lock/lock.service.js";
import { withExternalCallCorrelation } from "../../infra/logging/refusal-diagnostics.js";
import { EXTERNAL_CALL_OPTS } from "../../infra/outbox/job-options.js";
import { runJob } from "../../infra/queue/run-job.js";
import { LockedCron } from "../../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../../infra/tokens.js";
import type { KernelLogger } from "../../log.js";
import {
  type EXTERNAL_CALL_JOBS,
  EXTERNAL_CALLS_QUEUE,
  type ExternalCall,
  type ExternalCallJobData,
  LOCAL_SEND_QUEUE,
} from "./external-calls.js";
import {
  ExternalConversationsModule,
  ExternalConversationsService,
} from "./external-conversations.service.js";
import type { SendWake } from "./service/send-wake.js";
import { type StopWake, stopCheckId } from "./service/stop-wake.js";

/** Concurrent target calls per worker replica. */
const CALL_CONCURRENCY = 8;

/** The call each job name of the queue runs (`EXTERNAL_CALL_JOBS` the other way round). */
const CALL_OF_JOB: Record<string, ExternalCall> = {
  "external-start": "start",
  "external-send": "send",
  "external-answer": "answer",
  "external-stop": "stop",
  "external-deleted": "deleted",
} satisfies Record<(typeof EXTERNAL_CALL_JOBS)[ExternalCall], ExternalCall>;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The consumer of {@link EXTERNAL_CALLS_QUEUE}: each owed target call
 * ({@link ExternalConversationsService.deliver}), with whether this is its last attempt (then a
 * failing call is dropped with a failed turn instead of failing the job). Worker role only
 * (`ExternalCallWorkersModule`); built with `autorun: false`, started by the worker role after
 * the extensions loaded (the providers are registered at their setup).
 */
@Injectable()
@Processor(EXTERNAL_CALLS_QUEUE, { autorun: false, concurrency: CALL_CONCURRENCY })
export class ExternalCallsProcessor extends WorkerHost<Worker<ExternalCallJobData>> {
  private readonly stopping = new AbortController();
  // Per-worker capacity only. All work, ownership and retry state stay in
  // BullMQ and Postgres. Slow automatic stops may use two of the eight slots.
  private recovering = 0;
  private readonly attemptCorrelations = new WeakMap<Job<ExternalCallJobData>, string>();

  constructor(
    @Inject(ExternalConversationsService)
    private readonly external: Pick<ExternalConversationsService, "deliver">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn" | "error">,
  ) {
    super();
  }

  async process(job: Job<ExternalCallJobData>, token?: string): Promise<void> {
    // only the queue's own jobs; anything else (a malformed add) is never run without its org
    const d = job.data as Partial<ExternalCallJobData> | undefined;
    if (
      typeof d?.orgId !== "string" ||
      d.orgId === "" ||
      typeof d.conversationId !== "string" ||
      d.conversationId === "" ||
      CALL_OF_JOB[job.name] === undefined ||
      CALL_OF_JOB[job.name] !== d.call
    ) {
      this.log.error("external call job ignored: not an owed call", {
        jobId: job.id,
        name: job.name,
      });
      return;
    }
    const last = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    const correlationId = randomUUID();
    const attempt = job.attemptsMade + 1;
    this.attemptCorrelations.set(job, correlationId);
    return withExternalCallCorrelation({ correlationId, attempt }, () =>
      runJob(EXTERNAL_CALLS_QUEUE, job, async () => {
        if (d.call === "stop" && d.stopRecovery) {
          if (this.recovering < 2) {
            this.recovering++;
            try {
              if ((await this.external.deliver(job.data, true, this.stopping.signal)) !== "busy")
                return;
            } finally {
              this.recovering--;
            }
          }
          await job.moveToDelayed(Date.now() + 2000 + Math.floor(Math.random() * 1000), token);
          throw new DelayedError();
        }
        const result = await this.external.deliver(job.data, last, this.stopping.signal);
        if (typeof result === "object") {
          await job.moveToDelayed(result.delayUntil, token);
          throw new DelayedError();
        }
        // The holder may be an obsolete click. Keep this stop even on its
        // last attempt and recheck the boundary after acquiring the lock.
        if (result === "busy" && d.call === "stop") {
          await job.moveToDelayed(Date.now() + 750, token);
          throw new DelayedError();
        }
        // The holder can skip an offline or backing-off head. Retain that job's
        // attempt count when contention prevented dispatch, even on the last try.
        if (result === "busy" && d.call === "send" && (d.resume || job.attemptsMade > 0)) {
          await job.moveToDelayed(Date.now() + EXTERNAL_CALL_OPTS.backoff.delay, token);
          throw new DelayedError();
        }
      }),
    );
  }

  /** Starts consuming (worker role, after the extensions loaded). */
  start(): void {
    void this.worker.run().catch((err) => this.error(err));
  }

  /** Aborts the calls in flight (retried) and closes the worker. */
  async close(): Promise<void> {
    this.stopping.abort(new Error("replica stopping"));
    await this.worker.close();
  }

  @OnWorkerEvent("failed")
  failed(job: Job<ExternalCallJobData> | undefined, err: Error): void {
    if (!job) return;
    const correlationId = this.attemptCorrelations.get(job);
    this.log.warn("external call failed; retrying", {
      jobId: job.id,
      conversationId: job.data.conversationId,
      call: job.data.call,
      attempt: job.attemptsMade,
      ...(correlationId !== undefined && { correlationId }),
      error: errMsg(err),
    });
  }

  @OnWorkerEvent("error")
  error(err: Error): void {
    this.log.error("external call worker error", { err });
  }
}

// Keep offline checks and deadlines out of the eight interactive call slots.
@Injectable()
@Processor(LOCAL_SEND_QUEUE, { autorun: false, concurrency: 2 })
export class LocalSendProcessor extends WorkerHost<Worker<SendWake | StopWake>> {
  constructor(
    @Inject(ExternalConversationsService)
    private readonly external: Pick<ExternalConversationsService, "wakeSend" | "wakeStop">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {
    super();
  }
  async process(job: Job<SendWake | StopWake>, token?: string) {
    if (
      job.name === "local-stop-wake" &&
      job.data.orgId &&
      job.data.conversationId &&
      "attempt" in job.data
    ) {
      const wake = job.data;
      return runJob(LOCAL_SEND_QUEUE, job, async () => {
        const result = await this.external.wakeStop(wake);
        // Keep one delayed job per click. Duplicate clicks and blocked sends
        // must not start parallel chains with separate retry budgets.
        if (wake.reason === "retry" && result && wake.attempt < 9) {
          await job.updateData({ ...wake, attempt: wake.attempt + 1 });
          await job.moveToDelayed(Date.now() + 60_000, token);
          throw new DelayedError();
        }
      });
    }
    if (job.name !== "local-send-wake" || !job.data.orgId || !job.data.conversationId) return;
    const wake = job.data as SendWake;
    await runJob(LOCAL_SEND_QUEUE, job, async () => {
      // Timer presence only tunes polling. The database still decides whether
      // the stop blocks delivery, and reconnects bypass the timer entirely.
      const { conversationId, stopSeq } = wake;
      const slow =
        wake.reason === "check" &&
        !!stopSeq &&
        !(await Job.fromId(this.worker, stopCheckId(conversationId, stopSeq))) &&
        !(await Job.fromId(this.worker, stopCheckId(conversationId, stopSeq, true)));
      await this.external.wakeSend(wake, slow);
    });
  }
  start() {
    void this.worker.run().catch((err) => this.error(err));
  }
  @OnWorkerEvent("failed")
  failed(job: Job<SendWake | StopWake> | undefined, err: Error): void {
    if (!job) return;
    this.log.warn("local send wake failed", {
      jobId: job.id,
      conversationId: job.data.conversationId,
      reason: job.data.reason,
      attempt: job.attemptsMade,
      error: errMsg(err),
    });
  }
  @OnWorkerEvent("error")
  error(err: Error) {
    this.log.error("local send wake error", { err });
  }
  async close() {
    await this.worker.close();
  }
}

/** The stall sweep's scheduler key and lock (no `:`). */
export const EXTERNAL_CALLS_SWEEP_JOB = "external-calls-sweep";

/**
 * The external calls' stall sweep, every minute (a `@LockedCron`, once per tick across replicas,
 * under `WorkerModule`): owes again the next delivery of every conversation stalled for longer
 * than `EXTERNAL_STALL_MS` ({@link ExternalConversationsService.resumeStalled}).
 */
@Injectable()
export class ExternalCallsSweepJob {
  constructor(
    @Inject(ExternalConversationsService)
    private readonly external: Pick<ExternalConversationsService, "resumeStalled">,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("* * * * *", { name: EXTERNAL_CALLS_SWEEP_JOB })
  async sweep(signal?: AbortSignal): Promise<void> {
    await this.runOnce(signal);
  }

  /** One sweep (the test seam): how many stalled conversations were owed again. */
  runOnce(signal?: AbortSignal): Promise<number> {
    return this.external.resumeStalled(signal);
  }
}

/** The external calls' consumer and stall sweep; imported only by the worker role (`WorkerModule`). */
@Module({
  imports: [ExternalConversationsModule],
  providers: [LocalSendProcessor, ExternalCallsProcessor, ExternalCallsSweepJob],
  exports: [LocalSendProcessor, ExternalCallsProcessor],
})
export class ExternalCallWorkersModule {}
