import { sql } from "kysely";
import { z } from "zod";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";

export const recheckNotice = z.strictObject({
  orgId: z.string().min(1),
  snapshotId: z.uuidv4(),
  recheck: z.strictObject({
    phase: z.enum(["prepare", "observe"]),
    connectionId: z.string().min(1),
    generation: z.number().int().nonnegative(),
    issuedAt: z.number().int().positive(),
  }),
});
export type RecheckNotice = z.infer<typeof recheckNotice>;
export type Recheck = RecheckNotice["recheck"];

// Hold the authoritative snapshot lock throughout. A new challenge consumes
// every outstanding retry of this generation, even after its response arrives.
export async function recheckGeneration(
  db: KernelSchemaDb,
  orgId: string,
  snapshotId: string,
  now: number,
) {
  const review = await db
    .selectFrom("device_restart_reviews")
    .select("review_id")
    .where("org_id", "=", orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("invalidated_at", "is", null)
    .executeTakeFirst();
  if (review) return;
  const row = await db
    .selectFrom("device_restart_challenges")
    .select([
      sql<number>`count(*)::int`.as("generation"),
      sql<boolean>`coalesce(bool_or(closed_at IS NULL AND deadline > ${new Date(now)}),false)`.as(
        "inFlight",
      ),
    ])
    .where("org_id", "=", orgId)
    .where("snapshot_id", "=", snapshotId)
    .executeTakeFirstOrThrow();
  if (!row.inFlight) return row.generation;
}
