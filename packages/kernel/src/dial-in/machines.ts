import { randomBytes } from "node:crypto";
import type {
  DebtReceipt,
  DialInMachineFrame,
  ExtensionContext,
  MachineConsent,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import { wakeDeviceSends } from "../conversations/external/service/send-wake.js";
import { oweHostServicesStopOnDevice } from "../device-access/host-service-stop.js";
import type { DebtSnapshot } from "../devices/debt-settlement.js";
import { sha256Hex } from "../identity/hash.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { RefusalReason } from "../infra/logging/refusal-diagnostics.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { oweConnectedStops } from "./connected-stops.js";
import type { DispatchTarget } from "./envelope.js";
import { MachineConsents } from "./machine-consent.js";
import {
  installMachineInTx,
  logOutInTx,
  type MachineLifecycleDeps,
  oweConnectedReductionsInTx,
  recordConnectInTx,
  revokeActiveInTx,
  revokeMachineInTx,
} from "./machines/lifecycle.js";
import {
  liveCredentialQuery,
  queryActiveMachineFor,
  queryDispatchGeneration,
  queryIsDeviceDeleted,
  queryMachineOf,
} from "./machines/queries.js";
import {
  acceptDebtInTx,
  challengeDebtInTx,
  confirmSettlementInTx,
  settlementInTx,
} from "./machines/settlement-ops.js";
import {
  type ActiveMachine,
  type ConnectProgramInfo,
  CREDENTIAL_RE,
  MACHINE_CREDENTIAL_PREFIX,
  type MachineIdentity,
  type MachineInput,
  type MachineRevocationReason,
  type SettlementSnapshot,
} from "./machines/types.js";
import { DialInRelay } from "./relay.js";

export {
  type ActiveMachine,
  CREDENTIAL_RE,
  MACHINE_CREDENTIAL_PREFIX,
  type MachineIdentity,
  type MachineRevocationReason,
  type MachineRevokedMessage,
  type SettlementSnapshot,
  sameMachine,
} from "./machines/types.js";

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
    @Optional() @Inject(InvalidationHints) private readonly hints?: InvalidationHints,
  ) {}

  private lifecycleDeps(): MachineLifecycleDeps {
    return {
      hints: this.hints,
      networks: this.networks,
      db: this.db,
      relay: this.relay,
      bus: this.bus,
      log: this.log,
      ceilings: this.ceilings,
      outbox: this.outbox,
      consents: this.consents,
    };
  }

  /**
   * A new machine for the device and its credential (returned once). Revokes the
   * device's active machine first. Joins the caller's transaction (the device confirmation),
   * which has already checked the device is the person's own live dial-in device.
   */
  @Transactional()
  async issue(input: MachineInput): Promise<{ machineId: string; credential: string }> {
    const credential = MACHINE_CREDENTIAL_PREFIX + randomBytes(32).toString("base64url");
    const machineId = await installMachineInTx(this.lifecycleDeps(), input, sha256Hex(credential));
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
    return installMachineInTx(this.lifecycleDeps(), input, credentialHash, predecessorId);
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
    const row = await liveCredentialQuery(this.db, credential).executeTakeFirst();
    return row
      ? {
          machineId: row.id,
          orgId: row.org_id,
          deviceId: row.device_id,
          accountId: row.account_id,
        }
      : null;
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
    return challengeDebtInTx(
      this.db,
      this.ceilings,
      identity,
      credential,
      original,
      currentBootId,
      maxFrameBytes,
      live,
    );
  }

  @Transactional()
  async acceptDebt(
    identity: MachineIdentity,
    credential: string,
    snapshot: DebtSnapshot,
    receipt: DebtReceipt,
    live: () => Promise<boolean>,
  ): Promise<boolean> {
    return acceptDebtInTx(this.db, this.ceilings, identity, credential, snapshot, receipt, live);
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
    return settlementInTx(this.db, this.ceilings, identity, credential, attempt, live, confirming);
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
    return confirmSettlementInTx(
      this.db,
      this.ceilings,
      identity,
      credential,
      expected,
      live,
      helloBoot,
      proof,
    );
  }

  /**
   * A retry for an offline machine can still be delayed in BullMQ. Give each
   * outstanding revision one immediate delivery per accepted socket. The worker
   * rechecks the enrollment and consumes only the head after an exact receipt.
   */
  @Transactional()
  async oweConnectedReductions(
    identity: MachineIdentity,
    epoch: string,
    connectionId: string,
  ): Promise<void> {
    await oweConnectedReductionsInTx(this.db, this.outbox, identity, epoch, connectionId);
  }

  @Transactional()
  async oweConnectedStops(identity: MachineIdentity, connectionId: string) {
    // Capacity is published now. A hello wake can have run before the socket was ready.
    await wakeDeviceSends(this.db, this.outbox, identity.orgId, identity.deviceId, "ready");
    await oweConnectedStops(this.db.db, this.outbox, identity, connectionId);
  }

  /** Read live at dispatch. Even a missed revocation hint cannot route to a replacement. */
  async dispatchGeneration(
    identity: MachineIdentity,
    credential: string,
    cleanup: boolean,
    draining = true,
    target: DispatchTarget = {},
    onRefused?: (reason: RefusalReason) => void,
  ): Promise<string | undefined> {
    return queryDispatchGeneration(
      this.db,
      identity,
      credential,
      cleanup,
      draining,
      target,
      onRefused,
    );
  }

  /** Whether the device is deleted (soft-deleted, or gone): why its credential stopped working. */
  async isDeviceDeleted(deviceId: string): Promise<boolean> {
    return queryIsDeviceDeleted(this.db, deviceId);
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
  @Transactional()
  async recordConnect(
    machineId: string,
    program: ConnectProgramInfo,
    consent?: MachineConsent,
  ): Promise<boolean> {
    return recordConnectInTx(this.lifecycleDeps(), machineId, program, consent);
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
  @Transactional()
  async revokeActive(
    deviceId: string,
    reason: MachineRevocationReason,
    expectedId?: string,
  ): Promise<string | null> {
    return revokeActiveInTx(this.lifecycleDeps(), deviceId, reason, expectedId);
  }

  /**
   * Revokes one machine by id (a sign-in whose credential never reached the program), with the
   * same post-commit disconnect as a replacement (no stop frame). True when it was active.
   */
  @Transactional()
  async revokeMachine(machineId: string): Promise<boolean> {
    return revokeMachineInTx(this.lifecycleDeps(), machineId);
  }

  /**
   * The active machine a credential names, whatever its device, org or person (a logout ends a
   * credential even when it no longer authenticates), or null for an unknown or revoked one.
   */
  async machineOf(
    credential: string,
  ): Promise<{ machineId: string; orgId: string; deviceId: string; accountId: string } | null> {
    return queryMachineOf(this.db, credential);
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
    return logOutInTx(this.lifecycleDeps(), machine, revokedBy);
  }

  /** The device's active machine, or null. */
  async activeFor(deviceId: string): Promise<ActiveMachine | null> {
    return queryActiveMachineFor(this.db, deviceId);
  }
}
