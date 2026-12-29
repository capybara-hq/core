import {
  type ExtensionContext,
  type LowerCeiling,
  type MachineConsent,
  parseLowerCeiling,
  parseMachineConsent,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { oweHostServicesStopOnDevice } from "../device-access/host-service-stop.js";
import { changeAuthority } from "../devices/grant-lifecycle.js";
import { withdrawAuthority } from "../devices/withdraw-authority.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS } from "../infra/tokens.js";
import { revokeLoopbackGrantsOfDevice } from "../sandbox/loopback-grant-records.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { deviceStreamCheckTopic } from "./keys.js";
import { assertDeviceSettled } from "./settlement.js";

/** The audit action of a consent report the kernel recorded (device model design §6.9). */
export const DEVICE_CONSENT_REPORTED_ACTION = "device.consent_reported";

/**
 * The consent the device's connected machine last reported (its unrevoked `device_machines` row),
 * or null when it reported none or no machine is signed in. Read in the caller's org scope and
 * transaction; a stored consent is parsed as strictly as the report it came from.
 */
export async function storedMachineConsent(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
): Promise<MachineConsent | null> {
  const row = await db
    .selectFrom("device_machines")
    .select("consent")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return row?.consent == null ? null : parseMachineConsent(row.consent);
}

/** A new enrollment cannot inherit the old enrollment's services. */
export function withdrawnHostServices(
  before: MachineConsent | null,
  after: MachineConsent,
): boolean {
  return before?.epoch !== after.epoch || !after.hostServices;
}

export function replacesConsent(stored: MachineConsent | null, report: MachineConsent): boolean {
  return stored === null || (stored.epoch === report.epoch && report.revision > stored.revision);
}

/** A stored consent, or null when none is stored or it no longer parses (a report replaces it). */
function readStored(value: unknown): MachineConsent | null {
  if (value == null) return null;
  try {
    return parseMachineConsent(value);
  } catch {
    return null;
  }
}

/**
 * The consent of a machine's owner as the kernel records it (device model design §6.2, §6.9): the
 * machine reports it in its hello and in a `consent` event whenever its owner changes it. A report
 * is stored on the machine's row on first report or a higher revision
 * in the same epoch than the stored one, so a stale or replayed report (a reconnect, a second
 * replica, a late frame) changes nothing. A recorded
 * report is audited ({@link DEVICE_CONSENT_REPORTED_ACTION}), moves the device authority epoch
 * (owner devices bind only their device and root epochs, `authorityVectorFor`), and owes the stop
 * of every host service it withdraws ({@link withdrawnHostServices}), all in one transaction under
 * the device's exclusive authority lock: a host service admission (`HostServiceGate.admit`, under
 * the shared locks) either dispatched before the report, whose stop this transaction then owes, or
 * reads the recorded consent.
 */
@Injectable()
export class MachineConsents {
  constructor(
    @Inject(KERNEL_BUS) private readonly bus: ExtensionContext["bus"],
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionCeilingWrites)
    private readonly ceilings: Pick<PermissionCeilingWrites, "lock" | "publishLocked">,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
  ) {}

  /** Owner transaction only. Pending delivery and its outbox row commit with the denial. */
  // org-filter: machineId is the enrollment locked by the owner's decision transaction
  @Transactional({ propagation: "mandatory" })
  async lower(machineId: string, lower: LowerCeiling): Promise<MachineConsent> {
    const change = parseLowerCeiling(lower);
    const row = await this.kdb
      .selectFrom("device_machines")
      .select(["org_id", "device_id", "consent"])
      .where("id", "=", machineId)
      .where("revoked_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    const before = readStored(row?.consent);
    if (
      !row ||
      !before ||
      before.epoch !== change.epoch ||
      before.revision + 1 !== change.revision ||
      !(
        (change.outsideSandbox === false && before.outsideSandbox) ||
        (change.hostServices === false && before.hostServices)
      )
    )
      throw new ApiError(
        "validation_failed",
        "Refresh the device and confirm a current ceiling reduction.",
      );
    await assertDeviceSettled(this.kdb.db, row.org_id, row.device_id);
    const expected = parseMachineConsent({ ...before, ...change });
    if (!(await this.write(machineId, expected, true)))
      throw new Error("Ceiling reduction lost its enrollment");
    return expected;
  }

  /**
   * Records `consent` for the machine `machineId` (unrevoked); whether it was stored (false for a
   * revoked machine or a report that does not replace the stored one, {@link replacesConsent}).
   * Takes the device's exclusive authority lock before any row lock of the machine: a caller must
   * not hold the machine's row lock (lock order: authority, then `device_machines`).
   */
  @Transactional()
  async record(machineId: string, consent: MachineConsent): Promise<boolean> {
    return this.write(machineId, consent, false);
  }

  // org-filter: machineId belongs to the authenticated connection or locked owner decision
  private async write(machineId: string, consent: MachineConsent, ownerReduction: boolean) {
    const db = this.kdb.db;
    const machine = await db
      .selectFrom("device_machines")
      .select(["org_id", "device_id", "consent"])
      .where("id", "=", machineId)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    if (machine === undefined || !replacesConsent(readStored(machine.consent), consent))
      return false;
    const subject = { orgId: machine.org_id, deviceId: machine.device_id };
    // the authority lock before the row lock, as every device writer takes them
    await this.ceilings.lock(subject, "device");
    await assertDeviceSettled(db, subject.orgId, subject.deviceId);
    const row = await db
      .selectFrom("device_machines")
      .select(["account_id", "consent", "consent_revision", "pending_ceiling_reductions"])
      .where("id", "=", machineId)
      .where("revoked_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    const before = readStored(row?.consent);
    if (row === undefined || !replacesConsent(before, consent)) return false;
    if (!ownerReduction && row.pending_ceiling_reductions.length) return false;
    await db
      .updateTable("device_machines")
      .set({ consent: JSON.stringify(consent), consent_revision: consent.revision })
      .where("id", "=", machineId)
      .execute();
    await audit(db, {
      actorAccountId: row.account_id,
      orgId: machine.org_id,
      action: DEVICE_CONSENT_REPORTED_ACTION,
      target: machine.device_id,
      detail: {
        deviceId: machine.device_id,
        machineId,
        epoch: consent.epoch,
        revision: consent.revision,
        previousEpoch: before?.epoch ?? null,
        previousRevision: row.consent_revision,
        outsideSandbox: consent.outsideSandbox,
        hostServices: consent.hostServices,
      },
    });
    // Both a lower-ceiling request and an authenticated local switch change come through here.
    // A newly enrolled machine must not inherit ports from the previous one.
    if (!before || (before.outsideSandbox && !consent.outsideSandbox))
      await revokeLoopbackGrantsOfDevice(db, this.outbox, subject, "outside-sandbox-off");
    if (before) {
      await this.revokeReducedConsents(db, subject, machineId, before, consent);
    }
    await this.ceilings.publishLocked(subject, "device", false);
    afterCommit(async () => {
      await this.bus.publish(deviceStreamCheckTopic(machine.device_id), {});
    });
    if (withdrawnHostServices(before, consent))
      await oweHostServicesStopOnDevice(db, this.outbox, { ...subject, unowedOnly: true });
    return true;
  }

  private async revokeReducedConsents(
    db: KernelDb["db"],
    subject: { orgId: string; deviceId: string },
    machineId: string,
    before: MachineConsent,
    consent: MachineConsent,
  ): Promise<void> {
    const outside = before.outsideSandbox && !consent.outsideSandbox;
    const services = before.hostServices && !consent.hostServices;
    if (!outside && !services) return;
    await withdrawAuthority(
      db,
      this.outbox,
      { ...subject, reduction: { outside, services } },
      "ceiling",
    );
    const kinds: ("outsideSandbox" | "hostServices" | "service")[] = [];
    if (outside) kinds.push("outsideSandbox");
    if (services) kinds.push("hostServices", "service");
    const revoked = await db
      .updateTable("device_owner_consents")
      .set({ revoked_at: sql`clock_timestamp()`, revoked_reason: "ceiling" })
      .where("org_id", "=", subject.orgId)
      .where("machine_id", "=", machineId)
      .where("kind", "in", kinds)
      .where("revoked_at", "is", null)
      .returning(["id", "kind"])
      .execute();
    for (const row of revoked.sort((a, b) => a.id.localeCompare(b.id)))
      await changeAuthority(
        db,
        this.outbox,
        subject.orgId,
        row.kind === "outsideSandbox" ? "outside" : "service-consent",
        row.id,
        "ceiling",
      );
  }
}
