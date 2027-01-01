import { sql } from "kysely";
import { oweHostServicesStopOnDevices } from "../../device-access/host-service-stop.js";
import { revokeSiteGrantsOfDevice } from "../../device-access/site-grants.js";
import { reloginMachineBlocker } from "../../dial-in/relogin-ownership.js";
import { eraseHistoricalRestartBatch } from "../../erasure/restart-history.js";
import { audit } from "../../identity/audit.js";
import { publishConversationState } from "../../invalidation/audiences.js";
import { roleAtLeast } from "../../orgs/roles.js";
import { oweDeviceDestroy } from "../../sandbox/jobs.js";
import { revokeLoopbackGrantsOfDevice } from "../../sandbox/loopback-grant-records.js";
import { servesDialIn } from "../../sandbox/providers.js";
import { deviceNotFound } from "../errors.js";
import { cancelProposalsOrRefuse } from "./helpers.js";
import type { DevicesHost } from "./host.js";
import { lockOwn } from "./locks.js";

/** The prelude of `remove`: the membership, the device row, the device's write lock. */
export async function lockRemovalSubject(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
): Promise<void> {
  await lockOwn(host, orgId, accountId, id);
  await host.ceilings.lock({ orgId, deviceId: id }, "device");
}

async function retireLocked(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
): Promise<void> {
  await cancelProposalsOrRefuse(host.db, orgId, [id]);
  await host.ceilings.lock({ orgId, deviceId: id }, "device");
  await host.ceilings.publishLocked({ orgId, deviceId: id }, "device", true, true);
  await host.db
    .updateTable("devices")
    .set({ deleted_at: sql<Date>`now()`, updated_at: sql<Date>`now()`, files_destroyed_at: null })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .execute();
  await host.db
    .deleteFrom("device_defaults")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("device_id", "=", id)
    .execute();
  publishConversationState(host.hints, accountId);
  await host.machines.revokeActive(id, "deleted");
  // Its loopback port grants end with it (browser loopback port grants design §4).
  await revokeLoopbackGrantsOfDevice(host.db, host.outbox, { orgId, deviceId: id });
  await revokeSiteGrantsOfDevice(host.db, { orgId, deviceId: id });
  // Its host services end with it (local agents spec, call 5): a removal and an erasure alike.
  await oweHostServicesStopOnDevices(host.db, host.outbox, { orgId, deviceIds: [id] });
  await oweDeviceDestroy(host.outbox, id, orgId);
}

