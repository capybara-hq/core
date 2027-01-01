import { randomUUID } from "node:crypto";
import { parseLowerCeiling, parseMachineConsent } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import { oweHostServicesStopOnDevice } from "../device-access/host-service-stop.js";
import { withdrawAuthority } from "../devices/withdraw-authority.js";
import { revokeEnrollmentPermissions } from "../dial-in/enrollment-permissions.js";
import { MachineConsents } from "../dial-in/machine-consent.js";
import { finishLegacyHostDebt } from "../dial-in/settlement.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { publishConversationState } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { retireOwedOperations } from "../sandbox/legacy-settlement.js";
import { revokeLoopbackGrantsOfDevice } from "../sandbox/loopback-grant-records.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { UNKNOWN_ENROLLMENT } from "./enrollment-debt.js";
import { changeAuthority } from "./grant-lifecycle.js";
import { assertOutsideEnableSafe } from "./outside-switch.js";
import { type DeviceOwner, requireEnrollment, staleDecision } from "./owner-consent.js";
import type { ConsentDto, LowerDto, RetireDto } from "./owner-decisions.dto.js";
import { OwnerLock } from "./owner-lock.js";
import { retireBindings, retirementSnapshot } from "./retirement.js";

function consentAuthority(kind: ConsentDto["kind"]) {
  return kind === "outsideSandbox" ? "outside" : "service-consent";
}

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
    @Optional() @Inject(InvalidationHints) private readonly hints?: InvalidationHints,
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
  @Transactional()
  async list(who: DeviceOwner) {
    const machines = await this.owners.lock(who, true);
    const debt = machines.find((m) => m.legacy_settlement_fence);
    const machine = machines.find((m) => !m.revoked_at && m.account_id === who.accountId);
    const owed = await retirementSnapshot(this.db.db, who, machines);
    const retirement: { machineId: string | null; fence: string } | undefined = owed
      ? { machineId: owed.machineId, fence: owed.fence }
      : undefined;
    const empty = {
      machineId: machine?.id ?? null,
      retirement,
      retirementGroup: owed?.group,
      retirementUnsupported: owed === null ? true : undefined,
      retirementRequiresSignIn: owed?.requiresSignIn,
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
    const { ceiling } = await requireEnrollment(
      this.db.db,
      who,
      input,
      enabled ? "grant" : "reduce",
    );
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
      if (kind === "outsideSandbox") await assertOutsideEnableSafe(this.db.db, who, input);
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
        consentAuthority(kind),
        id,
        "withdrawn",
      );
      await withdrawAuthority(
        this.db.db,
        this.outbox,
        {
          orgId,
          deviceId,
          reduction: {
            outside: kind === "outsideSandbox",
            services: kind !== "outsideSandbox",
            ...(service && { service }),
          },
        },
        "withdrawn",
      );
      if (kind === "outsideSandbox") {
        await revokeLoopbackGrantsOfDevice(this.db.db, this.outbox, who, "outside-sandbox-off");
      } else {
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
    const machines = await this.owners.lock(who, true);
    const db = this.db.db;
    const snapshot = await retirementSnapshot(db, who, machines);
    if (snapshot === null) {
      // A consumed target stays stale even if unrelated, unaddressable work remains.
      // A marker can only reject a request here. It never proves a stop.
      if (machines.some((m) => m.id === machineId && (m.archivedFence === fence || m.completed)))
        throw staleDecision();
      throw new ApiError(
        "device.retirement_unsupported",
        "This device has unresolved work that cannot be safely grouped. Contact your administrator.",
      );
    }
    if (!snapshot || snapshot.machineId !== machineId || snapshot.fence !== fence)
      throw staleDecision();
    const {
      original,
      operationIds,
      operations,
      hosts,
      placements,
      replacement,
      requiresSignIn,
      bindings,
      dependencies,
    } = snapshot;
    const legacy = original?.legacy_settlement_fence;
    const detail = {
      ...who,
      machineId,
      fence,
      outcome: "owner_acknowledged_uncertain",
      group: snapshot.group,
      operations: operationIds.length,
      services: hosts.services.length,
      privateHosts: hosts.privateHosts.length,
    };
    // Archive the original delivery identities before removing any live stop rows.
    const archive = {
      ...detail,
      ...hosts,
      enrollmentDebts: snapshot.enrollmentDebts,
      operationIds,
      operations,
      placements,
      instance: snapshot.instance,
      bindings,
      dependencies,
    };
    await this.archiveRetiredMachine(
      db,
      who,
      machineId,
      original,
      legacy,
      archive,
      replacement,
      requiresSignIn,
    );
    await audit(db, {
      orgId,
      actorAccountId: accountId,
      action: "device.old_work_retired",
      target: deviceId,
      detail: {
        ...detail,
        enrollmentDebts: snapshot.enrollmentDebts,
        operationIds,
        operations,
        placements,
        bindings,
        dependencies,
        requiresSignIn,
        privateHosts: hosts.privateHosts.map((h) => ({
          id: h.id,
          killTags: h.kill_tags,
          revokedAt: h.revoked_at,
        })),
        services: hosts.services.map((h) => ({
          extension: h.extension,
          service: h.service,
          digest: h.digest,
          placementId: h.placement_id,
          stopOwedAt: h.stop_owed_at,
        })),
      },
    });
    if (snapshot.detachedId === UNKNOWN_ENROLLMENT) {
      await retireBindings(db, this.outbox, who, snapshot);
      return { outcome: detail.outcome };
    }
    await retireOwedOperations(db, orgId, deviceId, accountId, operationIds, {
      machineId,
      includeLegacy: !!legacy,
    });
    await retireBindings(db, this.outbox, who, snapshot);
    await finishLegacyHostDebt(db, orgId, deviceId, hosts, "retire");
    // Repair can detach additional work after the first retirement. The audit
    // above records this batch without replacing the archive or revoking again.
    if (original?.archived) return { outcome: detail.outcome };
    const withdrawn = replacement
      ? undefined
      : await revokeEnrollmentPermissions(db, this.outbox, orgId, deviceId);
    // The owner retired only the reviewed debt. Other work that loses its
    // authority still needs an actual stop, even for an unbounded person tree.
    const revoke = (kind: string, id: string) =>
      changeAuthority(db, this.outbox, orgId, kind, id, "retired");
    if (withdrawn) {
      for (const { id } of withdrawn.directories) await revoke("directory", id);
      for (const id of withdrawn.hostIds) await revoke("private-host", id);
    }
    if (requiresSignIn) {
      await this.revokeSignInAuthorities(db, orgId, deviceId, revoke);
    }
    await this.networks.invalidate(orgId, deviceId);
    // Preserve commands on a retained enrollment unless they use a permission
    // withdrawn by this decision. A replacement has its own independent scope.
    await this.ceilings.publishLocked(
      { orgId, deviceId },
      "device",
      requiresSignIn ||
        (withdrawn
          ? (rules, intent) =>
              withdrawn.hostTags.has(intent.tag) ||
              withdrawn.directories.some(
                (d) =>
                  (!intent.root_conversation_id ||
                    intent.root_conversation_id === d.root_conversation_id) &&
                  (!Array.isArray(rules?.writeRoots) || rules.writeRoots.includes(d.path)),
              )
          : false),
    );
    return { outcome: detail.outcome };
  }

  private async archiveRetiredMachine(
    db: typeof this.db.db,
    who: DeviceOwner,
    machineId: string | null,
    original: NonNullable<Awaited<ReturnType<typeof retirementSnapshot>>>["original"],
    legacy: string | null | undefined,
    archive: Record<string, unknown>,
    replacement: boolean,
    requiresSignIn: boolean,
  ) {
    const { orgId, deviceId, accountId } = who;
    if (
      original &&
      !original.archived &&
      machineId !== null &&
      (original.revoked_at || requiresSignIn)
    ) {
      const row = await db
        .updateTable("device_machines")
        .set({
          revoked_at: sql`coalesce(revoked_at, clock_timestamp())`,
          consent: null,
          consent_revision: null,
          legacy_settlement_fence: null,
          legacy_settlement_boot_id: null,
          legacy_retirement: JSON.stringify(archive),
          legacy_settlement_attempt: null,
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
      if (!replacement) {
        await db
          .updateTable("devices")
          .set({ logged_out_at: sql`clock_timestamp()` })
          .where("org_id", "=", orgId)
          .where("id", "=", deviceId)
          .execute();
        if (this.hints) publishConversationState(this.hints, accountId);
      }
      return;
    }
    if (original && legacy) {
      await db
        .updateTable("device_machines")
        .set({
          legacy_settlement_fence: null,
          legacy_settlement_boot_id: null,
          legacy_settlement_attempt: null,
        })
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("id", "=", original.id)
        .where("account_id", "=", accountId)
        .where("legacy_settlement_fence", "=", legacy)
        .where("revoked_at", "is", null)
        .returning("id")
        .executeTakeFirstOrThrow();
    }
  }

  private async revokeSignInAuthorities(
    db: typeof this.db.db,
    orgId: string,
    deviceId: string,
    revoke: (kind: string, id: string) => Promise<void>,
  ) {
    for (const [table, kind] of [
      ["device_delegations", "delegation"],
      ["device_person_modes", "person-mode"],
    ] as const) {
      const revoked = await db
        .updateTable(table)
        .set({ revoked_at: sql`clock_timestamp()`, revoked_reason: "retired" })
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("revoked_at", "is", null)
        .returning("id")
        .execute();
      for (const { id } of revoked) await revoke(kind, id);
    }
    const consents = await db
      .updateTable("device_owner_consents")
      .set({ revoked_at: sql`clock_timestamp()`, revoked_reason: "retired" })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .returning(["id", "kind"])
      .execute();
    for (const { id, kind } of consents) await revoke(consentAuthority(kind), id);
    await db
      .updateTable("device_projects")
      .set({ confirmed_at: null })
      .where("device_id", "=", deviceId)
      .execute();
  }
}
