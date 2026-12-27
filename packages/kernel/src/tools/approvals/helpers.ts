import { canonicalHost } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { readOutsideSwitch } from "../../devices/outside-switch.js";
import { readEnrollment, staleDecision } from "../../devices/owner-consent.js";
import { ApiError } from "../../errors.js";
import { approvalTopics } from "../../invalidation/audiences.js";
import type { OrgRole } from "../../orgs/roles.js";
import { rootConversationOf } from "../../runtime/subagents/child.js";
import { type ApprovalsDeps, toRecord } from "./records.js";
import type { ApprovalKind, ApprovalRecord } from "./types.js";

/**
 * Publishes `inbox` after the commit to whoever the approval asks (account invalidation stream
 * spec §4): its `requested_for` person, else the role topic of its `approver_role`. Called for
 * every insert and every status change (decision, expiry, cancel, skip, supersede).
 */
export function hintApproval(
  deps: ApprovalsDeps,
  a: Pick<ApprovalRecord, "orgId" | "requestedFor" | "approverRole">,
): void {
  const topics = approvalTopics(a);
  if (topics.length > 0) deps.hints.publishAfterCommit(topics, { kind: "inbox" });
}

/** After the commit: the decision's events reach the page, the run's waits and IM delivery. */
export async function announceDecided(
  deps: ApprovalsDeps,
  record: ApprovalRecord,
  toSeq: number,
): Promise<void> {
  await deps.eventLog.notify(record.conversationId, toSeq);
  // its IM delivery is enqueued (handler failures are logged); the run resumed in the decision
  await deps.events.emit("approval.decided", {
    id: record.id,
    orgId: record.orgId,
    conversationId: record.conversationId,
    runId: record.runId,
    status: record.status === "approved" ? "approved" : "denied",
  });
}

/**
 * System-written `approval_decided` (expired / cancelled with null decider; skipped with the
 * message author), inside the caller's transaction; returns the event sequence number.
 */
export async function decidedEvent(
  deps: ApprovalsDeps,
  a: ApprovalRecord,
  decision: "expired" | "cancelled" | "skipped",
  byAccountId: string | null = null,
): Promise<number> {
  hintApproval(deps, a);
  const written = await deps.eventLog.appendIn(a.conversationId, [
    {
      type: "approval_decided",
      runId: a.runId,
      idemKey: `approval_decided:${a.id}`,
      payload: { approvalId: a.id, callId: a.callId, decision, byAccountId },
    },
  ]);
  return Math.max(...written.map((e) => e.seq));
}

export async function lockConversationRow(
  deps: ApprovalsDeps,
  orgId: string,
  conversationId: string,
): Promise<void> {
  // Lock the conversation row (the append's lock) before inserting the approval: the insert's
  // foreign key check takes FOR KEY SHARE on that row, and two requests that each held it and
  // then asked for the append's FOR UPDATE waited for each other (40P01).
  await deps.db.db
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .forUpdate()
    .execute();
}

/**
 * Locks the conversation row of approval `id` (`SELECT ... FOR UPDATE`; re-entrant with the lock
 * `EventLog.appendIn` takes later). Every write to an approval row takes its conversation's lock
 * first, then the approval row, then the run row, as the stop of a waiting run
 * (`Waits.abortWaitingIn`) and the questions do, so no two of them can deadlock. False: no such
 * approval (in `orgId`).
 */
export async function lockConversationOf(
  deps: ApprovalsDeps,
  id: string,
  orgId?: string,
): Promise<boolean> {
  const t = deps.db.db;
  let q = t.selectFrom("approvals").select("conversation_id").where("id", "=", id);
  if (orgId !== undefined) q = q.where("org_id", "=", orgId);
  const row = await q.executeTakeFirst();
  if (!row) return false;
  // org-filter: the conversation of the approval row read just above (org-filtered when the
  // caller passes orgId; otherwise a kernel-written approval id, see expireIn)
  await t
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", row.conversation_id)
    .forUpdate()
    .executeTakeFirst();
  return true;
}

/** Locks, in id order, the conversations `ids` selects; returns their ids. */
export async function lockConversations(
  deps: ApprovalsDeps,
  ids: { execute(): Promise<{ conversation_id: string }[]> },
): Promise<string[]> {
  const found = [...new Set((await ids.execute()).map((r) => r.conversation_id))];
  if (found.length === 0) return [];
  // org-filter: the ids come from the caller's query over approvals of a conversation tree it
  // already holds (skipNetworkIn)
  const rows = await deps.db.db
    .selectFrom("conversations")
    .select("id")
    .where("id", "in", found)
    .orderBy("id")
    .forUpdate()
    .execute();
  return rows.map((r) => r.id);
}

/** `conversationId` and its sub-agents' conversations at any depth (at most 16 levels). */
// org-filter: sub-agent conversations live in their parent's org; the root is the caller's
export async function subtreeOf(deps: ApprovalsDeps, conversationId: string): Promise<string[]> {
  const all = [conversationId];
  let level = [conversationId];
  for (let depth = 0; depth < 16 && level.length > 0; depth++) {
    const rows = await deps.db
      .selectFrom("conversations")
      .select("id")
      .where("parent_conversation_id", "in", level)
      .execute();
    level = rows.map((r) => r.id).filter((id) => !all.includes(id));
    all.push(...level);
  }
  return all;
}

