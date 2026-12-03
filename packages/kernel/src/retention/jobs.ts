import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";

export const RETENTION_JOB = "retention-batch";
export const retentionJobId = (id: string, generation: number) => `retention-${id}-${generation}`;

export function enqueueRetention(
  outbox: Pick<OutboxService, "add">,
  row: { id: string; generation: number; org_id: string | null },
  runAt?: Date,
) {
  return outbox.add({
    name: RETENTION_JOB,
    queue: MAINTENANCE_QUEUE_NAME,
    jobId: retentionJobId(row.id, row.generation),
    data: { workId: row.id },
    ...(row.org_id === null ? {} : { orgId: row.org_id }),
    ...(runAt && { runAt }),
  });
}

/** Creates progress and owes its first delivery in the deletion transaction. */
export async function oweConversationPurge(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  { orgId, conversationId }: { orgId: string; conversationId: string },
) {
  const row = await db
    .insertInto("retention_work")
    .values({
      org_id: orgId,
      kind: "purge",
      target: conversationId,
    })
    .onConflict((oc) => oc.columns(["kind", "target"]).doNothing())
    .returning(["id", "org_id", "generation"])
    .executeTakeFirst();
  if (row) await enqueueRetention(outbox, row);
}

/** Records the earliest loss of each kind in the same transaction that removes detail. */
export async function recordRetentionLoss(
  db: KernelSchemaDb,
  orgId: string,
  lost: { usage?: Date; runs?: Date; usageThrough?: Date; runsThrough?: Date },
) {
  await db
    .insertInto("retention_coverage")
    .values({
      org_id: orgId,
      usage_incomplete_since: lost.usage ?? null,
      runs_incomplete_since: lost.runs ?? null,
      runs_incomplete_through: lost.runsThrough ?? lost.runs ?? null,
      usage_incomplete_through: lost.usageThrough ?? lost.usage ?? null,
    })
    .onConflict((oc) =>
      oc.column("org_id").doUpdateSet({
        usage_incomplete_since: sql`least(retention_coverage.usage_incomplete_since, excluded.usage_incomplete_since)`,
        usage_incomplete_through: sql`greatest(retention_coverage.usage_incomplete_through, excluded.usage_incomplete_through)`,
        runs_incomplete_through: sql`greatest(retention_coverage.runs_incomplete_through, excluded.runs_incomplete_through)`,
        runs_incomplete_since: sql`least(retention_coverage.runs_incomplete_since, excluded.runs_incomplete_since)`,
      }),
    )
    .execute();
}
