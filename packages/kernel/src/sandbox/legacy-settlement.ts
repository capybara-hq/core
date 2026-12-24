import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

/** Caller holds the device, authority and enrollment locks throughout this transaction. */
export async function snapshotLegacyOperations(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
): Promise<string[]> {
  return snapshot(db, orgId, deviceId, true);
}

/** The owner retires all exact debts on their device, including calls made by a delegate. */
export async function snapshotOwedOperations(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  accountId: string,
): Promise<string[]> {
  await db
    .selectFrom("devices")
    .select("id")
    .where("id", "=", deviceId)
    .where("org_id", "=", orgId)
    .where("owner_account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  return snapshot(db, orgId, deviceId, false);
}

async function snapshot(db: KernelSchemaDb, orgId: string, deviceId: string, legacyOnly: boolean) {
  const rows = await db
    .selectFrom("sandbox_operation_intents")
    .select("operation_id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .$if(legacyOnly, (q) => q.where("legacy", "=", true))
    .where("state", "=", "revoked")
    .where("revoke_acknowledged", "=", false)
    .where("owner_acknowledged_uncertain", "=", false)
    .orderBy("operation_id")
    .forUpdate()
    .execute();
  return rows.map((r) => r.operation_id);
}

// A null machine is the cloud journal. A fenced enrollment also carries
// pre-protocol operations whose migration did not record a machine id.
type RetirementGroup = { machineId: string | null; includeLegacy: boolean };

async function finishOperations(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  operationIds: string[],
  retired: boolean,
  owner?: string,
  provenIds = operationIds,
  group?: RetirementGroup,
): Promise<void> {
  const all =
    owner === undefined
      ? await snapshotLegacyOperations(db, orgId, deviceId)
      : await snapshotOwedOperations(db, orgId, deviceId, owner);
  const locked = group
    ? (
        await db
          .selectFrom("sandbox_operation_intents")
          .select("operation_id")
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .where((eb) => {
            const same = eb("instance_machine_id", "is not distinct from", group.machineId);
            return group.includeLegacy
              ? eb.or([
                  same,
                  eb.and([eb("legacy", "=", true), eb("instance_machine_id", "is", null)]),
                ])
              : same;
          })
          .where("operation_id", "=", sql<string>`ANY(${all}::text[])`)
          .orderBy("operation_id")
          .execute()
      ).map((r) => r.operation_id)
    : all;
  if (locked.length !== operationIds.length || locked.some((id, i) => id !== operationIds[i]))
    throw new Error("The device's owed work changed during settlement");
  const ids = [...new Set(provenIds)];
  const expected = new Set(locked);
  if (
    (locked.length && !ids.length) ||
    ids.length !== provenIds.length ||
    ids.some((id) => !expected.has(id))
  )
    throw new Error("Unproven or duplicate legacy settlement");
  if (!ids.length) return;
  const result = await db
    .updateTable("sandbox_operation_intents")
    .set({
      revoke_acknowledged: !retired,
      owner_acknowledged_uncertain: retired,
      outcome_unknown: true,
      updated_at: sql`now()`,
      // With no historical generation, quarantine the instance visible at retirement.
      // This marker cannot prove a stop and is only ever set on an uncertain retirement.
      ...(retired && {
        instance_created_at: sql<Date | null>`coalesce(instance_created_at,
        (select date_trunc('milliseconds',d.created_at) from capybara.device_instances d
         where d.org_id=${orgId} and d.device_id=${deviceId}))`,
      }),
    })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoke_acknowledged", "=", false)
    .where("owner_acknowledged_uncertain", "=", false)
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

/** The caller verifies an exact subset on the original enrollment or proves a whole-machine restart. */
export function settleLegacyOperations(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  operationIds: string[],
  provenIds = operationIds,
): Promise<void> {
  return finishOperations(db, orgId, deviceId, operationIds, false, undefined, provenIds);
}

/** Owner retirement records uncertainty separately from an authenticated stop. */
export function retireLegacyOperations(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  operationIds: string[],
): Promise<void> {
  return finishOperations(db, orgId, deviceId, operationIds, true);
}

export function retireOwedOperations(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  accountId: string,
  operationIds: string[],
  group?: RetirementGroup,
): Promise<void> {
  return finishOperations(db, orgId, deviceId, operationIds, true, accountId, operationIds, group);
}
