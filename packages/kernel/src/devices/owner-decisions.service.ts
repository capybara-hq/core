import { createHash, randomUUID } from "node:crypto";
import { parseLowerCeiling, parseMachineConsent } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { oweHostServicesStopOnDevice } from "../device-access/host-service-stop.js";
import { MachineConsents } from "../dial-in/machine-consent.js";
import { finishLegacyHostDebt, snapshotLegacyHostDebt } from "../dial-in/settlement.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { retireOwedOperations, snapshotOwedOperations } from "../sandbox/legacy-settlement.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { changeAuthority } from "./grant-lifecycle.js";
import { type DeviceOwner, requireEnrollment, staleDecision } from "./owner-consent.js";
import type { ConsentDto, LowerDto, RetireDto } from "./owner-decisions.dto.js";
import { OwnerLock } from "./owner-lock.js";

@Injectable()
export class OwnerDecisions {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OwnerLock) private readonly owners: OwnerLock,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MachineConsents) private readonly reports: MachineConsents,
    @Inject(ServiceNetworks) private readonly networks: ServiceNetworks,
  ) {}
  private rows({ orgId, deviceId, accountId }: DeviceOwner, machineId: string, epoch: string) {
    return this.db
      .selectFrom("device_owner_consents")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", accountId)
      .where("machine_id", "=", machineId)
      .where("epoch", "=", epoch);
  }
  /** Opaque confirmation for work without a legacy handshake fence. The active instance,
   * enrollment and every outstanding operation are re-read under the same locks at POST. */
  private async outstanding(who: DeviceOwner, machineId: string | null) {
    const { orgId, deviceId, accountId } = who;
    const db = this.db.db;
    const operationIds = await snapshotOwedOperations(db, orgId, deviceId, accountId);
    const hosts = await snapshotLegacyHostDebt(db, orgId, deviceId);
    if (!operationIds.length && !hosts.services.length && !hosts.privateHosts.length) return;
    const instance = await db
      .selectFrom("device_instances as d")
      .select([
        sql<string>`d.created_at::text`.as("createdAt"),
        sql<string | null>`d.handle->>'id'`.as("id"),
      ])
      .where("d.org_id", "=", orgId)
      .where("d.device_id", "=", deviceId)
      .forShare()
      .executeTakeFirst();
    const fence = createHash("sha256")
      .update(
        JSON.stringify({
          orgId,
          deviceId,
          accountId,
          machineId,
          instance,
          operationIds,
          services: hosts.services.map((r) => r.snapshot),
          privateHosts: hosts.privateHosts.map((r) => r.snapshot),
        }),
      )
      .digest("hex");
    return { fence, operationIds, hosts };
  }
  @Transactional()
  async list(who: DeviceOwner) {
    const machines = await this.owners.lock(who);
    const debt = machines.find((m) => m.legacy_settlement_fence && m.account_id === who.accountId);
    const machine = machines.find((m) => !m.revoked_at && m.account_id === who.accountId);
    const owed = debt ? undefined : await this.outstanding(who, machine?.id ?? null);
    const retirement = debt
      ? { machineId: debt.id, fence: debt.legacy_settlement_fence }
      : owed
        ? { machineId: machine?.id ?? null, fence: owed.fence }
        : undefined;
    const empty = {
      machineId: machine?.id ?? null,
      retirement,
      ceiling: null,
      consents: [],
      pending: !!machine?.pending_ceiling_reductions.length,
    };
    if (!machine?.consent || debt) return empty;
    let ceiling: ReturnType<typeof parseMachineConsent>;
    try {
      ceiling = parseMachineConsent(machine.consent);
    } catch {
      return empty;
    }
    if (ceiling.revision !== machine.consent_revision) return empty;
    const rows = await this.rows(who, machine.id, ceiling.epoch)
      .select(["id", "revision", "kind", "service", "files_digest", "revoked_at"])
      .distinctOn(["kind", "service"])
      .orderBy("kind")
      .orderBy("service")
      .orderBy("revision", "desc")
      .execute();
    return {
      ...empty,
      ceiling,
      consents: rows.map((r) => ({
        id: r.id,
        revision: r.revision,
        kind: r.kind,
        service: r.service,
        filesDigest: r.files_digest,
        revokedAt: r.revoked_at,
      })),
    };
  }
  @Transactional()
  async change(who: DeviceOwner, input: ConsentDto, enabled: boolean) {
    await this.owners.lock(who);
    const { deviceId, accountId, orgId } = who;
    const { machineId, epoch, kind, expectedRevision, service } = input;
    const { ceiling } = await requireEnrollment(this.db.db, who, input);
    if (
      enabled &&
      (kind === "service" || !ceiling[kind] || !(await this.owners.declarations(who))[kind])
    )
      throw staleDecision();
    const prior = await this.rows(who, machineId, epoch)
      .select(["id", "revision", "revoked_at"])
      .where("kind", "=", kind)
      .where("service", service ? "=" : "is", service ?? null)
      .orderBy("revision", "desc")
      .limit(1)
      .forUpdate()
      .executeTakeFirst();
    if (
      (prior?.revision ?? 0) !== expectedRevision ||
      Boolean(prior && !prior.revoked_at) === enabled
    )
      throw staleDecision();
    const revision = expectedRevision + 1;
    const detail = {
      deviceId,
      machineId,
      epoch,
      kind,
      service,
      revision,
      enabled,
      source: "session",
    };
    const id = enabled ? randomUUID() : prior?.id;
    if (!id) throw staleDecision();
    if (enabled) {
      await this.db
        .insertInto("device_owner_consents")
        .values({
          id,
          org_id: orgId,
          account_id: accountId,
          device_id: deviceId,
          machine_id: machineId,
          epoch,
          kind,
          revision,
          decision: JSON.stringify(detail),
        })
        .execute();
    } else {
      await this.db
        .updateTable("device_owner_consents")
        .set({ revoked_at: sql`clock_timestamp()`, revoked_reason: "owner", revision })
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .execute();
      await changeAuthority(
        this.db.db,
        this.outbox,
        orgId,
        kind === "outsideSandbox" ? "outside" : "service-consent",
        id,
        "withdrawn",
      );
      if (kind !== "outsideSandbox") {
        const keep =
          kind === "service"
            ? (
                await this.rows(who, machineId, epoch)
                  .select("service")
                  .where("kind", "=", "service")
                  .where("revoked_at", "is", null)
                  .execute()
              ).flatMap((r) => (r.service ? [r.service] : []))
            : undefined;
        await oweHostServicesStopOnDevice(this.db.db, this.outbox, {
          orgId,
          deviceId,
          ...(keep && { keepServiceIds: keep }),
        });
      }
    }
    await this.ceilings.publishLocked({ orgId, deviceId }, "device", false);
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: "device.owner_consent_changed",
      target: id,
      detail,
    });
    return { id, revision };
  }
  @Transactional()
  async lower(who: DeviceOwner, input: LowerDto) {
    const { orgId, deviceId, accountId } = who;
    const { machineId, epoch, ceilingRevision, outsideSandbox, hostServices } = input;
    const rows = await this.owners.lock(who);
    const machine = rows.find(
      (r) => r.id === machineId && !r.revoked_at && r.account_id === accountId,
    );
    if (
      !machine ||
      machine.consent_revision !== ceilingRevision ||
      !machine.consent ||
      rows.some((r) => r.legacy_settlement_fence)
    )
      throw staleDecision();
    const current = parseMachineConsent(machine.consent);
    if (
      current.epoch !== epoch ||
      current.revision !== ceilingRevision ||
      (outsideSandbox === false && !current.outsideSandbox) ||
      (hostServices === false && !current.hostServices)
    )
      throw staleDecision();
    const revision = ceilingRevision + 1;
    const lower = parseLowerCeiling({
      epoch,
      revision,
      ...(outsideSandbox === false && { outsideSandbox }),
      ...(hostServices === false && { hostServices }),
    });
    const expected = await this.reports.lower(machineId, lower);
    await this.db
      .updateTable("device_machines")
      .set({
        pending_ceiling_reductions: JSON.stringify([
          ...machine.pending_ceiling_reductions,
          { lower, expected },
        ]),
      })
      .where("org_id", "=", orgId)
      .where("id", "=", machineId)
      .execute();
    const kinds: ConsentDto["kind"][] = [];
    if (outsideSandbox === false) kinds.push("outsideSandbox");
    if (hostServices === false) kinds.push("hostServices", "service");
    const withdrawn = await this.db
      .updateTable("device_owner_consents")
      .set({ revoked_at: sql`clock_timestamp()`, revoked_reason: "ceiling" })
      .where("org_id", "=", orgId)
      .where("machine_id", "=", machineId)
      .where("kind", "in", kinds)
      .where("revoked_at", "is", null)
      .returning(["id", "kind"])
      .execute();
    for (const row of withdrawn)
      await changeAuthority(
        this.db.db,
        this.outbox,
        orgId,
        row.kind === "outsideSandbox" ? "outside" : "service-consent",
        row.id,
        "ceiling",
      );
    await this.networks.invalidate(orgId, deviceId);
    await this.outbox.add({
      orgId,
      queue: "cap-kernel-maintenance",
      name: "device-lower-ceiling",
      jobId: `device-lower-ceiling-${machineId}-${revision}`,
      data: { orgId, deviceId, machineId, epoch, revision },
    });
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: "device.ceiling_lowered",
      target: deviceId,
      detail: { machineId, lower, expected },
    });
    return { pending: true, ceiling: expected };
  }
  @Transactional()
  async retire(who: DeviceOwner, { machineId, fence }: RetireDto) {
    const { orgId, deviceId, accountId } = who;
    const machines = await this.owners.lock(who);
    const original = machines.find((m) => m.id === machineId && m.account_id === accountId);
    if ((machineId !== null && !original) || machines.some((m) => m.id !== machineId))
      throw staleDecision();
    const legacy = original?.legacy_settlement_fence;
    const snapshot = await this.outstanding(who, machineId);
    if ((legacy ?? snapshot?.fence) !== fence) throw staleDecision();
    const db = this.db.db;
    const operationIds = snapshot?.operationIds ?? [];
    const hosts = snapshot?.hosts ?? { services: [], privateHosts: [] };
    await retireOwedOperations(db, orgId, deviceId, accountId, operationIds);
    await finishLegacyHostDebt(db, orgId, deviceId, hosts, "retire");
    const detail = {
      ...who,
      machineId,
      fence,
      outcome: "owner_acknowledged_uncertain",
      operations: operationIds.length,
      services: hosts.services.length,
      privateHosts: hosts.privateHosts.length,
    };
    if (original && machineId !== null) {
      const row = await db
        .updateTable("device_machines")
        .set({
          revoked_at: original.revoked_at ?? sql`clock_timestamp()`,
          consent: null,
          consent_revision: null,
          legacy_settlement_fence: null,
          legacy_settlement_boot_id: null,
          legacy_retirement: JSON.stringify({ ...detail, ...hosts, operationIds }),
        })
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("account_id", "=", accountId)
        .where("id", "=", machineId)
        .where("legacy_settlement_fence", legacy ? "=" : "is", legacy ?? null)
        .where("legacy_retirement", "is", null)
        .returning("id")
        .executeTakeFirst();
      if (!row) throw staleDecision();
      await db
        .updateTable("devices")
        .set({ logged_out_at: sql`clock_timestamp()` })
        .where("org_id", "=", orgId)
        .where("id", "=", deviceId)
        .execute();
    }
    for (const table of [
      "device_delegations",
      "device_owner_consents",
      "device_person_modes",
    ] as const) {
      await db
        .updateTable(table)
        .set({ revoked_at: sql`clock_timestamp()`, revoked_reason: "retired" })
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("revoked_at", "is", null)
        .execute();
    }
    await db
      .updateTable("conversation_device_directories")
      .set({ revoked_at: sql`clock_timestamp()` })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .execute();
    await db
      .updateTable("device_projects")
      .set({ confirmed_at: null })
      .where("device_id", "=", deviceId)
      .execute();
    await this.networks.invalidate(orgId, deviceId);
    await this.ceilings.publishLocked({ orgId, deviceId }, "device", false);
    await audit(db, {
      orgId,
      actorAccountId: accountId,
      action: "device.old_work_retired",
      target: deviceId,
      detail: {
        ...detail,
        operationIds,
        privateHostIds: hosts.privateHosts.map((h) => h.id),
        serviceIds: hosts.services.map((h) => [h.extension, h.service]),
      },
    });
    return { outcome: detail.outcome };
  }
}
