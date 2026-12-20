import { Inject, Injectable } from "@nestjs/common";
import type { Job } from "bullmq";
import { LockService } from "../infra/lock/lock.service.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { SandboxService } from "./sandbox.service.js";

/** The idle suspension sweep (every minute, once per tick across replicas). */
export const SANDBOX_SUSPEND_JOB = "sandbox-suspend-idle";

/** The inactivity destruction sweep (hourly, once per tick across replicas). */
export const SANDBOX_DESTROY_JOB = "sandbox-destroy-inactive";

/**
 * One-off job: destroy devices now, instance and file system (data `{ deviceIds }`). Owed through
 * the outbox by the transaction that soft-deletes the device (a device's deletion, offboarding),
 * one device per job under {@link deviceDestroyJobId} ({@link oweDeviceDestroy}).
 */
export const SANDBOX_DESTROY_FOR_JOB = "sandbox-destroy-for";

/** The data of a {@link SANDBOX_DESTROY_FOR_JOB} job. */
export interface SandboxDestroyForData {
  deviceIds: string[];
}

/**
 * The deterministic id of a deleted device's destroy job (no `:`): a device is deleted once, so
 * its destruction is owed once.
 */
export const deviceDestroyJobId = (deviceId: string): string => `device-destroy-${deviceId}`;

/**
 * Owes the destruction of a device in the caller's transaction, the one that soft-deleted it
 * (transactional outbox spec §8.1; throws outside a transaction).
 */
export function oweDeviceDestroy(
  outbox: Pick<OutboxService, "add">,
  deviceId: string,
  orgId: string,
): Promise<boolean> {
  return outbox.add<SandboxDestroyForData>({
    queue: MAINTENANCE_QUEUE_NAME,
    name: SANDBOX_DESTROY_FOR_JOB,
    jobId: deviceDestroyJobId(deviceId),
    data: { deviceIds: [deviceId] },
    orgId,
  });
}

/**
 * One-off job: start a device over with empty files (`resetFileSystem`; data
 * `{ deviceId, expectedResets }`, job id {@link resetFilesJobId}).
 */
export const SANDBOX_RESET_FILES_JOB = "sandbox-reset-files";

/**
 * The deterministic id of a device's reset job: a second request while one is waiting or
 * running joins it (that reset still empties the files); once it ended, a new request is a new job.
 */
export const resetFilesJobId = (deviceId: string): string =>
  `${SANDBOX_RESET_FILES_JOB}-${deviceId}`;

/** Bind retries to the files admitted by the audit transaction, including after a new use. */
export function oweFileReset(
  outbox: Pick<OutboxService, "add">,
  deviceId: string,
  orgId: string,
  expectedResets: number,
): Promise<boolean> {
  return outbox.add({
    queue: MAINTENANCE_QUEUE_NAME,
    name: SANDBOX_RESET_FILES_JOB,
    jobId: resetFilesJobId(deviceId),
    data: { deviceId, expectedResets },
    orgId,
  });
}

/**
 * The worker side of {@link SANDBOX_RESET_FILES_JOB}: `resetFileSystem` under the exclusive lease;
 * a failure fails the job (retried).
 */
export async function runSandboxResetFiles(
  sandbox: Pick<SandboxService, "resetFileSystem">,
  job: Pick<Job, "data">,
): Promise<void> {
  const { deviceId, expectedResets } = job.data as { deviceId: string; expectedResets: number };
  if (typeof deviceId !== "string" || !Number.isSafeInteger(expectedResets)) return;
  await sandbox.resetFileSystem(deviceId, expectedResets);
}

/**
 * The worker side of {@link SANDBOX_DESTROY_FOR_JOB}: `destroyDevice` one by one; a failure is
 * warned and fails the job (the whole batch is retried) after the others were destroyed.
 */
export async function runSandboxDestroyFor(
  sandbox: Pick<SandboxService, "destroyDevice">,
  log: Pick<KernelLogger, "warn">,
  job: Pick<Job, "data">,
): Promise<void> {
  const ids = (job.data as { deviceIds?: unknown }).deviceIds;
  if (!Array.isArray(ids)) return;
  let failed = 0;
  for (const id of ids) {
    if (typeof id !== "string") continue;
    try {
      await sandbox.destroyDevice(id);
    } catch (err) {
      failed++;
      log.warn("cannot destroy device; will retry", { deviceId: id, err });
    }
  }
  if (failed > 0) throw new Error(`${failed} of ${ids.length} devices could not be destroyed`);
}

/**
 * The sandbox sweeps (exactly once per tick across replicas): every minute the idle and overdue
 * running instances are suspended and the instances of interrupted creates destroyed by name
 * (`SandboxService.destroyInterruptedCreates`), every hour the inactive instances are destroyed (files kept)
 * and deleted devices, or those of deleted orgs, are destroyed with their files. They replace the
 * maintenance schedulers `sandbox-suspend-idle-every-minute` and `sandbox-destroy-inactive-hourly`
 * (retired at worker start).
 */
@Injectable()
export class SandboxSweepJobs {
  constructor(
    @Inject(SandboxService)
    private readonly sandbox: Pick<
      SandboxService,
      "suspendIdle" | "destroyInterruptedCreates" | "destroyInactive"
    >,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("* * * * *", { name: SANDBOX_SUSPEND_JOB })
  async suspendIdle(): Promise<void> {
    const n = await this.sandbox.suspendIdle(new Date());
    if (n > 0) this.log.info("idle sandboxes suspended", { count: n });
    const d = await this.sandbox.destroyInterruptedCreates();
    if (d > 0) this.log.info("interrupted sandbox creates destroyed", { count: d });
  }

  @LockedCron("0 * * * *", { name: SANDBOX_DESTROY_JOB })
  async destroyInactive(): Promise<void> {
    const n = await this.sandbox.destroyInactive(new Date());
    if (n > 0) this.log.info("inactive sandboxes destroyed", { count: n });
  }
}
