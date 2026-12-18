import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type DebtReceipt,
  type DialInMachineFrame,
  type ExtensionContext,
  type MachineConsent,
  parseMachineConsent,
} from "@capybara-hq/plugin-sdk";
import { isDeviceBootId } from "@capybara-hq/plugin-sdk/device-protocol";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import {
  latestMark,
  owedMarkMicros,
  oweHostServicesDelivery,
  oweHostServicesStopOnDevice,
  oweHostServicesStopOnDevices,
} from "../device-access/host-service-stop.js";
import {
  completedDebt,
  confirmDebt,
  type DebtSnapshot,
  snapshotDebt,
} from "../devices/debt-settlement.js";
import { audit } from "../identity/audit.js";
import { sha256Hex } from "../identity/hash.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { settleLegacyOperations, snapshotLegacyOperations } from "../sandbox/legacy-settlement.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { oweConnectedStops } from "./connected-stops.js";
import { type DispatchTarget, dispatchPair } from "./envelope.js";
import { deviceRevokedTopic } from "./keys.js";
import { MachineConsents } from "./machine-consent.js";
import { DialInRelay } from "./relay.js";
import { revokeEnrollment } from "./revoke-enrollment.js";
import {
  assertDeviceSettled,
  finishLegacyHostDebt,
  type LegacyHostDebt,
  snapshotLegacyHostDebt,
} from "./settlement.js";

export interface SettlementSnapshot {
  fence: string;
  bootId: string;
  attempt: string;
  operations: string[];
  hosts: LegacyHostDebt;
}

/** The machine credential's prefix (`cap_dev_` plus 32 random bytes, base64url). */
export const MACHINE_CREDENTIAL_PREFIX = "cap_dev_";
export const CREDENTIAL_RE = /^cap_dev_[A-Za-z0-9_-]{43}$/;

/**
 * Why a machine was revoked, for the machine and for the provider (`onClose`): `revoked`
 * (signed out, or a sign-in whose credential never reached its program) or `deleted`
 * (its device was deleted), both told to stop first; `replaced` (the device signed in from
 * another machine): no stop, which could reach the replacement instead, and its connection
 * closes as replaced (4002).
 */
export type MachineRevocationReason = "revoked" | "deleted" | "replaced";

/** The payload of `device.revoked.<deviceId>`. */
export interface MachineRevokedMessage {
  machineId: string;
  reason: MachineRevocationReason;
}

/** What a machine credential stands for. */
export interface MachineIdentity {
  machineId: string;
  orgId: string;
  deviceId: string;
  accountId: string;
}

/** The machine connected to a device (its unrevoked row). */
export interface ActiveMachine {
  id: string;
  orgId: string;
  accountId: string;
  name: string;
  os: string;
  arch: string;
  programVersion: string | null;
  lastSeenAt: Date | null;
  createdAt: Date;
}

interface MachineInput {
  orgId: string;
  deviceId: string;
  accountId: string;
  name: string;
  os: string;
  arch: string;
  programVersion: string;
}

/**
 * Connected machines and their credentials (environments spec §13.2). One active machine per
 * dial-in device: issuing a credential revokes the device's previous machine. A
 * credential is `cap_dev_` plus 32 random bytes; only its sha256 is stored. It is accepted only
 * by the device connection route ({@link authenticate}), never by `/api`: it is no `Principal`.
 *
 * A revoked machine is told so after the commit: a `stop` relayed while a replica holds its
 * connection (fire-and-forget, ruling R14) and `device.revoked.<deviceId>` published with
 * {@link MachineRevokedMessage}, so the holder closes that machine's connection (and tells the
 * provider why).
 */
@Injectable()
export class DialInMachines {
  constructor(
    @Inject(ServiceNetworks) private readonly networks: ServiceNetworks,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(DialInRelay) private readonly relay: Pick<DialInRelay, "stop">,
    @Inject(KERNEL_BUS) private readonly bus: ExtensionContext["bus"],
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    /** The delivery of host service stops owed to a machine that connects again. */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    /** The consent a hello reports ({@link recordConnect}). */
    @Inject(MachineConsents) private readonly consents: Pick<MachineConsents, "record">,
  ) {}

