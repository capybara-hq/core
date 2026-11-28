import { randomUUID } from "node:crypto";
import type { SiteAccessAction, SiteGrantView } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";

const MAX_SITE_GRANTS_PER_ROOT = 20;
const SITE_GRANT_TTL_HOURS = 24;
const ENDED_RETENTION_DAYS = 30;
const PURGE_BATCH = 500;

export interface SiteGrantScope {
  orgId: string;
  deviceId: string;
  /** The service id is `<extension>.<name>`. */
  serviceId: string;
  rootConversationId: string;
}

export interface SiteGrantKey extends SiteGrantScope {
  origin: string;
  action: SiteAccessAction;
}

function viewOf(row: {
  origin: string;
  action: SiteAccessAction;
  expires_at: Date;
}): SiteGrantView {
  return {
    origin: row.origin,
    action: row.action,
    source: "human",
    expiresAt: row.expires_at.toISOString(),
  };
}

function tupleOf(key: SiteGrantKey) {
  return {
    org_id: key.orgId,
    device_id: key.deviceId,
    service_id: key.serviceId,
    conversation_id: key.rootConversationId,
    origin: key.origin,
    action: key.action,
  };
}

/** Call in the deleting transaction, after locking the conversation. */
export function revokeSiteGrantsOfConversation(
  db: KernelSchemaDb,
  scope: { orgId: string; rootConversationId: string },
): Promise<void> {
  return revokeGrants(db, { ...scope, reason: "conversation-deleted" });
}

/** Call in the transaction that deletes the device, including its owner's offboarding. */
export function revokeSiteGrantsOfDevice(
  db: KernelSchemaDb,
  scope: { orgId: string; deviceId: string },
): Promise<void> {
  return revokeGrants(db, { ...scope, reason: "device-deleted" });
}

/** Call in the transaction disabling the extension in the org or removing its permission. */
export function revokeSiteGrantsOfExtension(
  db: KernelSchemaDb,
  scope: { orgId: string; extensionName: string },
): Promise<void> {
  return revokeGrants(db, { ...scope, reason: "extension-unavailable" });
}

/** Revoke an extension's grants when deployment state or its approved capability changes. */
export async function revokeSiteGrantsOfExtensionEverywhere(
  db: KernelSchemaDb,
  extensionName: string,
): Promise<void> {
  await asPlatform("revoke site grants for a deployment extension change", async () => {
    // org-filter: deployment-wide extension changes affect its grants in every organization
    const orgs = await db
      .selectFrom("device_site_grants")
      .select("org_id")
      .distinct()
      .where(sql<boolean>`starts_with(service_id, ${`${extensionName}.`})`)
      .where("revoked_at", "is", null)
      .execute();
    for (const { org_id: orgId } of orgs) {
      await revokeSiteGrantsOfExtension(db, { orgId, extensionName });
    }
  });
}

async function revokeGrants(
  db: KernelSchemaDb,
  change: { orgId: string } & (
    | { reason: "conversation-deleted"; rootConversationId: string }
    | { reason: "device-deleted"; deviceId: string }
    | { reason: "extension-unavailable"; extensionName: string }
    | { reason: "owner-revoked"; key: SiteGrantKey; actorAccountId: string }
  ),
): Promise<void> {
  let update = db
    .updateTable("device_site_grants")
    .set({ revoked_at: sql<Date>`now()` })
    .where("org_id", "=", change.orgId)
    .where("revoked_at", "is", null)
    .where("expires_at", ">", sql<Date>`now()`);
  switch (change.reason) {
    case "conversation-deleted":
      update = update.where("conversation_id", "=", change.rootConversationId);
      break;
    case "device-deleted":
      update = update.where("device_id", "=", change.deviceId);
      break;
    case "extension-unavailable":
      update = update.where(sql<boolean>`starts_with(service_id, ${`${change.extensionName}.`})`);
      break;
    case "owner-revoked":
      update = update.where((eb) => eb.and(tupleOf(change.key)));
      break;
  }
  const rows = await update
    .returning(["id", "device_id", "service_id", "conversation_id", "origin", "action"])
    .execute();
  for (const row of rows) {
    await audit(db, {
      actorAccountId: change.reason === "owner-revoked" ? change.actorAccountId : null,
      orgId: change.orgId,
      action: "device.site_revoked",
      target: row.device_id,
      detail: {
        grantId: row.id,
        deviceId: row.device_id,
        serviceId: row.service_id,
        conversationId: row.conversation_id,
        origin: row.origin,
        action: row.action,
        reason: change.reason,
      },
    });
  }
}

/** PostgreSQL is the only grant store. A device gets the live set with one request. */
@Injectable()
export class DeviceSiteGrants {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  /** Callers resolve the root and check the owner, service permission and attended status. */
  async liveForRoot(scope: SiteGrantScope): Promise<SiteGrantView[]> {
    const rows = await this.liveRootQuery(scope)
      .where("device_id", "=", scope.deviceId)
      .where("service_id", "=", scope.serviceId)
      .select(["origin", "action", "expires_at"])
      .orderBy("origin")
      .orderBy("action")
      .execute();
    return rows.map(viewOf);
  }

