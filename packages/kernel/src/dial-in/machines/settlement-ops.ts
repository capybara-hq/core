import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DebtReceipt, DialInMachineFrame } from "@capybara-hq/plugin-sdk";
import { isDeviceBootId } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  completedDebt,
  confirmDebt,
  type DebtSnapshot,
  snapshotDebt,
} from "../../devices/debt-settlement.js";
import { audit } from "../../identity/audit.js";
import { sha256Hex } from "../../identity/hash.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import {
  settleLegacyOperations,
  snapshotLegacyOperations,
} from "../../sandbox/legacy-settlement.js";
import type { PermissionCeilingWrites } from "../../sandbox/permission-ceiling-writes.js";
import {
  assertDeviceSettled,
  finishLegacyHostDebt,
  snapshotLegacyHostDebt,
} from "../settlement.js";
import { liveCredentialQuery, lockDeviceOfMachine } from "./queries.js";
import type { MachineIdentity, SettlementSnapshot } from "./types.js";

/** Both sides of the exchange take the same locks. Never hold them across the wire. */
async function lockDebtConnection(
  db: KernelDb,
  ceilings: PermissionCeilingWrites,
  identity: MachineIdentity,
  credential: string,
  bootId: string,
  live: () => Promise<boolean>,
): Promise<void> {
  const { orgId, deviceId, machineId, accountId } = identity;
  const device = await lockDeviceOfMachine(db, machineId);
  if (
    !device ||
    device.org_id !== orgId ||
    device.id !== deviceId ||
    device.account_id !== accountId
  )
    throw new Error("Device enrollment changed");
  await ceilings.lock({ orgId, deviceId }, "device");
  await assertDeviceSettled(db.db, orgId, deviceId);
  await liveCredentialQuery(db, credential)
    .where("m.org_id", "=", orgId)
    .where("m.device_id", "=", deviceId)
    .where("m.account_id", "=", accountId)
    .where("m.id", "=", machineId)
    .where("m.boot_id", "=", bootId)
    .where("m.debt_commitment", "is not", null)
    .forShare()
    .executeTakeFirstOrThrow();
  if (!(await live())) throw new Error("Debt settlement lease lost");
}

export async function challengeDebtInTx(
  db: KernelDb,
  ceilings: PermissionCeilingWrites,
  identity: MachineIdentity,
  credential: string,
  original: string,
  currentBootId: string,
  maxFrameBytes: number,
  live: () => Promise<boolean>,
) {
  await lockDebtConnection(db, ceilings, identity, credential, currentBootId, live);
  const target = {
    orgId: identity.orgId,
    deviceId: identity.deviceId,
    accountId: identity.accountId,
    machineId: original,
    newMachineId: identity.machineId,
  };
  const completion = await completedDebt(db.db, target);
  if (completion) {
    if (!(await live())) throw new Error("Debt settlement lease lost");
    return completion;
  }
  const snapshot = await snapshotDebt(db.db, {
    ...target,
    currentBootId,
    maxFrameBytes,
    attempt: randomUUID(),
  });
  if (!(await live())) throw new Error("Debt settlement lease lost");
  return snapshot;
}

export async function acceptDebtInTx(
  db: KernelDb,
  ceilings: PermissionCeilingWrites,
  identity: MachineIdentity,
  credential: string,
  snapshot: DebtSnapshot,
  receipt: DebtReceipt,
  live: () => Promise<boolean>,
): Promise<boolean> {
  const { challenge } = snapshot;
  if (
    snapshot.orgId !== identity.orgId ||
    snapshot.deviceId !== identity.deviceId ||
    snapshot.accountId !== identity.accountId ||
    challenge.newMachineId !== identity.machineId ||
    challenge.machineId !== snapshot.machineId ||
    challenge.machineId === identity.machineId
  )
    throw new Error("Debt settlement enrollment changed");
  await lockDebtConnection(db, ceilings, identity, credential, challenge.currentBootId, live);
  const complete = await confirmDebt(db.db, snapshot, receipt);
  // A partial receipt commits its proven subset even when complete is false.
  if (!(await live())) throw new Error("Debt settlement lease lost");
  return complete;
}