export async function removeDeviceIn(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
  actorTokenId: string | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<void> {
  // Held since the prelude (the row and the lock are the same; naming them again re-checks).
  const before = await lockOwn(host, orgId, accountId, id);
  await retireLocked(host, orgId, accountId, id);
  await audit(host.db, {
    actorAccountId: accountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "device.deleted",
    target: id,
    detail: { name: before.name, isDefault: before.is_default, ...auditDetail },
  });
}

/**
 * The erasure worker already holds the request and org fence. Former members have no
 * membership to lock, so verify the disabled account and ownership on the locked row.
 */
export async function retireForErasure(
  host: DevicesHost,
  orgId: string,
  accountId: string,
  id: string,
): Promise<void> {
  await host.db
    .selectFrom("devices as d")
    .innerJoin("accounts as a", "a.id", "d.owner_account_id")
    .select("d.id")
    .where("d.id", "=", id)
    .where("d.org_id", "=", orgId)
    .where("d.owner_kind", "=", "personal")
    .where("d.owner_account_id", "=", accountId)
    .where("d.deleted_at", "is", null)
    .where("a.status", "=", "disabled")
    .where("a.erasure_requested", "=", true)
    .forUpdate("d")
    .executeTakeFirstOrThrow();
  await retireLocked(host, orgId, accountId, id);
}

/** A stale action targets the old enrollment even if the same device has signed in again. */
export async function signOutMachine(
  host: DevicesHost,
  orgId: string,
  actorId: string,
  deviceId: string,
  machineId: string,
): Promise<void> {
  const member = await host.db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", orgId)
    .where("account_id", "=", actorId)
    .forShare()
    .executeTakeFirst();
  if (!member) throw deviceNotFound();
  const machine = await host.db
    .selectFrom("device_machines as m")
    .innerJoin("devices as d", "d.id", "m.device_id")
    .select(["m.account_id", "m.revoked_at"])
    .where("m.org_id", "=", orgId)
    .where("d.org_id", "=", orgId)
    .where("m.id", "=", machineId)
    .where("m.device_id", "=", deviceId)
    .where("d.owner_kind", "=", "personal")
    .whereRef("d.owner_account_id", "=", "m.account_id")
    .where("d.deleted_at", "is", null)
    .forNoKeyUpdate("d")
    .executeTakeFirst();
  if (!machine || (machine.account_id !== actorId && !roleAtLeast(member.role, "admin"))) {
    throw deviceNotFound();
  }
  if (!machine.revoked_at) {
    await host.machines.logOut(
      { orgId, deviceId, machineId, accountId: machine.account_id },
      actorId,
    );
  }
}

/** Close one remaining enrollment under the deleted org's recovery fence. */
export async function revokeOrgMachine(host: DevicesHost, orgId: string): Promise<boolean> {
  const machine = await host.db
    .selectFrom("device_machines as m")
    .innerJoin("devices as d", "d.id", "m.device_id")
    .innerJoin("orgs as o", "o.id", "d.org_id")
    .select("m.device_id")
    .where("m.org_id", "=", orgId)
    .where("d.org_id", "=", orgId)
    .where("o.deleted_at", "is not", null)
    .where("m.revoked_at", "is", null)
    .orderBy("m.id")
    .limit(1)
    .forUpdate("d")
    .executeTakeFirst();
  if (!machine) return false;
  await host.machines.revokeActive(machine.device_id, "deleted");
  return true;
}

/**
 * A historical enrollment may name the erased account on a different owner's device.
 * Revoke that credential by machine id without stopping or removing the surviving device.
 */
export async function eraseHistoricalMachine(
  host: DevicesHost,
  orgId: string,
  accountId: string,
): Promise<boolean | { blocked: string }> {
  const machine = await host.db
    .selectFrom("device_machines as m")
    .innerJoin("devices as d", "d.id", "m.device_id")
    .innerJoin("accounts as a", "a.id", "m.account_id")
    .select(["m.id", "m.revoked_at"])
    .where("m.org_id", "=", orgId)
    .where("d.org_id", "=", orgId)
    .where("a.id", "=", accountId)
    .where("a.status", "=", "disabled")
    .where("a.erasure_requested", "=", true)
    .where("d.owner_account_id", "!=", accountId)
    .where("m.legacy_settlement_fence", "is", null)
    .orderBy("m.id")
    .limit(1)
    .forUpdate("d")
    .executeTakeFirst();
  if (!machine) return false;
  if (!machine.revoked_at) {
    await host.machines.revokeMachine(machine.id);
  } else {
    // Only deleting the row loses ownership evidence: a replacement decision naming this
    // machine keeps it. Revoking the active credential above stays possible.
    const decision = await reloginMachineBlocker(host.db, machine.id);
    if (decision) return { blocked: decision };
    const restart = await eraseHistoricalRestartBatch(host.db, orgId, accountId, machine.id);
    if (restart) return restart;
    await host.db
      .deleteFrom("device_machines")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("id", "=", machine.id)
      .where("revoked_at", "is not", null)
      .execute();
  }
  return true;
}

/**
 * Recreate only the deterministic destruction intent when there are no handles to use.
 * A device with an unknown historical provider needs independent reconciliation.
 */
export async function oweErasureVerification(
  host: DevicesHost,
  orgId: string,
  id: string,
): Promise<string | undefined> {
  const device = await host.db
    .selectFrom("devices as d")
    .innerJoin("orgs as o", "o.id", "d.org_id")
    .select(["d.provider", "d.demoted_from_provider"])
    .where("d.id", "=", id)
    .where("d.org_id", "=", orgId)
    .where("d.files_destroyed_at", "is", null)
    .where((eb) => eb.or([eb("d.deleted_at", "is not", null), eb("o.deleted_at", "is not", null)]))
    .forUpdate("d")
    .executeTakeFirstOrThrow();
  const provider = host.providers.forDevice(device.provider);
  if (!provider || device.demoted_from_provider) return "device-provider-unavailable";
  if (servesDialIn(provider)) return "device-local-destruction-unverified";
  await host.db
    .insertInto("device_instances")
    .values({ device_id: id, org_id: orgId, provider: provider.plugin, status: "creating" })
    .onConflict((conflict) => conflict.column("device_id").doNothing())
    .execute();
  await oweDeviceDestroy(host.outbox, id, orgId);
  return undefined;
}
