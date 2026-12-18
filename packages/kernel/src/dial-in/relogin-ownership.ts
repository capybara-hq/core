import { type Selectable, sql } from "kysely";
import type { DeviceReloginTable, KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { assertInTransaction } from "../infra/database/transaction-guard.js";

/** The five approval fields. They exist only while a decision is pending. */
export const clearApproval = {
  account_id: null,
  session_id: null,
  provider: null,
  machine: null,
  expires_at: null,
} as const;

/** The retained decision cannot be attributed to its personal device and owner. */
export class UnverifiableDecision extends Error {
  constructor() {
    super("Cannot verify the ownership of a device replacement decision");
  }
}

export type OwnerDevice = {
  owner_kind: string;
  owner_account_id: string;
  provider: string | null;
  deleted_at: Date | null;
};
export type LockedDecision = Selectable<DeviceReloginTable> & { elapsed: boolean | null };

/**
 * An EXISTS over `capybara.device_relogin o` for a decision aliased `r`: another decision of
 * any org that names the same device or machines but another org or device.
 */
export const otherDecisionConflict = sql`EXISTS (SELECT FROM capybara.device_relogin o
  WHERE o.candidate_hash <> r.candidate_hash
    AND (o.device_id = r.device_id OR o.predecessor_id IN (r.predecessor_id, r.successor_id)
      OR o.successor_id IN (r.predecessor_id, r.successor_id))
    AND (o.org_id <> r.org_id OR o.device_id <> r.device_id))`;

/** Row locks and the decision transitions are meaningful only inside the caller's transaction. */
function assertTransaction(db: KernelSchemaDb): void {
  assertInTransaction(db, "Replacement decision helpers");
}

/**
 * Locks the device row, including a soft-deleted one. Writers that need eligibility take
 * the org row, membership and account first, and every caller takes this before any decision
 * or permission authority lock. Never lock a device while holding a decision lock.
 */
export async function lockDevice(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
): Promise<OwnerDevice | undefined> {
  assertTransaction(db);
  return db
    .selectFrom("devices")
    .select(["owner_kind", "owner_account_id", "provider", "deleted_at"])
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/** Locks and rereads one decision under its already locked device. */
export async function lockDecision(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  candidateHash: string,
): Promise<LockedDecision | undefined> {
  assertTransaction(db);
  return db
    .selectFrom("device_relogin")
    .selectAll()
    .select(sql<boolean | null>`expires_at <= clock_timestamp()`.as("elapsed"))
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("candidate_hash", "=", candidateHash)
    .forUpdate()
    .executeTakeFirst();
}

/**
 * Whether the locked personal device still supplies the decision's owner. Current eligibility
 * plays no part. Membership, sessions and machine history may disappear, but any survivor
 * must agree with the same org, device and owner.
 */
export async function verifyOwnership(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  device: OwnerDevice | undefined,
  decision: LockedDecision,
): Promise<boolean> {
  assertTransaction(db);
  if (device?.owner_kind !== "personal") return false;
  if (decision.org_id !== orgId || decision.device_id !== deviceId) return false;
  const owner = device.owner_account_id;
  if (decision.outcome === "pending" && decision.account_id !== owner) return false;
  const session = decision.session_id
    ? await db
        .selectFrom("sessions")
        .select("account_id")
        .where("id", "=", decision.session_id)
        .executeTakeFirst()
    : undefined;
  if (session && session.account_id !== owner) return false;
  const machineIds = [decision.predecessor_id, decision.successor_id].filter(
    (id): id is string => id !== null,
  );
  // org-filter: deployment-wide read finds a surviving machine that names another org.
  const machines = await asPlatform("verify device replacement machine links", () =>
    db
      .selectFrom("device_machines")
      .select(["org_id", "device_id", "account_id"])
      .where("id", "in", machineIds)
      .execute(),
  );
  if (
    !machines.every((m) => m.org_id === orgId && m.device_id === deviceId && m.account_id === owner)
  )
    return false;
  // org-filter: deployment-wide read finds a decision of another org naming the same links.
  const { rows } = await asPlatform("verify device replacement decision conflicts", () =>
    sql`SELECT FROM capybara.device_relogin r
      WHERE r.org_id = ${orgId} AND r.candidate_hash = ${decision.candidate_hash}
        AND ${otherDecisionConflict} LIMIT 1`.execute(db),
  );
  return rows.length === 0;
}

/**
 * Cancels one pending decision in the caller's transaction. Locks the personal device
 * (soft deletes included), then the decision, and verifies ownership before clearing the
 * approval. False for a verified earlier winner; unverifiable rows stay unchanged.
 */
export async function cancelPending(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  candidateHash: string,
): Promise<boolean> {
  assertTransaction(db);
  const device = await lockDevice(db, orgId, deviceId);
  const decision = await lockDecision(db, orgId, deviceId, candidateHash);
  if (!decision || !(await verifyOwnership(db, orgId, deviceId, device, decision)))
    throw new UnverifiableDecision();
  if (decision.outcome !== "pending") return false;
  await db
    .updateTable("device_relogin")
    .set({ ...clearApproval, outcome: "cancelled" })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("candidate_hash", "=", candidateHash)
    .where("outcome", "=", "pending")
    .returning("candidate_hash")
    .executeTakeFirstOrThrow();
  return true;
}

async function pendingOf(db: KernelSchemaDb, orgId: string, deviceIds: string[], elapsed = false) {
  if (deviceIds.length === 0) return [];
  return db
    .selectFrom("device_relogin")
    .select(["device_id", "candidate_hash"])
    .where("org_id", "=", orgId)
    .where("device_id", "in", deviceIds)
    .where("outcome", "=", "pending")
    .$if(elapsed, (q) => q.where("expires_at", "<=", sql<Date>`clock_timestamp()`))
    .orderBy("candidate_hash")
    .execute();
}

/**
 * Cancels every pending decision of the given devices in the caller's transaction:
 * devices locked in ascending id order, then decisions in ascending hash order. Call it
 * before the permission authority locks and before any ownership evidence is removed.
 */
export async function cancelDeviceProposals(
  db: KernelSchemaDb,
  orgId: string,
  deviceIds: readonly string[],
): Promise<void> {
  assertTransaction(db);
  const ids = [...new Set(deviceIds)].sort();
  for (const id of ids) await lockDevice(db, orgId, id);
  for (const row of await pendingOf(db, orgId, ids))
    await cancelPending(db, orgId, row.device_id, row.candidate_hash);
}

/** Cancels the device's pending decisions whose deadline has passed. Nothing runs on a timer. */
export async function cancelElapsed(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
): Promise<void> {
  assertTransaction(db);
  await lockDevice(db, orgId, deviceId);
  for (const row of await pendingOf(db, orgId, [deviceId], true))
    await cancelPending(db, orgId, row.device_id, row.candidate_hash);
}

/**
 * A device row is its decisions' ownership record. Recheck under the locked device before
 * removing it, including decisions of another org that name it.
 */
export async function reloginParentBlocker(
  db: KernelSchemaDb,
  deviceId: string,
): Promise<string | undefined> {
  // org-filter: deployment-wide read finds a decision of any org that names this device.
  const row = await asPlatform("check device replacement decisions before device removal", () =>
    db
      .selectFrom("device_relogin")
      .select("candidate_hash")
      .where("device_id", "=", deviceId)
      .limit(1)
      .executeTakeFirst(),
  );
  return row ? "device_relogin" : undefined;
}

/** A machine a decision names is ownership evidence. Keep it while the decision survives. */
export async function reloginMachineBlocker(
  db: KernelSchemaDb,
  machineId: string,
): Promise<string | undefined> {
  // org-filter: deployment-wide read finds a decision of any org that names this machine.
  const row = await asPlatform("check device replacement decisions before machine erasure", () =>
    db
      .selectFrom("device_relogin")
      .select("candidate_hash")
      .where((eb) =>
        eb.or([eb("predecessor_id", "=", machineId), eb("successor_id", "=", machineId)]),
      )
      .limit(1)
      .executeTakeFirst(),
  );
  return row ? "device_relogin" : undefined;
}
