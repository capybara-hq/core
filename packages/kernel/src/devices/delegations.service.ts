import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PermissionProfile } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { z } from "zod";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { OrgLock } from "../orgs/org-lock.js";
import { assertAuthorityWriteHeld } from "../sandbox/permission-authority-lock.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { changeAuthority } from "./grant-lifecycle.js";
import { ownedConversation, ownedTask } from "./live-delegation.js";
import { assertOutsideEnableSafe, readOutsideSwitch } from "./outside-switch.js";
import {
  type DeviceOwner,
  type Enrollment,
  requireEnrollment,
  staleDecision,
} from "./owner-consent.js";
import { type DelegationInput, type DeviceGrant, GrantScope } from "./owner-decisions.dto.js";
import { OwnerLock } from "./owner-lock.js";
import { withdrawAuthority } from "./withdraw-authority.js";

type GrantRequest = Omit<z.infer<typeof DeviceGrant>, "scope"> &
  z.infer<typeof DeviceGrant>["scope"];
type ModeDecision = {
  conversationId: string;
  profile: PermissionProfile;
  expectedProfileRevision: number;
  expectedGrantRevision?: number | undefined;
  grant?: z.infer<typeof DeviceGrant> | undefined;
  revoke?: { id: string; expectedRevision: number } | undefined;
};
@Injectable()
export class Delegations {
  constructor(
    @Inject(OrgLock) private readonly orgs: OrgLock,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ServiceNetworks) private readonly networks: ServiceNetworks,
    @Inject(OwnerLock) private readonly owners: OwnerLock,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
  ) {}
  private rows({ orgId, deviceId, accountId }: DeviceOwner) {
    return this.db
      .selectFrom("device_delegations")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", accountId);
  }
  @Transactional()
  async list(who: DeviceOwner) {
    await this.owners.lock(who);
    const rows = await this.rows(who)
      .select(["id", "revision", "scope", "conversation_id", "task_id", "revoked_at"])
      .select((eb) => {
        const profile = eb
          .selectFrom("conversations as c")
          .where("c.org_id", "=", who.orgId)
          .where("c.account_id", "=", who.accountId)
          .where("c.device_id", "=", who.deviceId)
          .where("c.deleted_at", "is", null)
          .whereRef("c.id", "=", "device_delegations.conversation_id");
        return [
          profile.select("c.title").as("conversationTitle"),
          eb
            .selectFrom("automations as t")
            .select("t.name")
            .where("t.org_id", "=", who.orgId)
            .where("t.account_id", "=", who.accountId)
            .where("t.deleted_at", "is", null)
            .whereRef("t.id", "=", "device_delegations.task_id")
            .as("taskTitle"),
          profile.select("c.permission_profile").as("profile"),
          profile.select("c.permission_revision").as("profileRevision"),
        ];
      })
      .distinctOn(["conversation_id", "task_id"])
      .orderBy("conversation_id")
      .orderBy("task_id")
      .orderBy("revision", "desc")
      .orderBy(sql`revoked_at IS NULL`, "desc")
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .execute();
    // Include descendant work and earlier lineages of this target even after re-entry.
    const pending = await this.db
      .selectFrom("device_work_bindings as b")
      .innerJoin("device_work_dependencies as dep", (j) =>
        j.onRef("dep.org_id", "=", "b.org_id").onRef("dep.binding_id", "=", "b.id"),
      )
      .leftJoin("device_delegations as g", (j) =>
        j
          .onRef("g.org_id", "=", "b.org_id")
          .onRef("g.device_id", "=", "b.device_id")
          .onRef("g.account_id", "=", "b.account_id")
          .onRef("g.id", "=", "dep.authority_id")
          .on("dep.authority_kind", "=", "delegation"),
      )
      .leftJoin("conversation_device_directories as d", (j) =>
        j
          .onRef("d.org_id", "=", "b.org_id")
          .onRef("d.device_id", "=", "b.device_id")
          .onRef("d.id", "=", "dep.authority_id")
          .on("dep.authority_kind", "=", "directory"),
      )
      .select(["g.conversation_id", "g.task_id", "d.root_conversation_id"])
      .where("b.org_id", "=", who.orgId)
      .where("b.device_id", "=", who.deviceId)
      .where("b.account_id", "=", who.accountId)
      .where("b.status", "=", "stopping")
      .distinct()
      .execute();
    const roots = new Set(pending.map((b) => b.conversation_id ?? b.root_conversation_id));
    const tasks = new Set(pending.map((b) => b.task_id));
    return {
      delegations: rows.map((r) => ({
        id: r.id,
        revision: r.revision,
        scope: r.scope,
        conversationId: r.conversation_id,
        taskId: r.task_id,
        targetTitle: r.task_id ? r.taskTitle : r.conversationTitle,
        revokedAt: r.revoked_at,
        profile: r.profile,
        profileRevision: r.profileRevision,
        stopPending: r.task_id ? tasks.has(r.task_id) : roots.has(r.conversation_id),
      })),
    };
  }
  @Transactional({ propagation: "mandatory" })
  async lockProfileDevice({ orgId, accountId, deviceId }: DeviceOwner) {
    await this.orgs.lockAndAuthorize(orgId, accountId, "approvals.decide");
    const device = await this.db
      .selectFrom("devices")
      .select(["owner_kind", "owner_account_id"])
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("deleted_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!device) throw new ApiError("device.not_found", "Device not found");
    return device.owner_kind === "personal" && device.owner_account_id === accountId;
  }
  @Transactional({ propagation: "mandatory" })
  async setModeLocked(who: DeviceOwner, input: ModeDecision) {
    const { conversationId, profile, grant, revoke } = input;
    const subject = {
      orgId: who.orgId,
      deviceId: who.deviceId,
      rootConversationId: conversationId,
    };
    assertAuthorityWriteHeld(subject, "root");
    const row = await ownedConversation(this.db.db, who, conversationId)
      .select("permission_revision")
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!row || row.permission_revision !== input.expectedProfileRevision) throw staleDecision();
    if (profile === "request-approval") {
      const prior = await this.rows(who)
        .select(["id", "revision", "revoked_at"])
        .where("conversation_id", "=", conversationId)
        .orderBy("revision", "desc")
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (
        revoke &&
        (!prior ||
          prior.id !== revoke.id ||
          prior.revoked_at ||
          prior.revision !== revoke.expectedRevision)
      )
        throw staleDecision();
      // Turning off needs no live enrollment, ceiling or resubmitted scope.
      if (
        !revoke &&
        input.expectedGrantRevision !== undefined &&
        input.expectedGrantRevision !== (prior?.revision ?? 0)
      )
        throw staleDecision();
      await withdrawAuthority(
        this.db.db,
        this.outbox,
        { orgId: who.orgId, rootConversationId: conversationId, autoOnly: true },
        "owner",
      );
      return;
    }
    if (!grant)
      throw new ApiError("delegation_required", "Confirm the device scope with this profile.", [
        { deviceId: who.deviceId },
      ]);
    const { scope, ...enrollment } = grant;
    return this.writeGrant(who, {
      ...enrollment,
      ...scope,
      conversationId,
      profile,
      expectedProfileRevision: input.expectedProfileRevision,
    });
  }
  async revokeTarget(who: DeviceOwner, id: string, expectedRevision: number) {
    const row = await this.rows(who)
      .select("conversation_id")
      .where("id", "=", id)
      .where("revision", "=", expectedRevision)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    if (!row) throw staleDecision();
    return row.conversation_id;
  }
  @Transactional()
  async grant(who: DeviceOwner, input: z.infer<typeof DelegationInput>) {
    await this.owners.lock(who);
    if (!input.taskId || input.conversationId) throw staleDecision();
    return this.writeGrant(who, input);
  }
  /** Check a new conversation's grant without writing it. Release the locks before device work. */
  @Transactional()
  async preflightInitial(who: DeviceOwner, grant: z.infer<typeof DeviceGrant>): Promise<void> {
    await this.owners.lock(who);
    const { scope, ...rest } = grant;
    const input = { ...rest, ...scope };
    const enrollment = await requireEnrollment(this.db.db, who, input);
    await this.checkedScope(who, input, enrollment);
    await this.outsideEnableRevision(who, input);
  }

  private async checkedScope(
    who: DeviceOwner,
    input: GrantRequest,
    { machineId, ceiling }: Enrollment,
    taskRevision?: number,
  ) {
    const { kinds, directories, hosts, services, serviceScopes } = input;
    const unique = <T extends string>(v: T[]) => [...new Set(v)].sort();
    const parsed = GrantScope.safeParse({
      kinds: unique(kinds),
      directories: unique(directories),
      hosts: unique(hosts),
      services: unique(services),
      serviceScopes,
      machineId,
      epoch: ceiling.epoch,
      ...(taskRevision !== undefined && { taskRevision }),
    });
    if (!parsed.success) throw new ApiError("validation_failed", "Choose a valid device scope.");
    const scope = parsed.data;
    const declared = await this.owners.declarations(who);
    if (
      (kinds.includes("private-host") && !declared.privateHosts) ||
      (kinds.includes("outside-sandbox") && !declared.outsideSandbox) ||
      (kinds.includes("host-service") && !declared.hostServices)
    )
      throw staleDecision();
    if (
      (kinds.includes("outside-sandbox") && !ceiling.outsideSandbox) ||
      (services.length && !ceiling.hostServices)
    )
      throw staleDecision();
    return scope;
  }

  /** Only the locked, continuous prior grant of this exact target was reviewed. */
  private async outsideEnableRevision(
    who: DeviceOwner,
    input: GrantRequest,
    prior?: { id: string; revision: number },
  ): Promise<number | undefined> {
    const review = input.outsideConsent;
    if (!input.kinds.includes("outside-sandbox")) {
      if (review) throw staleDecision();
      return undefined;
    }
    const current = await readOutsideSwitch(this.db.db, who, input);
    if (review && (review.enabled !== current.enabled || review.revision !== current.revision))
      throw staleDecision();
    if (current.enabled) return undefined;
    if (!review || review.enabled || !review.enable) throw staleDecision();
    await assertOutsideEnableSafe(this.db.db, who, input, prior);
    return current.revision + 1;
  }

  private async checkedTask(
    who: DeviceOwner,
    input: z.infer<typeof DelegationInput>,
  ): Promise<Awaited<ReturnType<typeof ownedTask>>> {
    if (!input.taskId) return undefined;
    const task = await ownedTask(this.db.db, who, input.taskId, true);
    if (!task) throw new ApiError("not_found", "The target is unavailable on this device.");
    if (
      task.updated_at.toISOString() !== input.taskUpdatedAt ||
      task.device_grant_revision !== input.expectedTaskRevision
    )
      throw staleDecision();
    return task;
  }

  private async writeGrant(who: DeviceOwner, input: z.infer<typeof DelegationInput>) {
    const enrollment = await requireEnrollment(this.db.db, who, input);
    const { machineId, ceiling } = enrollment;
    const { taskId, conversationId, expectedRevision } = input;
    const { orgId, deviceId, accountId } = who;
    const task = await this.checkedTask(who, input);
    const scope = await this.checkedScope(who, input, enrollment, task?.device_grant_revision);
    const prior = await this.rows(who)
      .select(["id", "revision", "revoked_at", "scope"])
      .where(taskId ? "task_id" : "conversation_id", "=", taskId ?? conversationId ?? "")
      .orderBy("revision", "desc")
      .orderBy(sql`revoked_at IS NULL`, "desc")
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(1)
      .forUpdate()
      .executeTakeFirst();
    if ((prior?.revision ?? 0) !== expectedRevision) throw staleDecision();
    const { now } = await this.db.db
      .selectNoFrom(sql<Date>`clock_timestamp()`.as("now"))
      .executeTakeFirstOrThrow();

    const previous = GrantScope.safeParse(prior?.scope);
    const continuous =
      previous.success &&
      previous.data.machineId === machineId &&
      previous.data.epoch === ceiling.epoch &&
      previous.data.taskRevision === scope.taskRevision;
    const active = prior && !prior.revoked_at && continuous;
    const unchanged = active && isDeepStrictEqual(previous.data, scope);
    const id = active ? prior.id : randomUUID();
    const revision = unchanged ? expectedRevision : expectedRevision + 1;
    const enableRevision = await this.outsideEnableRevision(who, input, active ? prior : undefined);
    if (enableRevision !== undefined) {
      await this.recordOutsideConsent(who, machineId, ceiling.epoch, enableRevision, {
        conversationId,
        taskId,
        grantId: id,
        grantRevision: revision,
      });
    }
    if (unchanged) return { delegation: { id, revision, scope, taskId, conversationId } };
    if (prior && !prior.revoked_at && !active)
      await this.retire(who, prior.id, "authority_changed");
    const detail = {
      deviceId,
      accountId,
      machineId,
      conversationId,
      taskId,
      revision,
      scope,
      source: "session",
      reason: "owner",
    };
    const values = {
      scope: JSON.stringify(scope),
      revision,
      starts_at: now,
      decision: JSON.stringify(detail),
    };
    await this.upsertDelegationRow(who, id, Boolean(active), { conversationId, taskId }, values);
    const next = {
      ...who,
      id,
      scope,
      revision,
      ...(taskId ? { taskId } : { conversationId: conversationId ?? "" }),
    };
    if (active) {
      await changeAuthority(
        this.db.db,
        this.outbox,
        orgId,
        "delegation",
        id,
        "scope_changed",
        next,
      );
    }
    if (active || conversationId) await this.networks.invalidate(orgId, deviceId);
    if (taskId && input.outsideConsent?.enabled !== false)
      await this.ceilings.publishLocked({ orgId, deviceId }, "device", false);
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: active ? "device.delegation_scope_changed" : "device.delegation_granted",
      target: id,
      detail,
    });
    return { delegation: { id, revision, scope, taskId, conversationId } };
  }

  private async recordOutsideConsent(
    who: DeviceOwner,
    machineId: string,
    epoch: string,
    enableRevision: number,
    meta: {
      conversationId: string | undefined;
      taskId: string | undefined;
      grantId: string;
      grantRevision: number;
    },
  ) {
    const { orgId, deviceId, accountId } = who;
    const consentId = randomUUID();
    const decision = {
      deviceId,
      machineId,
      epoch,
      kind: "outsideSandbox",
      enabled: true,
      revision: enableRevision,
      source: "session",
      conversationId: meta.conversationId,
      taskId: meta.taskId,
      grantId: meta.grantId,
      grantRevision: meta.grantRevision,
    };
    await this.db
      .insertInto("device_owner_consents")
      .values({
        id: consentId,
        org_id: orgId,
        device_id: deviceId,
        account_id: accountId,
        machine_id: machineId,
        epoch,
        kind: "outsideSandbox",
        revision: decision.revision,
        decision: JSON.stringify(decision),
      })
      .execute();
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: "device.owner_consent_changed",
      target: consentId,
      detail: decision,
    });
    await this.ceilings.publishLocked({ orgId, deviceId }, "device", false);
  }

  private async upsertDelegationRow(
    who: DeviceOwner,
    id: string,
    active: boolean,
    target: { conversationId: string | undefined; taskId: string | undefined },
    values: { scope: string; revision: number; starts_at: Date; decision: string },
  ) {
    const { orgId, deviceId, accountId } = who;
    if (active) {
      await this.db
        .updateTable("device_delegations")
        .set(values)
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .execute();
    } else {
      await this.db
        .insertInto("device_delegations")
        .values({
          ...values,
          id,
          org_id: orgId,
          account_id: accountId,
          device_id: deviceId,
          conversation_id: target.conversationId ?? null,
          task_id: target.taskId ?? null,
        })
        .execute();
    }
  }
  @Transactional()
  async revoke(who: DeviceOwner, id: string, expectedRevision: number) {
    await this.owners.lock(who);
    const row = await this.rows(who)
      .select("task_id")
      .where("id", "=", id)
      .where("task_id", "is not", null)
      .where("revision", "=", expectedRevision)
      .where("revoked_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!row?.task_id) throw staleDecision();
    await withdrawAuthority(
      this.db.db,
      this.outbox,
      { orgId: who.orgId, taskId: row.task_id, accountId: who.accountId, grantId: id },
      "owner",
    );
    await this.ceilings.publishLocked(
      { orgId: who.orgId, deviceId: who.deviceId },
      "device",
      false,
    );
  }
  private async retire({ orgId, accountId, deviceId }: DeviceOwner, id: string, reason: string) {
    const retired = await this.db
      .updateTable("device_delegations")
      .set({
        revoked_at: sql`clock_timestamp()`,
        revoked_reason: reason,
      })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .returning(["revision", "scope", "conversation_id", "task_id"])
      .executeTakeFirstOrThrow();
    await changeAuthority(this.db.db, this.outbox, orgId, "delegation", id, reason);
    await this.networks.invalidate(orgId, deviceId);
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: "device.delegation_revoked",
      target: id,
      detail: {
        deviceId,
        reason,
        revision: retired.revision,
        scope: retired.scope,
        conversationId: retired.conversation_id,
        taskId: retired.task_id,
      },
    });
  }
}
