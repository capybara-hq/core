import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";

export const restartHistory = [
  ["device_restart_receipts", "decision_id, tree_id"],
  ["device_restart_challenges", "attempt"],
  ["device_restart_reviews", "review_id"],
  ["device_restart_work", "snapshot_id, tree_id"],
  ["device_restart_attempts", "snapshot_id"],
  ["device_restart_cursors", "machine_id, service"],
] as const;

export async function restartBlocker(db: KernelSchemaDb, orgId: string, accountId?: string) {
  let query = db
    .selectFrom("device_restart_attempts")
    .select("snapshot_id")
    .where("org_id", "=", orgId)
    .where("phase", "in", ["delivering", "finishing"]);
  if (accountId !== undefined) query = query.where("account_id", "=", accountId);
  return (await query.limit(1).executeTakeFirst()) ? "restart-delivery" : undefined;
}

// The retirement worker holds the reassigned device row and has checked the
// previous owner's disabled account, revoked credential and replacement references.
export async function eraseHistoricalRestartBatch(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  machineId: string,
) {
  const blocked = await restartBlocker(db, orgId, accountId);
  if (blocked) return { blocked };
  for (const [table, order] of restartHistory) {
    const relation = sql.id("capybara", table);
    const enrollment =
      table === "device_restart_cursors" || table === "device_restart_attempts"
        ? sql`machine_id=${machineId}`
        : sql`snapshot_id IN (SELECT snapshot_id FROM capybara.device_restart_attempts
        WHERE org_id=${orgId} AND account_id=${accountId} AND machine_id=${machineId})`;
    const result = await sql`WITH page AS (
      SELECT ctid FROM ${relation} WHERE org_id=${orgId} AND account_id=${accountId} AND ${enrollment}
      ORDER BY ${sql.raw(order)} LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE
    ) DELETE FROM ${relation} USING page WHERE ${relation}.ctid=page.ctid`.execute(db);
    if (Number(result.numAffectedRows)) return true;
  }
  return false;
}
