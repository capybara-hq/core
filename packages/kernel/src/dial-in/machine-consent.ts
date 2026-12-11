import { type MachineConsent, parseMachineConsent } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { oweHostServicesStopOnDevice } from "../device-access/host-service-stop.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";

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

/**
 * Which host services a newer consent report withdraws, given the report it replaces (null: the
 * first one): `all` when host services are set to `never`, or leave `on` (the machine keeps a
 * service running only while they are on); otherwise the ids that left `services`. A service whose
 * approval moved to other files is not withdrawn: that is the owner allowing the files a start
 * asked for, and the machine itself refuses a process on files it no longer allows.
 */
export function withdrawnHostServices(
  before: MachineConsent | null,
  after: MachineConsent,
): "all" | string[] {
  if (after.hostServices === "never") return "all";
  if (before === null) return [];
  if (before.hostServices === "on" && after.hostServices !== "on") return "all";
  const kept = new Set(after.services.map((s) => s.id));
  return before.services.filter((s) => !kept.has(s.id)).map((s) => s.id);
}

/**
 * The consent of a machine's owner as the kernel records it (device model design §6.2, §6.9): the
 * machine reports it in its hello and in a `consent` event whenever its owner changes it. A report
 * is stored on the machine's row only when its revision is higher than the stored one, so a stale
 * or replayed report (a reconnect, a second replica, a late frame) changes nothing. A recorded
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
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionCeilingWrites)
    private readonly ceilings: Pick<PermissionCeilingWrites, "lock" | "publishLocked">,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
  ) {}

  /**
   * Records `consent` for the machine `machineId` (unrevoked); whether it was stored (false for a
   * revoked machine or a revision no higher than the stored one).
   */
  // org-filter: machineId is the connection's authenticated machine credential, not caller input
  @Transactional()
  async record(machineId: string, consent: MachineConsent): Promise<boolean> {
    const db = this.kdb.db;
    const machine = await db
      .selectFrom("device_machines")
      .select(["org_id", "device_id", "consent_revision"])
      .where("id", "=", machineId)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    if (machine === undefined || !newer(machine.consent_revision, consent.revision)) return false;
    const subject = { orgId: machine.org_id, deviceId: machine.device_id };
    // the authority lock before the row lock, as every device writer takes them
    await this.ceilings.lock(subject, "device");
    const row = await db
      .selectFrom("device_machines")
      .select(["account_id", "consent", "consent_revision"])
      .where("id", "=", machineId)
      .where("revoked_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined || !newer(row.consent_revision, consent.revision)) return false;
    const before = row.consent == null ? null : parseMachineConsent(row.consent);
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
        revision: consent.revision,
        previousRevision: row.consent_revision,
        outsideSandbox: consent.outsideSandbox,
        hostServices: consent.hostServices,
        services: consent.services.map((s) => s.id),
      },
    });
    // the device epoch moves: authority bound to the old consent is stale (no running work is
    // revoked here: the machine enforces its own consent on what it runs)
    await this.ceilings.publishLocked(subject, "device", false);
    const withdrawn = withdrawnHostServices(before, consent);
    await oweHostServicesStopOnDevice(db, this.outbox, {
      ...subject,
      ...(withdrawn !== "all" && { serviceIds: withdrawn }),
    });
    return true;
  }
}

const newer = (stored: number | null, reported: number): boolean =>
  stored === null || reported > stored;
