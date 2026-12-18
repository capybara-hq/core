import { sql } from "kysely";
import { oweBackgroundTasksOfRevokedMachine } from "../background/machine-revoked-job.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { detachRevokedWork } from "../devices/enrollment-debt.js";
import { changeAuthority } from "../devices/grant-lifecycle.js";
import { withdrawAuthority } from "../devices/withdraw-authority.js";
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
  // A replacement names its predecessor. Never fall through to another or no enrollment.
  if (reason === "re-enrolled" && key.machineId !== undefined && key.machineId !== active?.id)
    throw new Error("The expected device enrollment is not active");
  if (reason === "re-enrolled") await assertDeviceSettled(db, orgId, deviceId);
  // Repair interrupted or older revocations even when no active credential remains.
  const repaired = await detachRevokedWork(db, orgId, deviceId);
  if (!active && !repaired) return;
  if (
    (key.machineId && key.machineId !== active?.id) ||
    (key.accountId && key.accountId !== active?.account_id)
  )
    return;
  // Lock grants and record the original directory dependencies before enrollment cleanup.
  await withdrawAuthority(db, outbox, { orgId, deviceId }, reason);
  const permissions = await revokeEnrollmentPermissions(db, outbox, orgId, deviceId);
  for (const id of permissions.hostIds)
    await changeAuthority(db, outbox, orgId, "private-host", id, reason);
  await publish();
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
  // Nothing reports the end of a background task on this machine any more (logout, sign-out,
  // deletion, replacement by a re-enrollment, an account's credentials revoked): owe its end as
  // `lost` with an unknown outcome. Merely offline machines keep their tasks running.
  await oweBackgroundTasksOfRevokedMachine(db, outbox, { orgId, deviceId, machineId: active.id });
  return active.id;
}
