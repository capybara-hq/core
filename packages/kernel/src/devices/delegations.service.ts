import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { z } from "zod";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { changeAuthority, scheduleGrant } from "./grant-lifecycle.js";
import { ownedConversation, ownedTask } from "./live-delegation.js";
import { type DeviceOwner, requireEnrollment, staleDecision } from "./owner-consent.js";
import { type DelegationInput, GrantScope } from "./owner-decisions.dto.js";
import { OwnerLock } from "./owner-lock.js";

function requireExpiry(expiry: Date | null): Date {
  if (!expiry) throw staleDecision();
  return expiry;
}

@Injectable()
export class Delegations {
  constructor(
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
        })),
    };
  }
  @Transactional()
  async grant(who: DeviceOwner, input: z.infer<typeof DelegationInput>) {
    await this.owners.lock(who);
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
    if (
      taskId
        ? !task
        : !(await ownedConversation(this.db.db, who, conversationId ?? "")
            .forShare()
            .executeTakeFirst())
    )
      throw new ApiError("not_found", "The target is unavailable on this device.");
    if (task && task.updated_at.toISOString() !== taskUpdatedAt) throw staleDecision();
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
    await this.ceilings.publishLocked({ orgId, deviceId }, "device", false);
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
  @Transactional({ propagation: "mandatory" })
  async revokeConversationLocked(who: DeviceOwner, rootConversationId: string) {
    const row = await this.rows(who)
      .select("id")
      .where("conversation_id", "=", rootConversationId)
      .where("revoked_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return false;
    await this.retire(who, row.id, "owner");
    await this.ceilings.publishLocked(
      { orgId: who.orgId, deviceId: who.deviceId, rootConversationId },
      "root",
      false,
    );
    return true;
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
