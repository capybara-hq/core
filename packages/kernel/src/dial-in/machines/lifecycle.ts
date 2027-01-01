import { isDeepStrictEqual } from "node:util";
import {
  type ExtensionContext,
  type MachineConsent,
  parseMachineConsent,
} from "@capybara-hq/plugin-sdk";
import { isDeviceBootId } from "@capybara-hq/plugin-sdk/device-protocol";
import { sql } from "kysely";
import { wakeDeviceSends } from "../../conversations/external/service/send-wake.js";
import {
  latestMark,
  owedMarkMicros,
  oweHostServicesDelivery,
  oweHostServicesStopOnDevices,
} from "../../device-access/host-service-stop.js";
import { audit } from "../../identity/audit.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import { type HintPublisher, publishConversationState } from "../../invalidation/audiences.js";
import type { KernelLogger } from "../../log.js";
import type { PermissionCeilingWrites } from "../../sandbox/permission-ceiling-writes.js";
import type { ServiceNetworks } from "../../sandbox/service-networks.js";
import { deviceRevokedTopic } from "../keys.js";
import { recentMachineCutoff } from "../last-seen.js";
import type { MachineConsents } from "../machine-consent.js";
import type { DialInRelay } from "../relay.js";
import { revokeEnrollment } from "../revoke-enrollment.js";
import { assertDeviceSettled } from "../settlement.js";
import { lockDeviceOfMachine } from "./queries.js";
import {
  type ConnectProgramInfo,
  type MachineIdentity,
  type MachineInput,
  type MachineRevocationReason,
  type MachineRevokedMessage,
  revocationCause,
  sameMachine,
} from "./types.js";

export interface MachineLifecycleDeps {
  hints: HintPublisher | undefined;
  networks: ServiceNetworks;
  db: KernelDb;
  relay: Pick<DialInRelay, "stop">;
  bus: ExtensionContext["bus"];
  log: Pick<KernelLogger, "warn">;
  ceilings: PermissionCeilingWrites;
  outbox: Pick<OutboxService, "add">;
  consents: Pick<MachineConsents, "record">;
}

/**
 * Ruling R23: the new machine may serve the device from another directory or mode (other
 * roots), and a login recreates a directory that was lost (ruling R24). So the instance row
 * forgets its instance (status `none`, no handle) and its files count as there again; the next
 * use creates a fresh instance on the machine (with its roots: a new `device_paths` event
 * follows). The fence moves on, so a lifecycle holder of the old instance fails its next write.
 * The reset count (`fs_resets`) moves on when the files the next instance sees are not the old
 * ones, so conversations that used the old files are told their files were reset, not that they
 * were kept: lost files come back as an empty directory, and another machine (`moved`: name, OS
 * or arch differ from the device's previous machine) has other files. Another directory on
 * the same machine is known only to the provider (from the new machine's first hello).
 */
async function resetDeviceInstance(db: KernelDb, orgId: string, deviceId: string, moved: boolean) {
  await db
    .updateTable("device_instances")
    .set((eb) => ({
      status: "none",
      handle: null,
      fs_status: sql<"none" | "ready">`CASE WHEN fs_handle IS NULL THEN 'none' ELSE 'ready' END`,
      running_since: null,
      suspended_at: null,
      destroyed_at: sql<Date>`now()`,
      generation: eb("generation", "+", 1),
      fs_resets: moved
        ? sql<number>`fs_resets + 1`
        : sql<number>`CASE WHEN fs_status = 'lost' THEN fs_resets + 1 ELSE fs_resets END`,
    }))
    .where("device_id", "=", deviceId)
    .where("org_id", "=", orgId)
    .execute();
}

