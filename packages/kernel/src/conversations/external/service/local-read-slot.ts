import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { LocalOwner } from "../../../device-access/host-decisions.js";
import { lockHostDevice } from "../../../device-access/host-gate.js";
import type { LocalReadMethod } from "../../../device-access/local-read-person.js";
import type { Principal } from "../../../identity/principal.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import { currentScope } from "../../../infra/database/org-scope.js";
import { currentStore } from "../../../infra/database/transaction-host.js";
import {
  assertAuthorityHeld,
  type PermissionAuthorityLock,
} from "../../../sandbox/permission-authority-lock.js";
import { localReadHistory, lockReadOwner } from "./local-read-owner.js";
import { lockLiveConversation } from "./shared.js";

export type LocalReadSlot = Readonly<
  LocalOwner & {
    method: LocalReadMethod;
    ownerStamp: string;
    sequence: string;
    requestId: string;
    expiresAt: number;
  }
>;

function scoped(db: KernelDb, who: LocalOwner, method: LocalReadMethod) {
  const scope = currentScope();
  return (
    scope?.kind === "org" &&
    scope.orgId === who.orgId &&
    currentStore()?.pool === db.pool &&
    (method === "readLocalCommands" || method === "readLocalGoal")
  );
}

async function liveOwner(db: KernelDb, who: LocalOwner, method: LocalReadMethod) {
  const { orgId, deviceId, accountId, conversationId } = who;
  assertAuthorityHeld("device", deviceId);
  const device = await db
    .selectFrom("devices")
    .select("id")
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .where("owner_kind", "=", "personal")
    .where("owner_account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .where("logged_out_at", "is", null)
    .executeTakeFirst();
  if (!device) return false;
  const live = await lockLiveConversation(db, orgId, conversationId);
  return (
    live.account_id === accountId &&
    live.device_id === deviceId &&
    live.external?.extension === "local-agents" &&
    (method !== "readLocalGoal" || live.external.targetKey === "codex")
  );
}

/** Start in the owner's org transaction, before device or conversation lock waits.
 * This only orders attempts. Callers must independently verify the binding, scope,
 * serving grant and live connection before using a read. Commit before I/O. */
export async function reserveLocalReadSlot(
  db: KernelDb,
  authority: Pick<PermissionAuthorityLock, "acquire">,
  owner: LocalOwner,
  method: LocalReadMethod,
  actor: Principal,
): Promise<LocalReadSlot | null> {
  const { orgId, deviceId, accountId, conversationId } = owner;
  const who = { orgId, deviceId, accountId, conversationId };
  if (!scoped(db, who, method)) return null;
  const start = await db
    .selectNoFrom(sql<Date>`date_trunc('milliseconds', clock_timestamp())`.as("at"))
    .executeTakeFirstOrThrow();
  const requestId = randomUUID();
  const pin = await lockReadOwner(db, who, actor, requestId);
  if (!pin) return null;
  await lockHostDevice(db.db, authority, who);
  if (!(await liveOwner(db, who, method))) return null;
  // A concurrent deletion can delay even a fresh insert after the SELECT
  // predicate passed. RETURNING samples the DB clock after that wait.
  const { rows } = await sql<{ sequence: string; expires_at: Date; fresh: boolean }>`
    INSERT INTO capybara.conversation_local_read_slots AS slot
      (org_id, conversation_id, account_id, device_id, method, sequence, request_id, started_at, expires_at)
    SELECT ${orgId}, ${conversationId}, ${accountId}, ${deviceId}, ${method}, 1, ${requestId},
      ${start.at}, ${start.at}::timestamptz + interval '30 seconds'
    WHERE clock_timestamp() < least(${start.at}::timestamptz + interval '30 seconds', ${pin.expiresAt}::timestamptz)
    ON CONFLICT (org_id, conversation_id, method) DO UPDATE SET
      account_id = excluded.account_id, device_id = excluded.device_id,
      sequence = slot.sequence + 1, request_id = excluded.request_id,
      started_at = excluded.started_at, expires_at = excluded.expires_at, finished = false, permit_digest = NULL
    WHERE clock_timestamp() < least(excluded.expires_at, ${pin.expiresAt}::timestamptz)
    RETURNING sequence, expires_at, clock_timestamp() < least(expires_at,${pin.expiresAt}::timestamptz) AS fresh
  `.execute(db.db);
  const row = rows[0];
  if (!row?.fresh) return null;
  return Object.freeze({
    ...who,
    method,
    ownerStamp: pin.stamp,
    sequence: row.sequence,
    requestId,
    expiresAt: row.expires_at.getTime(),
  });
}

function pending(
  db: KernelDb,
  slot: LocalReadSlot,
  { expiresAt: sessionExpiry, history }: { expiresAt: Date; history: string },
) {
  return sql<boolean>`conversation_id = ${slot.conversationId}
    AND account_id = ${slot.accountId} AND device_id = ${slot.deviceId}
    AND method = ${slot.method} AND sequence = ${slot.sequence}
    AND request_id = ${slot.requestId} AND NOT finished
    AND (${localReadHistory(db, slot)}) = ${history}
    AND expires_at = ${new Date(slot.expiresAt)} AND clock_timestamp() < least(expires_at,${sessionExpiry}::timestamptz)`;
}

type Authority = Pick<PermissionAuthorityLock, "acquire">;

async function recheck(db: KernelDb, slot: LocalReadSlot, authority: Authority, actor: Principal) {
  if (!scoped(db, slot, slot.method)) return;
  const pin = await lockReadOwner(db, slot, actor, slot.requestId);
  if (!pin || pin.stamp !== slot.ownerStamp) return;
  await lockHostDevice(db.db, authority, slot);
  if (await liveOwner(db, slot, slot.method)) return pin;
}

/** Start a new transaction for each recheck. Never hold locks across device I/O. */
export async function currentLocalReadSlot(
  db: KernelDb,
  slot: LocalReadSlot,
  authority: Authority,
  actor: Principal,
): Promise<boolean> {
  const pin = await recheck(db, slot, authority, actor);
  if (!pin) return false;
  const row = await db
    .selectFrom("conversation_local_read_slots")
    .select("request_id")
    .where("org_id", "=", slot.orgId)
    .where(pending(db, slot, pin))
    .executeTakeFirst();
  return !!row;
}

/** Acquire the slot after its owner, device and conversation. Use the returned
 * predicate in the final write so all later waits count against both clocks. */
export async function lockPendingLocalRead(
  db: KernelDb,
  slot: LocalReadSlot,
  authority: Authority,
  actor: Principal,
) {
  const pin = await recheck(db, slot, authority, actor);
  if (!pin) return;
  // An UPDATE can evaluate its predicate before waiting for a row lock. Take
  // that lock first so the final clock check includes even a slot-only wait.
  const locked = await db
    .selectFrom("conversation_local_read_slots")
    .select("request_id")
    .where("org_id", "=", slot.orgId)
    .where("conversation_id", "=", slot.conversationId)
    .where("method", "=", slot.method)
    .forUpdate()
    .executeTakeFirst();
  if (locked?.request_id === slot.requestId) return pending(db, slot, pin);
}

/** Consume a pending attempt at most once. This records neither success nor support. */
export async function finishLocalReadSlot(
  db: KernelDb,
  slot: LocalReadSlot,
  authority: Authority,
  actor: Principal,
): Promise<boolean> {
  const condition = await lockPendingLocalRead(db, slot, authority, actor);
  if (!condition) return false;
  const row = await db
    .updateTable("conversation_local_read_slots")
    .set({ finished: true })
    .where("org_id", "=", slot.orgId)
    .where(condition)
    .returning("request_id")
    .executeTakeFirst();
  return !!row;
}
