import { getQueueToken } from "@nestjs/bullmq";
import { Inject, Injectable, Module } from "@nestjs/common";
import type { Queue } from "bullmq";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentStore } from "../infra/database/transaction-host.js";
import { UsageReportModule } from "../runtime/usage-report.js";
import { USAGE_REPORT_QUEUE } from "../runtime/usage-report-jobs.js";

export async function hasOwedUsageReports(
  db: KernelSchemaDb,
  orgId: string,
  jobIds: readonly string[],
): Promise<boolean> {
  if (!jobIds.length) return false;
  const tracked = await db
    .selectFrom("usage_report_obligations")
    .select("job_id")
    .where("org_id", "=", orgId)
    .where("job_id", "in", jobIds)
    .limit(1)
    .executeTakeFirst();
  if (tracked) return true;
  const owed = await db
    .selectFrom("outbox")
    .select("id")
    .where("org_id", "=", orgId)
    .where("queue", "=", USAGE_REPORT_QUEUE)
    .where("job_id", "in", jobIds)
    .limit(1)
    .executeTakeFirst();
  return owed !== undefined;
}

@Injectable()
export class RetentionReportObligations {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(getQueueToken(USAGE_REPORT_QUEUE))
    private readonly queue: Pick<Queue, "getJobState">,
  ) {}

  async clear(orgId: string, jobIds: readonly string[]): Promise<boolean> {
    if (currentStore()) throw new Error("Usage report queue checks must run outside a transaction");
    // The relay inserts the BullMQ job before deleting the outbox row. Checking in this order
    // covers the handoff without keeping a DB transaction open across Redis calls.
    if (await hasOwedUsageReports(this.db.db, orgId, jobIds)) return false;
    const states = await Promise.all(jobIds.map((id) => this.queue.getJobState(id)));
    return states.every((state) => state === "completed" || state === "unknown");
  }
}

@Module({
  imports: [UsageReportModule],
  providers: [RetentionReportObligations],
  exports: [RetentionReportObligations],
})
export class RetentionReportObligationsModule {}
