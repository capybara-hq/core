import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

/** Caller holds the device, authority and enrollment locks throughout this transaction. */
export async function snapshotLegacyOperations(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
): Promise<string[]> {
  const rows = await db
    .selectFrom("sandbox_operation_intents")
    .select("operation_id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("legacy", "=", true)
    .where("state", "=", "revoked")
    .where("revoke_acknowledged", "=", false)
    .where("owner_acknowledged_uncertain", "=", false)
    .orderBy("operation_id")
    .forUpdate()
    .execute();
  return rows.map((r) => r.operation_id);
}

async function finishLegacyOperations(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  operationIds: string[],
  retired: boolean,
): Promise<void> {
  const ids = await snapshotLegacyOperations(db, orgId, deviceId);
  if (ids.length !== operationIds.length || ids.some((id, i) => id !== operationIds[i]))
    throw new Error("The device's legacy work changed during settlement");
  if (!ids.length) return;
  const result = await db
    .updateTable("sandbox_operation_intents")
    .set({
      revoke_acknowledged: !retired,
      owner_acknowledged_uncertain: retired,
      outcome_unknown: true,
      updated_at: sql`now()`,
    })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("legacy", "=", true)
    .where("state", "=", "revoked")
    .where("operation_id", "=", sql<string>`ANY(${ids}::text[])`)
    .executeTakeFirstOrThrow();
  if (result.numUpdatedRows !== BigInt(ids.length)) throw new Error("Incomplete legacy settlement");
  await db
    .updateTable("background_tasks")
    .set({
      launch_state: "terminal",
      stopping_at: null,
      status: sql`CASE WHEN status='running' THEN 'lost' ELSE status END`,
      lost_reason: sql`CASE WHEN status='running' THEN 'launch_revoked' ELSE lost_reason END`,
      finished_at: sql`coalesce(finished_at,now())`,
    })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("operation_id", "=", sql<string>`ANY(${ids}::text[])`)
    .where("launch_state", "in", ["pending", "cancel-pending", "dispatched", "acknowledged"])
    .execute();
}

/** Authenticated machine-wide settlement proves only termination, never a command outcome. */
export function settleLegacyOperations(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  operationIds: string[],
): Promise<void> {
  return finishLegacyOperations(db, orgId, deviceId, operationIds, false);
}

/** Owner retirement records uncertainty separately from an authenticated stop. */
export function retireLegacyOperations(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  operationIds: string[],
): Promise<void> {
  return finishLegacyOperations(db, orgId, deviceId, operationIds, true);
}
