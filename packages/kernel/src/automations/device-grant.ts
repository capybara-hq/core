import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { changeAuthority } from "../devices/grant-lifecycle.js";
import { audit } from "../identity/audit.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { invalidateServiceNetwork } from "../sandbox/service-network-jobs.js";
import type { ServiceNetworks } from "../sandbox/service-networks.js";

/** The caller holds the task row lock. Every policy writer, including a trial approval,
 * invalidates the same revision and stops work bound to its former delegation. */
export async function invalidateDeviceGrant(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add"> | undefined,
  networks: Pick<ServiceNetworks, "invalidate"> | undefined,
  orgId: string,
  taskId: string,
  actorAccountId: string | null,
) {
  const now = new Date();
  await db
    .updateTable("automations")
    .set((eb) => ({
      device_grant_revision: eb("device_grant_revision", "+", 1),
      updated_at: now,
    }))
    .where("org_id", "=", orgId)
    .where("id", "=", taskId)
    .execute();
  const revoked = await db
    .updateTable("device_delegations")
    .set((eb) => ({
      revoked_at: now,
      revoked_reason: "task_changed",
      revision: eb("revision", "+", 1),
    }))
    .where("org_id", "=", orgId)
    .where("task_id", "=", taskId)
    .where("revoked_at", "is", null)
    .returning(["id", "device_id", "revision", "scope"])
    .execute();
  for (const grant of revoked) {
    if (!outbox) throw new Error("Device grant invalidation is unavailable");
    await changeAuthority(db, outbox, orgId, "delegation", grant.id, "task_changed");
    if (networks) await networks.invalidate(orgId, grant.device_id);
    else await invalidateServiceNetwork(db, outbox, orgId, grant.device_id);
    await audit(db, {
      orgId,
      actorAccountId,
      action: "device.delegation_revoked",
      target: grant.id,
      detail: {
        taskId,
        deviceId: grant.device_id,
        revision: grant.revision,
        scope: grant.scope,
        reason: "task_changed",
      },
    });
  }
  return revoked.length > 0;
}