export async function installMachineInTx(
  deps: MachineLifecycleDeps,
  input: MachineInput,
  credentialHash: string,
  predecessorId?: string,
): Promise<string> {
  // the machine the device was last served from (revoked or not)
  const prev = await deps.db
    .selectFrom("device_machines")
    .select(["name", "os", "arch"])
    .where("device_id", "=", input.deviceId)
    .where("org_id", "=", input.orgId)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  // another machine has other files (maintainer decision 2026-11-08)
  const moved = prev !== undefined && !sameMachine(prev, input);
  // no stop frame: it would wait on the list and could reach the replacement machine instead
  const revoked = await revokeActiveInTx(deps, input.deviceId, "replaced", predecessorId);
  if (predecessorId !== undefined && revoked !== predecessorId)
    throw new Error("The expected device enrollment was not revoked");
  await resetDeviceInstance(deps.db, input.orgId, input.deviceId, moved);
  const row = await deps.db
    .insertInto("device_machines")
    .values({
      org_id: input.orgId,
      device_id: input.deviceId,
      account_id: input.accountId,
      credential_hash: credentialHash,
      name: input.name,
      os: input.os,
      arch: input.arch,
      program_version: input.programVersion,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

export async function oweConnectedReductionsInTx(
  db: KernelDb,
  outbox: Pick<OutboxService, "add">,
  { orgId, deviceId, machineId, accountId }: MachineIdentity,
  epoch: string,
  connectionId: string,
): Promise<void> {
  const row = await db
    .selectFrom("device_machines")
    .select(["consent", "pending_ceiling_reductions"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("id", "=", machineId)
    .where("account_id", "=", accountId)
    .where("revoked_at", "is", null)
    .where("legacy_settlement_fence", "is", null)
    .where(sql<boolean>`jsonb_array_length(pending_ceiling_reductions)>0`)
    .forUpdate()
    .executeTakeFirst();
  if (!row) return;
  if (parseMachineConsent(row.consent).epoch !== epoch)
    throw new Error("Enrollment changed before reduction delivery");
  for (const { lower, expected } of row.pending_ceiling_reductions) {
    const { revision } = parseMachineConsent(expected);
    if (expected.epoch !== epoch || lower.epoch !== epoch || lower.revision !== revision)
      throw new Error("Invalid pending reduction");
    await outbox.add({
      orgId,
      queue: "cap-kernel-maintenance",
      name: "device-lower-ceiling",
      jobId: `device-lower-ceiling-${machineId}-${revision}-${connectionId}`,
      data: { orgId, deviceId, machineId, epoch, revision },
    });
  }
}

// org-filter: machineId is the connection's authenticated machine credential, not caller input
export async function recordConnectInTx(
  deps: MachineLifecycleDeps,
  machineId: string,
  program: ConnectProgramInfo,
  consent?: MachineConsent,
): Promise<boolean> {
  const identity = await lockDeviceOfMachine(deps.db, machineId);
  if (identity === undefined) throw new Error("Inactive enrollment");
  await deps.ceilings.lock({ orgId: identity.org_id, deviceId: identity.id }, "device");
  await assertDeviceSettled(deps.db.db, identity.org_id, identity.id);
  // the consent first: it takes the device's authority lock, which comes before the machine's
  // row lock (revokeActive and the sign-out take them in that order)
  if (consent !== undefined) await deps.consents.record(machineId, consent);
  // Lock the previous heartbeat before refreshing it. A touch can precede
  // the first hello of a new or replacement enrollment.
  const report = await deps.db
    .selectFrom("device_machines")
    .select([
      "consent",
      "pending_ceiling_reductions",
      sql<boolean>`last_seen_at IS NULL OR last_seen_at < ${recentMachineCutoff}
        OR (program_run_id IS NULL AND ${program.runId !== undefined})`.as("needsRefresh"),
    ])
    .where("org_id", "=", identity.org_id)
    .where("id", "=", machineId)
    .where("revoked_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!report) throw new Error("Inactive enrollment");
  if (
    consent !== undefined &&
    (parseMachineConsent(report.consent).epoch !== consent.epoch ||
      (!report.pending_ceiling_reductions.length && !isDeepStrictEqual(report.consent, consent)))
  )
    throw new Error("Stale enrollment report");
  const machine = await deps.db
    .updateTable("device_machines")
    .set({
      ...(program.runId !== undefined && { program_run_id: program.runId }),
      // Only the first connection can bind a key. A keyless enrollment may
      // reconnect (including a legacy upgrade), but must re-enroll to pin one.
      // Every accepted hello sets program_run_id here. Traffic can set last_seen_at earlier.
      debt_commitment: sql<string | null>`CASE
        WHEN debt_commitment IS NULL AND program_run_id IS NULL AND NOT debt_key_unavailable
        THEN ${program.debtCommitment ?? null}::text ELSE debt_commitment END`,
      // A lost continuity key never invalidates the login credential. Once lost, require
      // a new enrollment for automatic settlement and keep the original verifier intact.
      debt_key_unavailable: sql<boolean>`debt_key_unavailable OR
        ${program.debtCommitment ?? null}::text IS NULL OR
        ((program_run_id IS NOT NULL OR debt_commitment IS NOT NULL)
         AND debt_commitment IS DISTINCT FROM ${program.debtCommitment ?? null}::text)`,
      program_version: program.version,
      host_containment: program.containment ?? null,
      os: program.os,
      arch: program.arch,
      boot_id:
        program.bootId !== undefined && isDeviceBootId(program.bootId) ? program.bootId : null,
      last_seen_at: sql<Date>`now()`,
    })
    .where("id", "=", machineId)
    .where("revoked_at", "is", null)
    .returning(["org_id", "device_id", "account_id", "debt_key_unavailable"])
    .executeTakeFirst();
  if (machine === undefined) throw new Error("Inactive enrollment");
  await deps.networks.invalidate(machine.org_id, machine.device_id);
  // a machine connected with its credential ends the device's logged-out state (a sign-in
  // confirmed on the web whose credential never reached a program leaves it)
  const cleared = await deps.db
    .updateTable("devices")
    .set({ logged_out_at: null })
    .where("id", "=", machine.device_id)
    .where("org_id", "=", machine.org_id)
    .where("logged_out_at", "is not", null)
    .executeTakeFirst();
  await wakeDeviceSends(deps.db, deps.outbox, machine.org_id, machine.device_id, "hello");
  if (deps.hints && (report.needsRefresh || cleared.numUpdatedRows > 0n))
    publishConversationState(deps.hints, machine.account_id);
  const owed = await deps.db
    .selectFrom("device_host_services")
    .select(owedMarkMicros.as("mark"))
    .where("org_id", "=", machine.org_id)
    .where("device_id", "=", machine.device_id)
    .where("stop_owed_at", "is not", null)
    .execute();
  // under the latest mark: reconnects with nothing newly owed stay one delivery
  const mark = latestMark(owed);
  if (mark !== null)
    await oweHostServicesDelivery(
      deps.outbox,
      { orgId: machine.org_id, deviceId: machine.device_id },
      mark,
    );
  return !machine.debt_key_unavailable;
}

// org-filter: deviceId is a device the caller already checked in its org (issue's sign-in
// confirmation, the device's deletion); the device row supplies the org for the locks
export async function revokeActiveInTx(
  deps: MachineLifecycleDeps,
  deviceId: string,
  reason: MachineRevocationReason,
  expectedId?: string,
): Promise<string | null> {
  const device = await deps.db
    .selectFrom("devices")
    .select("org_id")
    .where("id", "=", deviceId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  await deps.ceilings.lock({ orgId: device.org_id, deviceId }, "device");
  const scope = { orgId: device.org_id, deviceId };
  const machineId = await revokeEnrollment(
    deps.db.db,
    deps.outbox,
    expectedId === undefined ? scope : { ...scope, machineId: expectedId },
    revocationCause(reason),
    async () => {
      await deps.ceilings.publishLocked(scope, "device", true, true);
      await deps.networks.invalidate(device.org_id, deviceId);
    },
  );
  if (!machineId) return null;
  afterCommit(() => disconnectMachine(deps, deviceId, machineId, reason));
  return machineId;
}

// org-filter: machineId was issued by this sign-in flow (DialInAuth.abandon), not caller input
export async function revokeMachineInTx(
  deps: MachineLifecycleDeps,
  machineId: string,
): Promise<boolean> {
  const machine = await deps.db
    .selectFrom("device_machines")
    .select(["org_id", "device_id"])
    .where("id", "=", machineId)
    .executeTakeFirst();
  if (!machine) return false;
  await deps.db
    .selectFrom("devices")
    .select("id")
    .where("org_id", "=", machine.org_id)
    .where("id", "=", machine.device_id)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  await deps.ceilings.lock({ orgId: machine.org_id, deviceId: machine.device_id }, "device");
  const deviceId = machine.device_id;
  const scope = { orgId: machine.org_id, deviceId };
  if (
    !(await revokeEnrollment(deps.db.db, deps.outbox, { ...scope, machineId }, "logout", () =>
      deps.ceilings.publishLocked(scope, "device", true, true),
    ))
  )
    return false;
  await deps.networks.invalidate(machine.org_id, deviceId);
  afterCommit(() => disconnectMachine(deps, deviceId, machineId, "revoked", { stop: false }));
  return true;
}

export async function logOutInTx(
  deps: MachineLifecycleDeps,
  machine: {
    machineId: string;
    orgId: string;
    deviceId: string;
    accountId: string;
  },
  revokedBy?: string,
): Promise<boolean> {
  const { orgId, deviceId, machineId } = machine;
  if (!(await lockDeviceOfMachine(deps.db, machineId))) return false;
  await deps.ceilings.lock({ orgId, deviceId }, "device");
  if (
    !(await revokeEnrollment(deps.db.db, deps.outbox, machine, "logout", () =>
      deps.ceilings.publishLocked({ orgId, deviceId }, "device", true, true),
    ))
  )
    return false;
  await deps.db
    .updateTable("devices")
    .set({ logged_out_at: sql<Date>`now()` })
    .where("id", "=", deviceId)
    .where("org_id", "=", orgId)
    .execute();
  if (deps.hints) publishConversationState(deps.hints, machine.accountId);
  await deps.networks.invalidate(orgId, deviceId);
  await oweHostServicesStopOnDevices(deps.db.db, deps.outbox, { orgId, deviceIds: [deviceId] });
  await audit(deps.db.db, {
    actorAccountId: revokedBy ?? machine.accountId,
    orgId,
    action: "device.machine_revoked",
    target: deviceId,
    detail: { machineId, reason: revokedBy ? "revoked" : "logged_out" },
  });
  afterCommit(() =>
    disconnectMachine(deps, deviceId, machineId, "revoked", { stop: revokedBy !== undefined }),
  );
  return true;
}

/**
 * After a revocation commits: `stop` is queued only while a replica holds the connection (an
 * offline machine must not find it on the list later), then the revocation is published.
 * Failures are logged; the revocation itself stands.
 */
async function disconnectMachine(
  deps: Pick<MachineLifecycleDeps, "relay" | "bus" | "log">,
  deviceId: string,
  machineId: string,
  reason: MachineRevocationReason,
  opts: { stop?: boolean } = {},
): Promise<void> {
  try {
    // fenced to this machine; queued only while a replica holds its connection
    if (reason !== "replaced" && opts.stop !== false)
      await deps.relay.stop(deviceId, "stop", { machineId });
  } catch (err) {
    deps.log.warn("could not tell a revoked machine to stop", { deviceId, machineId, err });
  }
  try {
    const message: MachineRevokedMessage = { machineId, reason };
    await deps.bus.publish(deviceRevokedTopic(deviceId), message);
  } catch (err) {
    deps.log.warn("could not publish a machine revocation", { deviceId, machineId, err });
  }
}