  /**
   * A new machine for the device and its credential (returned once). Revokes the
   * device's active machine first. Joins the caller's transaction (the device confirmation),
   * which has already checked the device is the person's own live dial-in device.
   */
  @Transactional()
  async issue(input: MachineInput): Promise<{ machineId: string; credential: string }> {
    const credential = MACHINE_CREDENTIAL_PREFIX + randomBytes(32).toString("base64url");
    const machineId = await this.install(input, sha256Hex(credential));
    return { machineId, credential };
  }

  /**
   * Activates a staged credential in the decision transaction. Revokes exactly the expected
   * predecessor; any other active machine, none or zero revoked rows abort before insertion.
   */
  @Transactional({ propagation: "mandatory" })
  async replace(
    input: MachineInput,
    credentialHash: string,
    predecessorId: string,
  ): Promise<string> {
    return this.install(input, credentialHash, predecessorId);
  }

  private async install(
    input: MachineInput,
    credentialHash: string,
    predecessorId?: string,
  ): Promise<string> {
    // the machine the device was last served from (revoked or not)
    const prev = await this.db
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
    const revoked = await this.revokeActive(input.deviceId, "replaced", predecessorId);
    if (predecessorId !== undefined && revoked !== predecessorId)
      throw new Error("The expected device enrollment was not revoked");
    await this.resetInstance(input.orgId, input.deviceId, moved);
    const row = await this.db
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
  private async resetInstance(orgId: string, deviceId: string, moved: boolean): Promise<void> {
    await this.db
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

  /**
   * Who a machine credential stands for, or null: the machine is not revoked, its device is
   * live, the org is not deleted (ruling R12), and the person is an active account still a member
   * of the org. Read live on every call (a connection re-checks it as it sees fit). Whether the
   * device's provider takes its machines now (it declares the dial-in channel and is on in the
   * org) is the connection's next check (`DialInHandlers.forDevice`).
   */
  async authenticate(credential: string): Promise<MachineIdentity | null> {
    if (!CREDENTIAL_RE.test(credential)) return null;
    const row = await this.liveCredential(credential).executeTakeFirst();
    return row
      ? {
          machineId: row.id,
          orgId: row.org_id,
          deviceId: row.device_id,
          accountId: row.account_id,
        }
      : null;
  }

  private liveCredential(credential: string) {
    return this.db
      .selectFrom("device_machines as m")
      .innerJoin("devices as e", "e.id", "m.device_id")
      .innerJoin("orgs as o", "o.id", "m.org_id")
      .innerJoin("memberships as ms", (j) =>
        j.onRef("ms.org_id", "=", "m.org_id").onRef("ms.account_id", "=", "m.account_id"),
      )
      .innerJoin("accounts as a", "a.id", "m.account_id")
      .select(["m.id", "m.org_id", "m.device_id", "m.account_id"])
      .where("m.credential_hash", "=", sha256Hex(credential))
      .where("m.revoked_at", "is", null)
      .whereRef("e.org_id", "=", "m.org_id")
      .where("e.owner_kind", "=", "personal")
      .whereRef("e.owner_account_id", "=", "m.account_id")
      .where("e.deleted_at", "is", null)
      .where("o.deleted_at", "is", null)
      .where("a.status", "=", "active");
  }

  /** Both sides of the exchange take the same locks. Never hold them across the wire. */
  private async lockDebtConnection(
    identity: MachineIdentity,
    credential: string,
    bootId: string,
    live: () => Promise<boolean>,
  ) {
    const { orgId, deviceId, machineId, accountId } = identity;
    const device = await this.lockDeviceOf(machineId);
    if (
      !device ||
      device.org_id !== orgId ||
      device.id !== deviceId ||
      device.account_id !== accountId
    )
      throw new Error("Device enrollment changed");
    await this.ceilings.lock({ orgId, deviceId }, "device");
    await assertDeviceSettled(this.db.db, orgId, deviceId);
    await this.liveCredential(credential)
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

  @Transactional()
  async challengeDebt(
    identity: MachineIdentity,
    credential: string,
    original: string,
    currentBootId: string,
    maxFrameBytes: number,
    live: () => Promise<boolean>,
  ) {
    await this.lockDebtConnection(identity, credential, currentBootId, live);
    const target = {
      orgId: identity.orgId,
      deviceId: identity.deviceId,
      accountId: identity.accountId,
      machineId: original,
      newMachineId: identity.machineId,
    };
    const completion = await completedDebt(this.db.db, target);
    if (completion) {
      if (!(await live())) throw new Error("Debt settlement lease lost");
      return completion;
    }
    const snapshot = await snapshotDebt(this.db.db, {
      ...target,
      currentBootId,
      maxFrameBytes,
      attempt: randomUUID(),
    });
    if (!(await live())) throw new Error("Debt settlement lease lost");
    return snapshot;
  }

  @Transactional()
  async acceptDebt(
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
    await this.lockDebtConnection(identity, credential, challenge.currentBootId, live);
    const complete = await confirmDebt(this.db.db, snapshot, receipt);
    // A partial receipt commits its proven subset even when complete is false.
    if (!(await live())) throw new Error("Debt settlement lease lost");
    return complete;
  }

  /** Never hold locks across the machine round trip. The attempt is a server challenge. */
  @Transactional()
  async settlement(
    identity: MachineIdentity,
    credential: string,
    attempt: string,
    live: () => Promise<boolean>,
    confirming = false,
  ): Promise<SettlementSnapshot | null> {
    const { orgId, deviceId, machineId, accountId } = identity;
    const device = await this.lockDeviceOf(machineId);
    if (
      !device ||
      device.org_id !== orgId ||
      device.id !== deviceId ||
      device.account_id !== accountId
    )
      throw new Error("Device enrollment changed");
    await this.ceilings.lock({ orgId, deviceId }, "device");
    const rows = await this.db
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
    await this.db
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
    const operations = await snapshotLegacyOperations(this.db.db, orgId, deviceId);
    const hosts = await snapshotLegacyHostDebt(this.db.db, orgId, deviceId);
    if (!(await live())) throw new Error("Settlement lease lost");
    if (!confirming)
      await this.db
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

  @Transactional()
  async confirmSettlement(
    identity: MachineIdentity,
    credential: string,
    expected: SettlementSnapshot,
    live: () => Promise<boolean>,
    helloBoot: string,
    proof: Extract<DialInMachineFrame, { type: "settled"; ok: true }>,
  ): Promise<boolean> {
    const { orgId, deviceId, machineId } = identity;
    const current = await this.settlement(identity, credential, expected.attempt, live, true);
    if (!current || !isDeepStrictEqual(current, expected))
      throw new Error("Settlement obligations changed");
    if (proof.challenge !== current.attempt || proof.fence !== current.fence)
      throw new Error("Settlement attempt changed");
    const reboot = helloBoot.toLowerCase() !== current.bootId.toLowerCase();
    if (
      proof.proof === "reboot"
        ? !reboot || proof.bootId.toLowerCase() !== helloBoot.toLowerCase()
        : reboot
    )
      throw new Error("Boot proof does not match this connection");

    // v8 has no immutable placement or durable host queue proof on the same boot.
    const proven = proof.proof === "sameBoot" ? proof.operationIds : current.operations;
    await settleLegacyOperations(this.db.db, orgId, deviceId, current.operations, proven);
    if (reboot) await finishLegacyHostDebt(this.db.db, orgId, deviceId, current.hosts, "reboot");
    const complete =
      reboot ||
      (proven.length === current.operations.length &&
        !current.hosts.services.length &&
        !current.hosts.privateHosts.length);
    await this.db
      .updateTable("device_machines")
      .set({
        // A partial proof consumes this attempt and invalidates any cached receipt.
        legacy_settlement_fence: complete ? null : randomUUID(),
        legacy_settlement_boot_id: complete ? null : current.bootId,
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
    await audit(this.db.db, {
      orgId,
      action: "device.legacy_work_stopped",
      target: deviceId,
      detail: {
        machineId,
        proof: proof.proof,
        complete,
        operations: proven.length,
        services: reboot ? current.hosts.services.length : 0,
        privateHosts: reboot ? current.hosts.privateHosts.length : 0,
      },
    });
    if (!(await live())) throw new Error("Settlement lease lost");
    return complete;
  }

  /**
   * A retry for an offline machine can still be delayed in BullMQ. Give each
   * outstanding revision one immediate delivery per accepted socket. The worker
   * rechecks the enrollment and consumes only the head after an exact receipt.
   */
  @Transactional()
  async oweConnectedReductions(
    { orgId, deviceId, machineId, accountId }: MachineIdentity,
    epoch: string,
    connectionId: string,
  ): Promise<void> {
    const row = await this.db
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
      await this.outbox.add({
        orgId,
        queue: "cap-kernel-maintenance",
        name: "device-lower-ceiling",
        jobId: `device-lower-ceiling-${machineId}-${revision}-${connectionId}`,
        data: { orgId, deviceId, machineId, epoch, revision },
      });
    }
  }

  @Transactional()
  async oweConnectedStops(identity: MachineIdentity, connectionId: string) {
    await oweConnectedStops(this.db.db, this.outbox, identity, connectionId);
  }

  /** Read live at dispatch. Even a missed revocation hint cannot route to a replacement. */
  async dispatchGeneration(
    identity: MachineIdentity,
    credential: string,
    cleanup: boolean,
    draining = true,
    target: DispatchTarget = {},
  ): Promise<string | undefined> {
    const { network, service, tag, tree } = target;
    // A renewal keeps an existing service running. Never let another tree's stop
    // suppress it. Empty replacements only remove access.
    const barrier = draining && !network;
    const conversations = network?.scopes.map((s) => s.conversationId) ?? [];
    const row = await this.liveCredential(credential)
      .leftJoin("permission_authority_epochs as epoch", (j) =>
        j.on("epoch.kind", "=", "device").onRef("epoch.id", "=", "m.device_id"),
      )
      .select(["epoch.revision as generation", "m.consent_revision"])
      .where("m.account_id", "=", identity.accountId)
      .where("m.org_id", "=", identity.orgId)
      .where("m.device_id", "=", identity.deviceId)
      // Detaching frees the placement, not the old enrollment's stop obligation.
      // Keep recovery and cleanup reachable while the new connection drains.
      .$if(barrier && !cleanup, (q) =>
        q.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("device_enrollment_debts as debt")
                .select("debt.id")
                .where("debt.org_id", "=", identity.orgId)
                .where("debt.device_id", "=", identity.deviceId)
                .where("debt.account_id", "=", identity.accountId),
            ),
          ),
        ),
      )
      .$if(!!network && conversations.length > 0, (q) =>
        q.where((eb) =>
          eb.exists(
            eb
              .selectFrom("device_service_networks as n")
              .select("n.generation")
              .where("n.org_id", "=", identity.orgId)
              .where("n.device_id", "=", identity.deviceId)
              .where("n.machine_id", "=", identity.machineId)
              .where("n.account_id", "=", identity.accountId)
              .where("n.epoch", "=", network?.epoch ?? "")
              .where("n.service", "=", service ?? "")
              .where("n.revision", "=", String(network?.revision))
              .where("n.expires_at", "=", new Date(network?.expiresAt ?? 0))
              .where("n.expires_at", ">", sql<Date>`clock_timestamp()`)
              .where(sql<boolean>`n.scopes @> ${JSON.stringify(network?.scopes)}::jsonb`),
          ),
        ),
      )
      .$if(!cleanup && !(network && !conversations.length), (q) =>
        // Check committed debt at final dispatch on every replica, including the first request
        // after takeover. Cleanup itself must still reach the original machine.
        q.where(sql<boolean>`jsonb_array_length(m.pending_ceiling_reductions) = 0`).where((eb) =>
          eb.and([
            eb.not(
              eb.exists(
                eb
                  .selectFrom("device_withdrawals as w")
                  .select("w.id")
                  .where("w.org_id", "=", identity.orgId)
                  .where("w.state", "!=", "complete")
                  .where((x) =>
                    x.or([x("w.scope", "=", "org"), x("w.provider", "=", x.ref("e.provider"))]),
                  ),
              ),
            ),
            eb.not(
              eb.exists(
                eb
                  .selectFrom("device_work_bindings as b")
                  .select("b.id")
                  .where("b.org_id", "=", identity.orgId)
                  .where("b.device_id", "=", identity.deviceId)
                  .where("b.status", "=", "stopping")
                  .$if(!barrier, (b) =>
                    b.where((x) =>
                      x.or([
                        ...(tag ? [x("b.tag", "=", tag)] : []),
                        ...(tree ? [x("b.tree_id", "=", tree)] : []),
                        ...(service && !tree
                          ? [
                              x.and([
                                x("b.service", "=", service),
                                ...(conversations.length
                                  ? [x("b.conversation_id", "in", conversations)]
                                  : []),
                              ]),
                            ]
                          : []),
                      ]),
                    ),
                  ),
              ),
            ),
            eb.not(
              eb.exists(
                eb
                  .selectFrom("device_host_services as h")
                  .select("h.service")
                  .where("h.org_id", "=", identity.orgId)
                  .where("h.device_id", "=", identity.deviceId)
                  .where("h.stop_owed_at", "is not", null)
                  .$if(!barrier, (h) =>
                    h.where(sql<boolean>`h.extension || '.' || h.service = ${service ?? ""}`),
                  ),
              ),
            ),
            eb.not(
              eb.exists(
                eb
                  .selectFrom("device_private_hosts as p")
                  .select("p.id")
                  .where("p.org_id", "=", identity.orgId)
                  .where("p.device_id", "=", identity.deviceId)
                  .where("p.revoked_at", "is not", null)
                  .where("p.kill_acked_at", "is", null)
                  .$if(!barrier, (p) => p.where(sql<boolean>`${tag ?? ""} = ANY(p.kill_tags)`)),
              ),
            ),
            eb.not(
              eb.exists(
                eb
                  .selectFrom("sandbox_operation_intents as i")
                  .select("i.operation_id")
                  .where("i.org_id", "=", identity.orgId)
                  .where("i.device_id", "=", identity.deviceId)
                  .where("i.instance_machine_id", "=", identity.machineId)
                  .where("i.state", "=", "revoked")
                  .where("i.revoke_acknowledged", "=", false)
                  .where("i.owner_acknowledged_uncertain", "=", false)
                  .where("i.method", "in", ["exec", "background"])
                  .$if(!barrier, (i) => i.where("i.tag", "=", tag ?? "")),
              ),
            ),
          ]),
        ),
      )
      .where("m.id", "=", identity.machineId)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("device_machines as f")
              .select("f.id")
              .where("f.org_id", "=", identity.orgId)
              .where("f.device_id", "=", identity.deviceId)
              .where("f.legacy_settlement_fence", "is not", null),
          ),
        ),
      )
      .executeTakeFirst();
    return row ? dispatchPair(row.generation, row.consent_revision) : undefined;
  }

  /** Whether the device is deleted (soft-deleted, or gone): why its credential stopped working. */
  // org-filter: deviceId is the device of the connection's authenticated machine credential
  async isDeviceDeleted(deviceId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("devices")
      .select("deleted_at")
      .where("id", "=", deviceId)
      .executeTakeFirst();
    return row === undefined || row.deleted_at !== null;
  }

  /**
   * The gateway found the device's provider switched off (a connect, an event, the periodic
   * check, a switch-off notice) and closes its machine with `DEVICE_CLOSE_PROVIDER_OFF`: owes
   * the stop of every host service on the device not owed yet, and its delivery. The switch-off's
   * own transaction owed them already on every extension path
   * (`oweHostServicesStopOfProvider`); this backstop covers a change that owed nothing (a catalog
   * scope change before its sync, a write behind the kernel's back), and repeats without owing
   * anything new. `orgId` and `deviceId` are the connection's authenticated machine identity.
   */
  @Transactional()
  async oweProviderOffStops(orgId: string, deviceId: string): Promise<void> {
    await oweHostServicesStopOnDevice(this.db.db, this.outbox, {
      orgId,
      deviceId,
      unowedOnly: true,
    });
  }

  /**
   * What a machine's hello envelope says about its program, recorded once the connection holds the
   * device's lease (before the provider's `onHello`): its version, OS and architecture, and the
   * host's boot identity (none clears the stored one). Marks the machine seen. A revoked machine
   * is left alone. The hello body's machine `consent`, when the protocol carries one, is recorded
   * in the same transaction ({@link MachineConsents.record}: a revision no higher than the stored
   * one changes nothing). A device with host service stops still owed (its extension was switched
   * off while the machine was away, or the consent withdrew them) owes their delivery now:
   * requests wait for ready. A new program identity is never evidence of a stop.
   */
  // org-filter: machineId is the connection's authenticated machine credential, not caller input
  @Transactional()
  async recordConnect(
    machineId: string,
    program: {
      version: string;
      os: string;
      arch: string;
      bootId?: string;
      runId?: string;
      debtCommitment?: string;
      containment?: "cgroup" | "process-group";
    },
    consent?: MachineConsent,
  ): Promise<boolean> {
    const identity = await this.lockDeviceOf(machineId);
    if (identity === undefined) throw new Error("Inactive enrollment");
    await this.ceilings.lock({ orgId: identity.org_id, deviceId: identity.id }, "device");
    await assertDeviceSettled(this.db.db, identity.org_id, identity.id);
    // the consent first: it takes the device's authority lock, which comes before the machine's
    // row lock (revokeActive and the sign-out take them in that order)
    if (consent !== undefined) {
      await this.consents.record(machineId, consent);
      const report = await this.db
        .selectFrom("device_machines")
        .select(["consent", "pending_ceiling_reductions"])
        .where("org_id", "=", identity.org_id)
        .where("id", "=", machineId)
        .where("revoked_at", "is", null)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (
        parseMachineConsent(report.consent).epoch !== consent.epoch ||
        (!report.pending_ceiling_reductions.length && !isDeepStrictEqual(report.consent, consent))
      )
        throw new Error("Stale enrollment report");
    }
    const machine = await this.db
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
      .returning(["org_id", "device_id", "debt_key_unavailable"])
      .executeTakeFirst();
    if (machine === undefined) throw new Error("Inactive enrollment");
    await this.networks.invalidate(machine.org_id, machine.device_id);
    // a machine connected with its credential ends the device's logged-out state (a sign-in
    // confirmed on the web whose credential never reached a program leaves it)
    await this.db
      .updateTable("devices")
      .set({ logged_out_at: null })
      .where("id", "=", machine.device_id)
      .where("org_id", "=", machine.org_id)
      .where("logged_out_at", "is not", null)
      .execute();
    const owed = await this.db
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
        this.outbox,
        { orgId: machine.org_id, deviceId: machine.device_id },
        mark,
      );
    return !machine.debt_key_unavailable;
  }

  /**
   * The device row precedes its authority lock and the machine row.
   */
  private lockDeviceOf(machineId: string) {
    return this.db
      .selectFrom("devices")
      .innerJoin("device_machines", "device_machines.device_id", "devices.id")
      .select(["devices.org_id", "devices.id", "device_machines.account_id"])
      .where("device_machines.id", "=", machineId)
      .where("device_machines.revoked_at", "is", null)
      .where("devices.deleted_at", "is", null)
      .where("devices.owner_kind", "=", "personal")
      .whereRef("devices.owner_account_id", "=", "device_machines.account_id")
      .whereRef("devices.org_id", "=", "device_machines.org_id")
      .forNoKeyUpdate("devices")
      .executeTakeFirst();
  }

  /** A live report can only downgrade the label on the authenticated program's own row. */
  @Transactional()
  async reportProcessGroup(identity: MachineIdentity, runId: string): Promise<void> {
    await this.db
      .updateTable("device_machines")
      .set({ host_containment: "process-group" })
      .where("org_id", "=", identity.orgId)
      .where("device_id", "=", identity.deviceId)
      .where("account_id", "=", identity.accountId)
      .where("id", "=", identity.machineId)
      .where("program_run_id", "=", runId)
      .where("revoked_at", "is", null)
      .where("host_containment", "is distinct from", "process-group")
      .execute();
  }

  /** Marks the machine seen (a ping); writes at most once every 60 seconds. */
  // org-filter: machineId is the connection's authenticated machine credential, not caller input
  async touch(machineId: string): Promise<void> {
    await this.db
      .updateTable("device_machines")
      .set({ last_seen_at: sql<Date>`now()` })
      .where("id", "=", machineId)
      .where("revoked_at", "is", null)
      .where((eb) =>
        eb.or([
          eb("last_seen_at", "is", null),
          eb("last_seen_at", "<", sql<Date>`now() - interval '60 seconds'`),
        ]),
      )
      .execute();
  }

  /**
   * Revokes the device's active machine, if any, in the caller's transaction, and after the
   * commit tells it to stop (not when `replaced`) and closes its connection for `reason`. Returns
   * the revoked machine's id. Used by {@link issue} (`replaced`) and the device's deletion
   * (`deleted`). With `expectedId` only that machine may be revoked; anything else throws.
   */
  // org-filter: deviceId is a device the caller already checked in its org (issue's sign-in
  // confirmation, the device's deletion); the device row supplies the org for the locks
  @Transactional()
  async revokeActive(
    deviceId: string,
    reason: MachineRevocationReason,
    expectedId?: string,
  ): Promise<string | null> {
    const device = await this.db
      .selectFrom("devices")
      .select("org_id")
      .where("id", "=", deviceId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    await this.ceilings.lock({ orgId: device.org_id, deviceId }, "device");
    const scope = { orgId: device.org_id, deviceId };
    const machineId = await revokeEnrollment(
      this.db.db,
      this.outbox,
      expectedId === undefined ? scope : { ...scope, machineId: expectedId },
      reason === "replaced" ? "re-enrolled" : reason === "deleted" ? "deleted" : "logout",
      async () => {
        await this.ceilings.publishLocked(scope, "device", true, true);
        await this.networks.invalidate(device.org_id, deviceId);
      },
    );
    if (!machineId) return null;
    afterCommit(() => this.disconnect(deviceId, machineId, reason));
    return machineId;
  }

  /**
   * Revokes one machine by id (a sign-in whose credential never reached the program), with the
   * same post-commit disconnect as a replacement (no stop frame). True when it was active.
   */
  // org-filter: machineId was issued by this sign-in flow (DialInAuth.abandon), not caller input
  @Transactional()
  async revokeMachine(machineId: string): Promise<boolean> {
    const machine = await this.db
      .selectFrom("device_machines")
      .select(["org_id", "device_id"])
      .where("id", "=", machineId)
      .executeTakeFirst();
    if (!machine) return false;
    await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", machine.org_id)
      .where("id", "=", machine.device_id)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    await this.ceilings.lock({ orgId: machine.org_id, deviceId: machine.device_id }, "device");
    const deviceId = machine.device_id;
    const scope = { orgId: machine.org_id, deviceId };
    if (
      !(await revokeEnrollment(this.db.db, this.outbox, { ...scope, machineId }, "logout", () =>
        this.ceilings.publishLocked(scope, "device", true, true),
      ))
    )
      return false;
    await this.networks.invalidate(machine.org_id, deviceId);
    afterCommit(() => this.disconnect(deviceId, machineId, "revoked", { stop: false }));
    return true;
  }

  /**
   * The active machine a credential names, whatever its device, org or person (a logout ends a
   * credential even when it no longer authenticates), or null for an unknown or revoked one.
   */
  // org-filter: the machine credential names the row before its org is known; the caller runs
  // it under asPlatform, as for authenticate
  async machineOf(
    credential: string,
  ): Promise<{ machineId: string; orgId: string; deviceId: string; accountId: string } | null> {
    if (!CREDENTIAL_RE.test(credential)) return null;
    const row = await this.db
      .selectFrom("device_machines")
      .select(["id", "org_id", "device_id", "account_id"])
      .where("credential_hash", "=", sha256Hex(credential))
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    return row
      ? { machineId: row.id, orgId: row.org_id, deviceId: row.device_id, accountId: row.account_id }
      : null;
  }

  /**
   * `capybara-device logout` (#1556 e4): revokes the machine (its program has stopped, so no stop
   * frame), records the device as logged out (`devices.logged_out_at`: shown as logged out, not
   * offline, until a machine signed in to the same device connects, {@link recordConnect}), owes the stop of its host services (the machine
   * stops them as its program exits; a later machine of the device confirms), and audits
   * `device.machine_revoked` with reason `logged_out`. Runs in the machine's org scope. False
   * when the machine was no longer active.
   */
  @Transactional()
  async logOut(
    machine: {
      machineId: string;
      orgId: string;
      deviceId: string;
      accountId: string;
    },
    revokedBy?: string,
  ): Promise<boolean> {
    const { orgId, deviceId, machineId } = machine;
    if (!(await this.lockDeviceOf(machineId))) return false;
    await this.ceilings.lock({ orgId, deviceId }, "device");
    if (
      !(await revokeEnrollment(this.db.db, this.outbox, machine, "logout", () =>
        this.ceilings.publishLocked({ orgId, deviceId }, "device", true, true),
      ))
    )
      return false;
    await this.db
      .updateTable("devices")
      .set({ logged_out_at: sql<Date>`now()` })
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .execute();
    await this.networks.invalidate(orgId, deviceId);
    await oweHostServicesStopOnDevices(this.db.db, this.outbox, { orgId, deviceIds: [deviceId] });
    await audit(this.db.db, {
      actorAccountId: revokedBy ?? machine.accountId,
      orgId,
      action: "device.machine_revoked",
      target: deviceId,
      detail: { machineId, reason: revokedBy ? "revoked" : "logged_out" },
    });
    afterCommit(() =>
      this.disconnect(deviceId, machineId, "revoked", { stop: revokedBy !== undefined }),
    );
    return true;
  }

  /** The device's active machine, or null. */
  // org-filter: deviceId is the device the managed device context already resolved in its org
  async activeFor(deviceId: string): Promise<ActiveMachine | null> {
    const r = await this.db
      .selectFrom("device_machines")
      .select([
        "id",
        "org_id",
        "account_id",
        "name",
        "os",
        "arch",
        "program_version",
        "last_seen_at",
        "created_at",
      ])
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    return r
      ? {
          id: r.id,
          orgId: r.org_id,
          accountId: r.account_id,
          name: r.name,
          os: r.os,
          arch: r.arch,
          programVersion: r.program_version,
          lastSeenAt: r.last_seen_at,
          createdAt: r.created_at,
        }
      : null;
  }

  /**
   * After a revocation commits: `stop` is queued only while a replica holds the connection (an
   * offline machine must not find it on the list later), then the revocation is published.
   * Failures are logged; the revocation itself stands.
   */
  private async disconnect(
    deviceId: string,
    machineId: string,
    reason: MachineRevocationReason,
    opts: { stop?: boolean } = {},
  ): Promise<void> {
    try {
      // fenced to this machine; queued only while a replica holds its connection
      if (reason !== "replaced" && opts.stop !== false)
        await this.relay.stop(deviceId, "stop", { machineId });
    } catch (err) {
      this.log.warn("could not tell a revoked machine to stop", { deviceId, machineId, err });
    }
    try {
      const message: MachineRevokedMessage = { machineId, reason };
      await this.bus.publish(deviceRevokedTopic(deviceId), message);
    } catch (err) {
      this.log.warn("could not publish a machine revocation", { deviceId, machineId, err });
    }
  }
}

/** Two machine rows (or a login) name the same machine: same name, OS and arch. */
export function sameMachine(
  a: { name: string; os: string; arch: string },
  b: { name: string; os: string; arch: string },
): boolean {
  return a.name === b.name && a.os === b.os && a.arch === b.arch;
}
