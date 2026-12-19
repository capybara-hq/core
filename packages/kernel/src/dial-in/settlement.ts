import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { forgetHostStart } from "../device-access/host-starts.js";
import { ApiError } from "../errors.js";

/** Call while holding the device authority lock. Revoking a credential never releases its debt. */
export async function assertDeviceSettled(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
): Promise<void> {
  const outstanding = await db
    .selectFrom("device_machines")
    .select("id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("legacy_settlement_fence", "is not", null)
    .executeTakeFirst();
  if (outstanding)
    throw new ApiError(
      "sandbox.busy",
      "Update and restart capybara-device, or restart your computer.",
    );
}

/** Include the exact PostgreSQL timestamps (JS dates lose the sub-millisecond stop mark). */
export async function snapshotLegacyHostDebt(db: KernelSchemaDb, orgId: string, deviceId: string) {
  const services = await db
    .selectFrom("device_host_services as s")
    .selectAll()
    .select(sql<string>`to_jsonb(s)::text`.as("snapshot"))
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("stop_owed_at", "is not", null)
    .orderBy("extension")
    .orderBy("service")
    .forUpdate()
    .execute();
  const privateHosts = await db
    .selectFrom("device_private_hosts as h")
    .selectAll()
    .select(sql<string>`to_jsonb(h)::text`.as("snapshot"))
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is not", null)
    .where("kill_acked_at", "is", null)
    .orderBy("id")
    .forUpdate()
    .execute();
  return { services, privateHosts };
}
export type LegacyHostDebt = Awaited<ReturnType<typeof snapshotLegacyHostDebt>>;

/** The caller holds the snapshot locks through commit. Retirement archives debt without an ack. */
export async function finishLegacyHostDebt(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  debt: LegacyHostDebt,
  mode: "retire" | "reboot",
) {
  if (mode !== "retire" && mode !== "reboot")
    throw new Error("Legacy host work requires verified reboot or owner retirement");
  for (const row of debt.services) {
    await db
      .deleteFrom("device_host_services")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("extension", "=", row.extension)
      .where("service", "=", row.service)
      .where("stop_owed_at", "is not", null)
      .returning("service")
      .executeTakeFirstOrThrow();
    await forgetHostStart(db, { orgId, deviceId, extension: row.extension, service: row.service });
  }
  for (const row of debt.privateHosts) {
    if (mode === "reboot") {
      await db
        .updateTable("device_private_hosts")
        .set({ kill_acked_at: sql<Date>`clock_timestamp()` })
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("id", "=", row.id)
        .where("revoked_at", "is not", null)
        .where("kill_acked_at", "is", null)
        .returning("id")
        .executeTakeFirstOrThrow();
      continue;
    }
    await db
      .deleteFrom("device_private_hosts")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("id", "=", row.id)
      .where("kill_acked_at", "is", null)
      .returning("id")
      .executeTakeFirstOrThrow();
  }
}

/** Persist the returned evidence in the owner's retirement record in this same transaction. */
export async function takeLegacyHostDebt(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
): Promise<LegacyHostDebt> {
  const debt = await snapshotLegacyHostDebt(db, orgId, deviceId);
  await finishLegacyHostDebt(db, orgId, deviceId, debt, "retire");
  return debt;
}
