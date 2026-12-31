import { createHash } from "node:crypto";
import { sql } from "kysely";
import type { LocalOwner } from "../../../device-access/host-decisions.js";
import { decisionSessionAccountId, type Principal } from "../../../identity/principal.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";

// 0234 and 0290 track deployment grants and config, org switches, overrides,
// and owner/location changes, including a change followed by restoration.
// Use a scalar subquery so the final slot predicate shares this snapshot.
export function localReadHistory(db: KernelDb, who: LocalOwner) {
  const changes = db
    .selectFrom("device_listing_changes")
    .select(
      sql<string>`jsonb_agg(jsonb_build_array(kind, key, seq::text) order by kind, key)::text`.as(
        "versions",
      ),
    )
    .where("org_id", "=", who.orgId)
    .where((eb) =>
      eb.or([
        eb.and([eb("kind", "=", "provider"), eb("key", "in", ["local-agents", "device-local"])]),
        eb.and([eb("kind", "=", "device"), eb("key", "=", who.deviceId)]),
        eb.and([eb("kind", "=", "conversation"), eb("key", "=", who.conversationId)]),
      ]),
    );
  return db
    .selectFrom("extension_grant_epoch")
    .where("id", "=", 1)
    .select(sql<string>`epoch::text || '/' || coalesce((${changes}), '')`.as("history"));
}

// Caller checked org and transaction. Take shared locks in org, membership,
// account, session order, before any device or conversation locks. A session
// refresh can supersede a read but can never extend its authority.
export async function lockReadOwner(
  db: KernelDb,
  { orgId, accountId, deviceId, conversationId }: LocalOwner,
  actor: Principal,
  requestId: string,
) {
  const owner = decisionSessionAccountId(actor);
  if (actor.kind !== "user" || actor.via !== "session" || owner !== accountId) return;
  const sessionId = actor.sessionId;
  const org = await db
    .selectFrom("orgs")
    .select(sql<string>`xmin::text`.as("version"))
    .where("id", "=", orgId)
    .where("deleted_at", "is", null)
    .forShare()
    .executeTakeFirst();
  if (!org) return;
  const member = await db
    .selectFrom("memberships")
    .select(["role", sql<string>`xmin::text`.as("version")])
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .forShare()
    .executeTakeFirst();
  if (!member) return;
  const account = await db
    .selectFrom("accounts")
    .select(sql<string>`xmin::text`.as("version"))
    .where("id", "=", accountId)
    .where("status", "=", "active")
    .where("must_change_password", "=", false)
    .where("erasure_requested", "=", false)
    .forShare()
    .executeTakeFirst();
  if (!account) return;
  const session = await db
    .selectFrom("sessions")
    .select(["expires_at", sql<string>`xmin::text`.as("version")])
    .where("id", "=", sessionId)
    .where("account_id", "=", accountId)
    .where("revoked_at", "is", null)
    .where("expires_at", ">", sql<Date>`clock_timestamp()`)
    .forShare()
    // Emergency containment locks the session first, then the account.
    // Decline a contested session instead of waiting in the opposite order.
    .skipLocked()
    .executeTakeFirst();
  if (!session) return;

  const snapshot = await localReadHistory(db, {
    orgId,
    accountId,
    conversationId,
    deviceId,
  }).executeTakeFirst();
  if (!snapshot?.history) return;
  const { history } = snapshot;
  // Compare row versions only within the short-lived slot. Keep the raw
  // session ID out of the slot, provider input and device request.
  const stamp = createHash("sha256")
    .update(
      JSON.stringify([
        requestId,
        deviceId,
        conversationId,
        orgId,
        org.version,
        accountId,
        member.role,
        member.version,
        account.version,
        sessionId,
        session.version,
        history,
        session.expires_at,
      ]),
    )
    .digest("hex");
  return { stamp, expiresAt: session.expires_at, history };
}
