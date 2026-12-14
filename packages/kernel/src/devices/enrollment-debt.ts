import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { audit } from "../identity/audit.js";

type Origin = { orgId: string; deviceId: string; machineId: string };

/** Only called under the device lock after verifying the original provider's exact
 * stopHostService receipt. A later credential can never prove the old host exited. */
export async function settleHostDebt(
  db: KernelSchemaDb,
  key: Origin & { placementId: string; service: string },
) {
  const { orgId, deviceId, machineId, placementId, service } = key;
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
