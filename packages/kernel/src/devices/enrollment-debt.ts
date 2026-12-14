import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { closeTreeRequests } from "../device-access/host-decisions.js";
import { audit } from "../identity/audit.js";

// Reserved by 0277 for pre-release work with no verifiable enrollment.
export const UNKNOWN_ENROLLMENT = "00000000-0000-0000-0000-000000000000";
type Origin = { orgId: string; deviceId: string; machineId: string };

/** Only called under the device lock after verifying the original provider's exact
 * stopHostService receipt. A later credential can never prove the old host exited. */
export async function settleHostDebt(
  db: KernelSchemaDb,
  key: Origin & { placementId: string; service: string },
) {
  const { orgId, deviceId, machineId, placementId, service } = key;
  if (machineId === UNKNOWN_ENROLLMENT) return false;
  const removed = await db
    .deleteFrom("device_enrollment_debts")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("machine_id", "=", machineId)
    .where("placement_id", "=", placementId)
    .where("service", "=", service)
    .executeTakeFirstOrThrow();
  if (!removed.numDeletedRows) return false;
  await audit(db, {
    orgId,
    action: "device.enrollment_host_settled",
    target: deviceId,
    detail: { machineId, placementId, service, count: Number(removed.numDeletedRows) },
  });
  return true;
}

/** The caller holds the device, exclusive authority and enrollment rows and has
 * fenced the command journal. Preserve debt before releasing a placement slot.
 * Nothing in this transaction is evidence of a process exit. */
export async function detachEnrollment(db: KernelSchemaDb, origin: Origin) {
  const { orgId, deviceId, machineId } = origin;
  const machine = await db
    .selectFrom("device_machines")
    .select(["id", "account_id", "boot_id", "legacy_settlement_fence"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("id", "=", machineId)
    .where("revoked_at", "is not", null)
    .forUpdate()
    .executeTakeFirstOrThrow();
  // Legacy settlement has a separate snapshot and must retain its original target.
  if (machine.legacy_settlement_fence) return;
  const placements = await db
    .selectFrom("device_service_placements")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("machine_id", "=", machineId)
    .where("account_id", "=", machine.account_id)
    .where("status", "!=", "stopped")
    .orderBy("placement_id")
    .forUpdate()
    .execute();
  for (const p of placements) {
    if (p.status !== "retired" && (p.install_dispatched_at !== null || p.status !== "installing")) {
      await db
        .insertInto("device_enrollment_debts")
        .values({
          org_id: orgId,
          device_id: deviceId,
          account_id: p.account_id,
          machine_id: machineId,
          boot_id: machine.boot_id,
          epoch: p.epoch,
          id: `placement-${p.placement_id}`,
          placement_id: p.placement_id,
          service: `${p.extension}.${p.service}`,
        })
        .execute();
    }
    await db
      .deleteFrom("device_host_services")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("placement_id", "=", p.placement_id)
      .where("extension", "=", p.extension)
      .where("service", "=", p.service)
      .execute();
    await db
      .updateTable("device_service_placements")
      .set({
        status: "stopped",
        rotation_from: null,
        next_spec: null,
        updated_at: sql`clock_timestamp()`,
      })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("machine_id", "=", machineId)
      .where("placement_id", "=", p.placement_id)
      .executeTakeFirstOrThrow();
  }
  // Close launch, answer and turn evidence before the tree identity leaves the active set.
  const bindings = await db
    .selectFrom("device_work_bindings")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("machine_id", "=", machineId)
    .where("status", "!=", "stopped")
    .orderBy("id")
    .forUpdate()
    .execute();
  for (const b of bindings) {
    if (b.tree_id) await closeTreeRequests(db, orgId, b.tree_id);
    await db
      .insertInto("device_enrollment_debts")
      .values({
        org_id: orgId,
        device_id: deviceId,
        account_id: b.account_id,
        machine_id: machineId,
        boot_id: machine.boot_id,
        epoch: b.epoch ?? "unknown-at-cutover",
        id: b.id,
        placement_id: b.placement_id,
        service: b.service,
        tree_id: b.tree_id,
        tag: b.tag,
        instance_id: b.instance_id,
      })
      .execute();
  }
  if (bindings.length)
    await db
      .deleteFrom("device_work_bindings")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("machine_id", "=", machineId)
      .where("id", "=", sql<string>`ANY(${bindings.map((b) => b.id)}::text[])`)
      .execute();
  if (bindings.length || placements.length)
    await audit(db, {
      orgId,
      action: "device.enrollment_work_detached",
      target: deviceId,
      detail: { machineId, bindings: bindings.length, placements: placements.length },
    });
}

// A retired generation no longer owes a stop, but its slot must become reusable.
export const stranded = sql<boolean>`m.revoked_at IS NOT NULL AND m.legacy_settlement_fence IS NULL AND (
 EXISTS (SELECT 1 FROM capybara.device_work_bindings b WHERE b.org_id=m.org_id
   AND b.device_id=m.device_id AND b.machine_id=m.id AND b.status<>'stopped')
 OR EXISTS (SELECT 1 FROM capybara.device_service_placements p WHERE p.org_id=m.org_id
   AND p.device_id=m.device_id AND p.machine_id=m.id AND p.status<>'stopped'))`;

export async function detachRevokedWork(db: KernelSchemaDb, orgId: string, deviceId: string) {
  const revoked = await db
    .selectFrom("device_machines as m")
    .select("m.id")
    .where("m.org_id", "=", orgId)
    .where("m.device_id", "=", deviceId)
    .where(stranded)
    .orderBy("m.id")
    .forUpdate()
    .execute();
  for (const row of revoked) await detachEnrollment(db, { orgId, deviceId, machineId: row.id });
  return revoked.length;
}
