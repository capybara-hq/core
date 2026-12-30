import { sql } from "kysely";
import type { DeviceOwner } from "../../devices/owner-consent.js";
import type { OwnerLock } from "../../devices/owner-lock.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { assertInTransaction } from "../../infra/database/transaction-guard.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { PermissionAuthorityEpochStore } from "../../sandbox/permission-authority-epochs.js";
import type { PermissionConfigPublication } from "../../sandbox/permission-config-publication.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import { readRestartEnrollment } from "./enrollment.js";
import { readRestartWork } from "./work.js";

export interface RestartProjectionHost {
  db: KernelDb;
  orgs: Pick<OrgLock, "lock">;
  owners: Pick<OwnerLock, "lock">;
  publication: Pick<PermissionConfigPublication, "assertCurrent">;
  epochs: Pick<PermissionAuthorityEpochStore, "readLocked">;
}

async function lockRestartOwner(host: RestartProjectionHost, owner: DeviceOwner) {
  const { orgId, accountId } = owner;
  // Follow dial-in's org, membership, account order before OwnerLock rechecks
  // approvals.decide and locks the personal device, its authority and enrollments.
  await host.orgs.lock(orgId);
  const member = await host.db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .forShare()
    .executeTakeFirst();
  if (!member) return;
  const account = await host.db
    .selectFrom("accounts")
    .select("id")
    .where("id", "=", accountId)
    .where("status", "=", "active")
    .forShare()
    .executeTakeFirst();
  if (!account) return;
  const machines = await host.owners.lock(owner);
  const [machine] = machines;
  if (
    machines.length !== 1 ||
    !machine ||
    machine.account_id !== accountId ||
    machine.revoked_at !== null ||
    machine.legacy_settlement_fence !== null
  )
    return;
  return machine.id;
}

async function lockEnrollment(
  host: RestartProjectionHost,
  { orgId, accountId, deviceId }: DeviceOwner,
) {
  const db = host.db.db;
  assertInTransaction(db, "Restart projections");
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId) return;
  const owner = { orgId, accountId, deviceId };
  const machineId = await lockRestartOwner(host, owner);
  if (!machineId) return;
  const { device: deviceEpoch } = await host.epochs.readLocked({ orgId, deviceId });
  if (deviceEpoch === null) return;

  return { owner, machineId, deviceEpoch };
}

/** Explicit preparation only. Commit provisioning, then markRestartVisibility
 * in a fresh transaction. Only reserve after that transaction commits.
 * Source mutations require READ COMMITTED so late writers see this cursor.
 * This does not capture material or authorize any control. */
export async function provisionRestartCursor(host: RestartProjectionHost, target: DeviceOwner) {
  const locked = await lockEnrollment(host, target);
  if (!locked) return;
  const {
    owner: { orgId, deviceId, accountId },
    machineId,
  } = locked;
  await host.publication.assertCurrent();
  await host.db.db
    .insertInto("device_restart_cursors")
    .values({
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      machine_id: machineId,
      service: LOCAL_SERVICE,
    })
    .onConflict((oc) => oc.columns(["org_id", "machine_id", "service"]).doNothing())
    .execute();
  return machineId;
}

/**
 * Internal material only, never a proof or a start permission. The caller owns
 * the transaction and checks the session, extension grants, lease, saved scope,
 * exact work and database clock before acting. No passive page reads: readLocked
 * may initialize missing permission epochs, but never creates a restart cursor.
 */
export async function readLockedRestartProjection(
  host: RestartProjectionHost,
  target: DeviceOwner,
  requireVisibility = false,
) {
  const locked = await lockEnrollment(host, target);
  if (!locked) return;
  const { owner, machineId, deviceEpoch } = locked;
  const { orgId, deviceId, accountId } = owner;
  const db = host.db.db;
  const cursor = await db
    .selectFrom("device_restart_cursors")
    .select(["high_water", "authority_generation"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", accountId)
    .where("machine_id", "=", machineId)
    .where("service", "=", LOCAL_SERVICE)
    // A writer whose trigger could not see this cursor has to finish before
    // the first source read. Refuse even unrelated old writers and retry
    // outside the transaction. Never wait while holding owner locks.
    .$if(requireVisibility, (q) =>
      q.where(sql<boolean>`current_setting('transaction_isolation')='read committed'
      AND pg_snapshot_xmin(pg_current_snapshot())::text::bigint > writer_horizon`),
    )
    .forUpdate()
    .executeTakeFirst();
  if (!cursor) return;
  // A source writer may be holding a row and waiting on this cursor. Use
  // fresh statement snapshots after that wait, never lock those rows in reverse.
  await host.publication.assertCurrent();
  const enrollment = await readRestartEnrollment(db, owner);
  if (!enrollment || enrollment.machineId !== machineId) return;
  const work = await readRestartWork(db, { ...owner, ...enrollment });
  if (!work?.length) return;
  return {
    owner,
    enrollment,
    work,
    highWater: cursor.high_water,
    authorityGeneration: cursor.authority_generation,
    deviceEpoch,
  };
}