/** The member's current role, read in the context's transaction when there is one. */
export async function roleOf(
  deps: ApprovalsDeps,
  orgId: string,
  accountId: string,
): Promise<OrgRole | null> {
  const m = await deps.db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  return m?.role ?? null;
}

/** The owner of a live device of the org (null: none, deleted, or of another org). */
export async function deviceOwnerOf(
  deps: ApprovalsDeps,
  orgId: string,
  deviceId: string,
): Promise<string | null> {
  const d = await deps.db
    .selectFrom("devices")
    .select("owner_account_id")
    .where("id", "=", deviceId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  return d?.owner_account_id ?? null;
}

/** An account's display name (null when unknown). */
export async function displayNameOf(
  deps: ApprovalsDeps,
  accountId: string,
): Promise<string | null> {
  const a = await deps.db
    .selectFrom("accounts")
    .select("display_name")
    .where("id", "=", accountId)
    .executeTakeFirst();
  return a?.display_name ?? null;
}

export async function commandSubject(
  deps: ApprovalsDeps,
  orgId: string,
  conversationId: string,
  deviceId: string,
) {
  return {
    orgId,
    deviceId,
    rootConversationId: await rootConversationOf(deps.db.db, conversationId),
  };
}

/** An absent device epoch is the initial revision. Read optimistically at ask creation,
 * then compare again under the device authority write lock before any side effect. */
export async function privateAuthorityRevision(deps: ApprovalsDeps, deviceId: string) {
  const row = await deps.db
    .selectFrom("permission_authority_epochs")
    .select("revision")
    .where("kind", "=", "device")
    .where("id", "=", deviceId)
    .executeTakeFirst();
  return row?.revision ?? 0;
}

export async function assertPrivateDestinationCurrent(
  deps: ApprovalsDeps,
  orgId: string,
  deviceId: string,
  accountId: string,
  host: string,
  expected: number,
) {
  if (expected === (await privateAuthorityRevision(deps, deviceId))) return;
  // Concurrent asks for the same destination can share the exact row another
  // owner decision just created. Withdrawal breaks that link permanently.
  const same = await deps.db
    .selectFrom("device_private_hosts as h")
    .innerJoin("approvals as a", "a.id", "h.approval_id")
    .select("h.id")
    .where("h.org_id", "=", orgId)
    .where("a.org_id", "=", orgId)
    .where("h.device_id", "=", deviceId)
    .where("h.host", "=", canonicalHost(host))
    .where("h.granted_by", "=", accountId)
    .where("h.revoked_at", "is", null)
    .where("a.requested_for", "=", accountId)
    .where("a.decided_by", "=", accountId)
    .where("a.kind", "=", "network")
    .where("a.status", "=", "approved")
    .where("a.scope", "=", "always")
    .where(
      sql<boolean>`a.detail->>'rememberedHostId'=h.id AND a.detail->>'privateAuthorityRevision'=${String(expected)} AND a.detail->'sessionConfirmed'='true'::jsonb`,
    )
    .executeTakeFirst();
  if (!same) throw staleDecision();
}

export async function ownerEvidence(
  deps: ApprovalsDeps,
  orgId: string,
  deviceId: string,
  accountId: string,
  runId: string,
  outside = false,
) {
  const current = await readEnrollment(deps.db.db, { orgId, deviceId, accountId });
  if (
    !current ||
    (outside &&
      (!current.ceiling.outsideSandbox ||
        !(await deps.devices.supportsOwnerOperation(orgId, deviceId, "outsideSandbox"))))
  )
    throw staleDecision();
  const run = await deps.db
    .selectFrom("runs as r")
    .innerJoin("conversations as c", "c.id", "r.conversation_id")
    .select("r.id")
    .where("c.org_id", "=", orgId)
    .where("c.account_id", "=", accountId)
    .where("r.trigger_account_id", "=", accountId)
    .where("r.id", "=", runId)
    .where("c.deleted_at", "is", null)
    .executeTakeFirst();
  if (!run)
    throw new ApiError("forbidden", "Only the acting owner can review this device operation.");
  const {
    machineId,
    ceiling: { epoch, revision: ceilingRevision },
  } = current;
  const binding = { machineId, epoch, ceilingRevision };
  if (!outside) return binding;
  const prior = await readOutsideSwitch(deps.db.db, { orgId, deviceId, accountId }, binding);
  return { ...binding, enableOutsideSandbox: !prior.enabled, consentRevision: prior.revision };
}

/** Latest approval of a given kind for `(runId, callId)` (highest attempt), or null. */
// org-filter: runId is the runtime's own run (a uuid) whose call the tool pipeline is handling;
// never caller input
export async function latestForCall(
  deps: ApprovalsDeps,
  runId: string,
  callId: string,
  kind: ApprovalKind,
): Promise<ApprovalRecord | null> {
  const row = await deps.db
    .selectFrom("approvals")
    .selectAll()
    .where("run_id", "=", runId)
    .where("call_id", "=", callId)
    .where("kind", "=", kind)
    .orderBy("attempt", "desc")
    .limit(1)
    .executeTakeFirst();
  return row ? toRecord(row) : null;
}
