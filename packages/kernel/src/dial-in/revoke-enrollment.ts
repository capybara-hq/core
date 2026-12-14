import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { detachRevokedWork } from "../devices/enrollment-debt.js";
import { changeAuthority } from "../devices/grant-lifecycle.js";
import { audit } from "../identity/audit.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { revokeEnrollmentPermissions } from "./enrollment-permissions.js";
import { assertDeviceSettled } from "./settlement.js";

/** Caller holds the device row and exclusive device or platform authority. The
 * publisher runs in this transaction under that same authority. */
export async function revokeEnrollment(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  key: { orgId: string; deviceId: string; accountId?: string; machineId?: string },
  reason: "deleted" | "re-enrolled" | "logout",
  publish: () => Promise<void>,
) {
  const { orgId, deviceId } = key;
  const active = await db
    .selectFrom("device_machines")
    .select(["id", "account_id"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (reason === "re-enrolled") await assertDeviceSettled(db, orgId, deviceId);
  // Repair interrupted or older revocations even when no active credential remains.
  const repaired = await detachRevokedWork(db, orgId, deviceId);
  if (!active && !repaired) return;
  if (
    (key.machineId && key.machineId !== active?.id) ||
    (key.accountId && key.accountId !== active?.account_id)
  )
    return;
  // Shared task edits acquire grant rows before commands.
  await db
    .selectFrom("device_delegations")
    .select("id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .orderBy("id")
    .forUpdate()
    .execute();
  await revokeEnrollmentPermissions(db, outbox, orgId, deviceId);
  await publish();
  const grants = await db
    .updateTable("device_delegations")
    .set({ revoked_at: sql`clock_timestamp()`, revoked_reason: reason })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .returning("id")
    .execute();
  for (const grant of grants) {
    await changeAuthority(db, outbox, orgId, "delegation", grant.id, reason);
    await audit(db, {
      orgId,
      action: "device.delegation_revoked",
      target: grant.id,
      detail: { deviceId, reason },
    });
  }
  if (!active) return;
  await db
    .updateTable("device_machines")
    .set({ revoked_at: sql`clock_timestamp()` })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("id", "=", active.id)
    .where("revoked_at", "is", null)
    .returning("id")
    .executeTakeFirstOrThrow();
  await detachRevokedWork(db, orgId, deviceId);
  return active.id;
}
