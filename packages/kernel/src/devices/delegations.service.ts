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
import { changeAuthority, scheduleGrant } from "./grant-lifecycle.js";
import { ownedConversation, ownedTask } from "./live-delegation.js";
import { type DeviceOwner, requireEnrollment, staleDecision } from "./owner-consent.js";
import { type DelegationInput, type DeviceGrant, GrantScope } from "./owner-decisions.dto.js";
import { OwnerLock } from "./owner-lock.js";
import { withdrawAuthority } from "./withdraw-authority.js";

function requireExpiry(expiry: Date | null): Date {
  if (!expiry) throw staleDecision();
  return expiry;
}

type ModeDecision = {
  conversationId: string;
  profile: PermissionProfile;
  expectedProfileRevision: number;
  grant?: z.infer<typeof DeviceGrant> | undefined;
  revoke?: { id: string; expectedRevision: number } | undefined;
  expiresAt?: number | undefined;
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
      .select(["id", "revision", "scope", "conversation_id", "task_id", "expires_at", "revoked_at"])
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
      delegations: rows
        .filter((r) => !r.revoked_at || r.expires_at !== null)
        .map((r) => ({
          id: r.id,
          revision: r.revision,
          scope: r.scope,
          conversationId: r.conversation_id,
          taskId: r.task_id,
          expiresAt: requireExpiry(r.expires_at).getTime(),
          revokedAt: r.revoked_at,
          stopPending: r.task_id ? tasks.has(r.task_id) : roots.has(r.conversation_id),
        })),
    };
  }
  @Transactional({ propagation: "mandatory" })
  async lockOwner({ orgId, accountId, deviceId }: DeviceOwner) {
    await this.orgs.lockAndAuthorize(orgId, accountId, "approvals.decide");
    const device = await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!device) throw new ApiError("device.not_found", "Device not found");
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
        .select(["id", "revision", "revoked_at", "scope"])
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
      if (grant) {
        if ((prior?.revision ?? 0) !== grant.expectedRevision) throw staleDecision();
        // Withdrawal must remain possible offline or after local consent disappears.
        if (prior && !prior.revoked_at) {
          const bound = GrantScope.safeParse(prior.scope);
          if (
            !bound.success ||
            bound.data.machineId !== grant.machineId ||
            bound.data.epoch !== grant.epoch
          )
            throw staleDecision();
        }
      }
      if (!grant && !revoke && prior && !prior.revoked_at) throw staleDecision();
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
      expiresAt: input.expiresAt ?? Date.now() + 86400000,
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
  private async writeGrant(who: DeviceOwner, input: z.infer<typeof DelegationInput>) {
    const { machineId, ceiling } = await requireEnrollment(this.db.db, who, input);
    const {
      taskId,
      conversationId,
      taskUpdatedAt,
      expectedRevision,
      expiresAt,
      kinds,
      directories,
      hosts,
      services,
      serviceScopes,
    } = input;
    const { orgId, deviceId, accountId } = who;
    const task = taskId ? await ownedTask(this.db.db, who, taskId, true) : undefined;
    if (taskId && !task)
      throw new ApiError("not_found", "The target is unavailable on this device.");
    if (
      task &&
      (task.updated_at.toISOString() !== taskUpdatedAt ||
        task.device_grant_revision !== input.expectedTaskRevision)
    )
      throw staleDecision();
    const unique = <T extends string>(v: T[]) => [...new Set(v)].sort();
    const parsed = GrantScope.safeParse({
      kinds: unique(kinds),
      directories: unique(directories),
      hosts: unique(hosts),
      services: unique(services),
      serviceScopes,
      machineId,
      epoch: ceiling.epoch,
      ...(task && { taskRevision: task.device_grant_revision }),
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
    const prior = await this.rows(who)
      .select(["id", "revision", "revoked_at", "expires_at", "scope"])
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
    if (expiresAt <= now.getTime() || expiresAt - now.getTime() > (taskId ? 30 : 1) * 86400000)
      throw new ApiError("validation_failed", "Choose a future expiry within the grant limit.");
    const previous = GrantScope.safeParse(prior?.scope);
    const continuous =
      previous.success &&
      previous.data.machineId === machineId &&
      previous.data.epoch === ceiling.epoch &&
      previous.data.taskRevision === scope.taskRevision;
    const active =
      prior && !prior.revoked_at && requireExpiry(prior.expires_at) > now && continuous;
    if (active && isDeepStrictEqual(previous.data, scope))
      return {
        delegation: {
          id: prior.id,
          revision: prior.revision,
          scope,
          expiresAt: requireExpiry(prior.expires_at).getTime(),
          taskId,
          conversationId,
        },
      };
    if (prior && !prior.revoked_at && !active)
      await this.retire(
        who,
        prior.id,
        requireExpiry(prior.expires_at) <= now ? "expired" : "authority_changed",
      );
    const id = active ? prior.id : randomUUID(),
      revision = expectedRevision + 1;
    const detail = {
      deviceId,
      accountId,
      machineId,
      conversationId,
      taskId,
      revision,
      scope,
      expiresAt,
      source: "session",
    };
    const values = {
      scope: JSON.stringify(scope),
      revision,
      starts_at: now,
      expires_at: new Date(expiresAt),
      decision: JSON.stringify(detail),
    };
    if (active)
      await this.db
        .updateTable("device_delegations")
        .set(values)
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .execute();
    else
      await this.db
        .insertInto("device_delegations")
        .values({
          ...values,
          id,
          org_id: orgId,
          account_id: accountId,
          device_id: deviceId,
          conversation_id: conversationId ?? null,
          task_id: taskId ?? null,
        })
        .execute();
    const next = {
      ...who,
      id,
      scope,
      revision,
      expiresAt: values.expires_at,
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
      await this.networks.invalidate(orgId, deviceId);
    }
    await scheduleGrant(this.outbox, next);
    if (taskId) await this.ceilings.publishLocked({ orgId, deviceId }, "device", false);
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: active ? "device.delegation_renewed" : "device.delegation_granted",
      target: id,
      detail,
    });
    return { delegation: { id, revision, scope, expiresAt, taskId, conversationId } };
  }
  @Transactional()
  async revoke(who: DeviceOwner, id: string, expectedRevision: number) {
    await this.owners.lock(who);
    const row = await this.rows(who)
      .select("id")
      .where("id", "=", id)
      .where("task_id", "is not", null)
      .where("revision", "=", expectedRevision)
      .where("revoked_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw staleDecision();
    await this.retire(who, id, "owner");
    await this.ceilings.publishLocked(
      { orgId: who.orgId, deviceId: who.deviceId },
      "device",
      false,
    );
  }
  private async retire({ orgId, accountId, deviceId }: DeviceOwner, id: string, reason: string) {
    await this.db
      .updateTable("device_delegations")
      // A delayed renewal must fail against the last live revision after a withdrawal.
      // Expiry inside grant() already advances the revision on the new lineage.
      .set({
        revoked_at: sql`clock_timestamp()`,
        revoked_reason: reason,
        ...(reason === "owner" && { revision: sql<number>`revision + 1` }),
      })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .execute();
    await changeAuthority(this.db.db, this.outbox, orgId, "delegation", id, reason);
    await this.networks.invalidate(orgId, deviceId);
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: "device.delegation_revoked",
      target: id,
      detail: { deviceId, reason },
    });
  }
}