  /** Advisory offer for an approval card; issuance rechecks the cap under the root row lock. */
  async canGrant(key: SiteGrantKey): Promise<boolean> {
    const rows = await this.liveRootQuery(key)
      .select(["device_id", "service_id", "origin", "action"])
      .execute();
    return (
      rows.length < MAX_SITE_GRANTS_PER_ROOT ||
      rows.some(
        (row) =>
          row.device_id === key.deviceId &&
          row.service_id === key.serviceId &&
          row.origin === key.origin &&
          row.action === key.action,
      )
    );
  }

  /** Joins the human approval transaction. A full root can still approve the current call once. */
  @Transactional({ propagation: "mandatory" })
  async grantIn(
    key: SiteGrantKey,
    by: { approvalId: string; actorAccountId: string },
  ): Promise<SiteGrantView | null> {
    await this.lockOwnedRoot(key, by.actorAccountId);

    const existing = await this.liveRootQuery(key)
      .where((eb) => eb.and(tupleOf(key)))
      .select(["origin", "action", "expires_at"])
      .executeTakeFirst();
    if (existing) return viewOf(existing);
    if (!(await this.canGrant(key))) return null;

    // Retire an expired row of this tuple to free its partial unique index entry.
    await this.db
      .updateTable("device_site_grants")
      .set({ revoked_at: sql<Date>`expires_at` })
      .where("org_id", "=", key.orgId)
      .where((eb) => eb.and(tupleOf(key)))
      .where("revoked_at", "is", null)
      .where("expires_at", "<=", sql<Date>`now()`)
      .execute();
    const row = await this.db
      .insertInto("device_site_grants")
      .values({
        ...tupleOf(key),
        id: randomUUID(),
        approval_id: by.approvalId,
        expires_at: sql<Date>`now() + make_interval(hours => ${SITE_GRANT_TTL_HOURS})`,
      })
      .onConflict((oc) => oc.column("approval_id").doNothing())
      .returning(["id", "origin", "action", "expires_at"])
      .executeTakeFirst();
    if (!row) return null;

    const view = viewOf(row);
    await audit(this.db.db, {
      actorAccountId: by.actorAccountId,
      orgId: key.orgId,
      action: "device.site_granted",
      target: key.deviceId,
      detail: {
        ...view,
        grantId: row.id,
        deviceId: key.deviceId,
        serviceId: key.serviceId,
        conversationId: key.rootConversationId,
        approvalId: by.approvalId,
      },
    });
    return view;
  }

  @Transactional()
  async revoke(key: SiteGrantKey, actorAccountId: string): Promise<void> {
    await this.lockOwnedRoot(key, actorAccountId);
    await revokeGrants(this.db.db, {
      orgId: key.orgId,
      key,
      actorAccountId,
      reason: "owner-revoked",
    });
  }

  /** Expiry is enforced on reads; maintenance only removes old records. */
  purgeEnded(): Promise<number> {
    return asPlatform("site grant retention sweep", () => this.purgeEndedIn());
  }

  @Transactional()
  private async purgeEndedIn(): Promise<number> {
    const ended = sql<Date>`least(expires_at, revoked_at)`;
    // org-filter: the retention sweep over every org's ended grants, entered under asPlatform by
    // purgeEnded; the rows are already excluded from authorization reads
    const { numDeletedRows } = await this.db
      .deleteFrom("device_site_grants")
      .where("id", "in", (qb) =>
        qb
          .selectFrom("device_site_grants")
          .select("id")
          .where(ended, "<=", sql<Date>`now() - make_interval(days => ${ENDED_RETENTION_DAYS})`)
          .orderBy(ended)
          .orderBy("id")
          .limit(PURGE_BATCH)
          .forUpdate()
          .skipLocked(),
      )
      .executeTakeFirstOrThrow();
    return Number(numDeletedRows);
  }

  private liveRootQuery(scope: SiteGrantScope) {
    return this.db
      .selectFrom("device_site_grants")
      .where("org_id", "=", scope.orgId)
      .where("conversation_id", "=", scope.rootConversationId)
      .where("revoked_at", "is", null)
      .where("expires_at", ">", sql<Date>`now()`);
  }

  private async lockOwnedRoot(scope: SiteGrantScope, actorAccountId: string): Promise<void> {
    // The run fence and deletion also take the root row before touching grants. This serializes
    // the live count across services, and a root deleted while issuance waited is refused.
    const root = await this.db
      .selectFrom("conversations")
      .innerJoin("devices", (join) =>
        join
          .onRef("devices.id", "=", "conversations.device_id")
          .onRef("devices.org_id", "=", "conversations.org_id"),
      )
      .select("conversations.id")
      .where("conversations.org_id", "=", scope.orgId)
      .where("conversations.id", "=", scope.rootConversationId)
      .where("conversations.device_id", "=", scope.deviceId)
      .where("conversations.account_id", "=", actorAccountId)
      .where("conversations.parent_conversation_id", "is", null)
      .where("conversations.deleted_at", "is", null)
      .where("devices.owner_kind", "=", "personal")
      .where("devices.owner_account_id", "=", actorAccountId)
      .where("devices.deleted_at", "is", null)
      .forNoKeyUpdate("conversations")
      .executeTakeFirst();
    if (!root)
      throw new ApiError(
        "conversation.not_found",
        "The owner's conversation or personal device is unavailable",
      );
  }
}