/** Never hold locks across the machine round trip. The attempt is a server challenge. */
export async function settlementInTx(
  db: KernelDb,
  ceilings: PermissionCeilingWrites,
  identity: MachineIdentity,
  credential: string,
  attempt: string,
  live: () => Promise<boolean>,
  confirming: boolean,
): Promise<SettlementSnapshot | null> {
  const { orgId, deviceId, machineId, accountId } = identity;
  const device = await lockDeviceOfMachine(db, machineId);
  if (
    !device ||
    device.org_id !== orgId ||
    device.id !== deviceId ||
    device.account_id !== accountId
  )
    throw new Error("Device enrollment changed");
  await ceilings.lock({ orgId, deviceId }, "device");
  const rows = await db
    .selectFrom("device_machines")
    .select([
      "id",
      "account_id",
      "revoked_at",
      "credential_hash",
      "legacy_settlement_fence",
      "legacy_settlement_boot_id",
      "legacy_settlement_attempt",
    ])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .orderBy("id")
    .forUpdate()
    .execute();
  const current = rows.find((m) => m.id === machineId);
  if (
    rows.some(
      (m) => m.id !== machineId && (m.revoked_at === null || m.legacy_settlement_fence !== null),
    ) ||
    !current ||
    current.revoked_at !== null ||
    current.account_id !== accountId ||
    current.credential_hash !== sha256Hex(credential)
  )
    throw new Error("Original enrollment required");
  const fence = current.legacy_settlement_fence;
  if (!fence) return null;
  const bootId = current.legacy_settlement_boot_id;
  if (
    rows.length !== 1 ||
    !isDeviceBootId(bootId) ||
    (confirming && current.legacy_settlement_attempt !== attempt)
  )
    throw new Error("Ambiguous settlement provenance");
  await db
    .selectFrom("memberships as ms")
    .innerJoin("accounts as a", "a.id", "ms.account_id")
    .innerJoin("orgs as o", "o.id", "ms.org_id")
    .select("ms.account_id")
    .where("ms.org_id", "=", orgId)
    .where("ms.account_id", "=", accountId)
    .where("a.status", "=", "active")
    .where("o.deleted_at", "is", null)
    .forShare()
    .executeTakeFirstOrThrow();
  const operations = await snapshotLegacyOperations(db.db, orgId, deviceId);
  const hosts = await snapshotLegacyHostDebt(db.db, orgId, deviceId);
  if (!(await live())) throw new Error("Settlement lease lost");
  if (!confirming)
    await db
      .updateTable("device_machines")
      .set({ legacy_settlement_attempt: attempt })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("id", "=", machineId)
      .where("legacy_settlement_fence", "=", fence)
      .returning("id")
      .executeTakeFirstOrThrow();
  return { fence, operations, bootId, attempt, hosts };
}

export async function confirmSettlementInTx(
  db: KernelDb,
  ceilings: PermissionCeilingWrites,
  identity: MachineIdentity,
  credential: string,
  expected: SettlementSnapshot,
  live: () => Promise<boolean>,
  helloBoot: string,
  proof: Extract<DialInMachineFrame, { type: "settled"; ok: true }>,
): Promise<boolean> {
  const { orgId, deviceId, machineId } = identity;
  const current = await settlementInTx(
    db,
    ceilings,
    identity,
    credential,
    expected.attempt,
    live,
    true,
  );
  if (!current || !isDeepStrictEqual(current, expected))
    throw new Error("Settlement obligations changed");
  if (proof.challenge !== current.attempt || proof.fence !== current.fence)
    throw new Error("Settlement attempt changed");
  // Only a restart of the original machine settles v8 work: v8 recorded no containment, so a
  // descendant that left the session may outlive its leader unobserved on the same boot.
  if (
    helloBoot.toLowerCase() === current.bootId.toLowerCase() ||
    proof.bootId.toLowerCase() !== helloBoot.toLowerCase()
  )
    throw new Error("Boot proof does not match this connection");
  await settleLegacyOperations(db.db, orgId, deviceId, current.operations);
  await finishLegacyHostDebt(db.db, orgId, deviceId, current.hosts, "reboot");
  await db
    .updateTable("device_machines")
    .set({
      legacy_settlement_fence: null,
      legacy_settlement_boot_id: null,
      legacy_settlement_attempt: null,
    })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("id", "=", machineId)
    .where("revoked_at", "is", null)
    .where("legacy_settlement_fence", "=", current.fence)
    .where("legacy_settlement_attempt", "=", current.attempt)
    .returning("id")
    .executeTakeFirstOrThrow();
  await audit(db.db, {
    orgId,
    action: "device.legacy_work_stopped",
    target: deviceId,
    detail: {
      machineId,
      proof: proof.proof,
      complete: true,
      operations: current.operations.length,
      services: current.hosts.services.length,
      privateHosts: current.hosts.privateHosts.length,
    },
  });
  if (!(await live())) throw new Error("Settlement lease lost");
  return true;
}
