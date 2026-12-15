import { Inject, Injectable } from "@nestjs/common";
import type { DeviceCleanupDigestsTable } from "../db/kernel-schema.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";

export const CLOUD_SWEEP = "device-erasure-due";

@Injectable()
export class CloudSchedule {
  constructor(@Inject(OutboxService) private readonly outbox: OutboxService) {}

  // Coalesce simultaneous wakeups. No identity or digest in BullMQ, even for delayed jobs.
  async due(_key: DeviceCleanupDigestsTable, date: Date) {
    // PostgreSQL deadlines have microsecond precision. Wake strictly after the truncated millisecond.
    const at = date.getTime() + 1;
    if (!Number.isSafeInteger(at)) throw new Error("Invalid cloud cleanup deadline");
    await this.outbox.add({
      queue: MAINTENANCE_QUEUE_NAME,
      name: CLOUD_SWEEP,
      jobId: `device-erasure-due-${at}`,
      data: {},
      runAt: new Date(at),
    });
  }
}
