import { sql } from "kysely";
import { audit } from "../../identity/audit.js";
import { decidedEvent, lockConversationOf, lockConversations, subtreeOf } from "./helpers.js";
import { type ApprovalsDeps, iso, toRecord } from "./records.js";
import type { ApprovalRecord, ToolGrantView } from "./types.js";
import { agentNames } from "./views.js";

/**
 * Transactional expiry core (called by `Waits` timeout job): if still pending and due, marks
 * `expired` and appends `approval_decided{expired}` (null decider).
 */
// org-filter: id is the approval of the kernel-written timeout job payload (Waits), not caller input
export async function expireInCore(
  deps: ApprovalsDeps,
  id: string,
): Promise<{
  outcome: "expired" | "not_due" | "settled";
  record?: ApprovalRecord;
  toSeq?: number;
}> {
  const t = deps.db.db;
  if (!(await lockConversationOf(deps, id))) return { outcome: "settled" as const };
  const locked = await t
    .selectFrom("approvals")
    .selectAll()
    .select(sql<boolean>`expires_at <= now()`.as("expired"))
    .where("id", "=", id)
    .forUpdate()
    .executeTakeFirst();
  if (!locked) return { outcome: "settled" as const };
  const before = toRecord(locked);
  if (before.status !== "pending") return { outcome: "settled" as const, record: before };
  if (!locked.expired) return { outcome: "not_due" as const, record: before };
  const updated = await t
    .updateTable("approvals")
    .set({ status: "expired", decided_at: sql<Date>`now()` })
    .where("id", "=", id)
    .returningAll()
    .executeTakeFirstOrThrow();
  const toSeq = await decidedEvent(deps, before, "expired");
  return { outcome: "expired" as const, record: toRecord(updated), toSeq };
}

/**
 * Cancels all pending approvals for a run in the caller's transaction (`mandatory`), writing
 * `approval_decided{cancelled}` (null decider) for each.
 */
// org-filter: runId is the run the kernel is stopping or finishing (Waits, RunFinish), not caller
// input
export async function cancelPendingInCore(
  deps: ApprovalsDeps,
  runId: string,
): Promise<ApprovalRecord[]> {
  const t = deps.db.db;
  const rows = await t
    .selectFrom("approvals")
    .selectAll()
    .where("run_id", "=", runId)
    .where("status", "=", "pending")
    .orderBy("created_at")
    .forUpdate()
    .execute();
  const out: ApprovalRecord[] = [];
  for (const row of rows) {
    const updated = await t
      .updateTable("approvals")
      .set({ status: "cancelled", decided_at: sql<Date>`now()` })
      .where("id", "=", row.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await decidedEvent(deps, toRecord(row), "cancelled");
    out.push(toRecord(updated));
  }
  return out;
}

/**
 * Conversations of `orgId` holding a pending approval `accountId` is asked to decide
 * (`requested_for`), read without locks.
 */
export async function pendingConversationsForCore(
  deps: ApprovalsDeps,
  orgId: string,
  accountId: string,
): Promise<string[]> {
  const rows = await deps.db
    .selectFrom("approvals")
    .select("conversation_id")
    .distinct()
    .where("org_id", "=", orgId)
    .where("requested_for", "=", accountId)
    .where("status", "=", "pending")
    .execute();
  return rows.map((r) => r.conversation_id);
}

/**
 * Cancels every pending approval of `orgId` asked of `accountId` in `conversationIds`, inside
 * the caller's transaction (`mandatory`; offboarding).
 */
export async function cancelPendingForCore(
  deps: ApprovalsDeps,
  orgId: string,
  accountId: string,
  conversationIds: readonly string[],
): Promise<{ records: ApprovalRecord[]; seqs: Map<string, number> }> {
  const t = deps.db.db;
  const convs = [...conversationIds];
  if (convs.length === 0) return { records: [], seqs: new Map() };
  const rows = await t
    .selectFrom("approvals")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("conversation_id", "in", convs)
    .where("requested_for", "=", accountId)
    .where("status", "=", "pending")
    .orderBy("created_at")
    .forUpdate()
    .execute();
  const records: ApprovalRecord[] = [];
  const seqs = new Map<string, number>();
  for (const row of rows) {
    const updated = await t
      .updateTable("approvals")
      .set({ status: "cancelled", decided_at: sql<Date>`now()` })
      .where("id", "=", row.id)
      .where("org_id", "=", orgId)
      .returningAll()
      .executeTakeFirstOrThrow();
    const seq = await decidedEvent(deps, toRecord(row), "cancelled");
    seqs.set(row.conversation_id, Math.max(seqs.get(row.conversation_id) ?? 0, seq));
    records.push(toRecord(updated));
  }
  return { records, seqs };
}

/**
 * Skips pending network and git asks of active runs started by `authorAccountId` across
 * `conversationId` and its sub-agent subtree, inside the caller's transaction (`mandatory`).
 */
// org-filter: conversationId is the conversation the caller wrote the author's message in and
// holds locked (ConversationsService, checked in its org); the tree is its sub-agents'
// conversations, and every row below is read from that tree
export async function skipNetworkInCore(
  deps: ApprovalsDeps,
  conversationId: string,
  authorAccountId: string,
): Promise<{ records: ApprovalRecord[]; seqs: Map<string, number> }> {
  const t = deps.db.db;
  const tree = await subtreeOf(deps, conversationId);
  // the sub-agents' conversations with a pending ask first, in id order (lock order:
  // conversation, then approval rows; the caller holds `conversationId`'s already)
  const convs = await lockConversations(
    deps,
    t
      .selectFrom("approvals")
      .select("conversation_id")
      .where("conversation_id", "in", tree)
      .where("kind", "in", ["network", "git"])
      .where("status", "=", "pending"),
  );
  if (convs.length === 0) return { records: [], seqs: new Map() };
  const rows = await t
    .selectFrom("approvals as a")
    .innerJoin("runs as r", "r.id", "a.run_id")
    .selectAll("a")
    .where("a.conversation_id", "in", convs)
    .where("a.kind", "in", ["network", "git"])
    .where("a.status", "=", "pending")
    .where(sql<boolean>`a.expires_at > now()`)
    .where("r.status", "in", ["running", "waiting"])
    .where("r.trigger_account_id", "=", authorAccountId)
    .orderBy("a.created_at")
    .orderBy("a.id")
    .forUpdate("a")
    .execute();
  const records: ApprovalRecord[] = [];
  const seqs = new Map<string, number>();
  for (const row of rows) {
    const updated = await t
      .updateTable("approvals")
      .set({ status: "skipped", decided_by: authorAccountId, decided_at: sql<Date>`now()` })
      .where("id", "=", row.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const seq = await decidedEvent(deps, toRecord(row), "skipped", authorAccountId);
    seqs.set(row.conversation_id, Math.max(seqs.get(row.conversation_id) ?? 0, seq));
    records.push(toRecord(updated));
  }
  return { records, seqs };
}

/** Standing "always allow" grants for `accountId` in `orgId`. */
export async function listGrantsCore(
  deps: ApprovalsDeps,
  orgId: string,
  accountId: string,
): Promise<ToolGrantView[]> {
  const rows = await deps.db
    .selectFrom("tool_grants")
    .select(["agent_id", "tool_key", "spec_hash", "created_at"])
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .orderBy("created_at", "desc")
    .execute();
  const names = await agentNames(deps, [...new Set(rows.map((r) => r.agent_id))]);
  return rows
    .filter((r) => names.has(r.agent_id))
    .map((r) => ({
      agentId: r.agent_id,
      agentName: names.get(r.agent_id) ?? "",
      toolKey: r.tool_key,
      specHash: r.spec_hash,
      createdAt: iso(r.created_at),
    }));
}

/** Revoke one standing grant for `accountId` (idempotent when missing); runs in a transaction. */
export async function revokeGrantInCore(
  deps: ApprovalsDeps,
  orgId: string,
  accountId: string,
  agentId: string,
  toolKey: string,
  actorTokenId: string | undefined,
): Promise<void> {
  const t = deps.db.db;
  const res = await t
    .deleteFrom("tool_grants")
    .where(
      "agent_id",
      "in",
      t
        .selectFrom("agents")
        .select("id")
        .where("org_id", "=", orgId)
        .where("is_direct", "=", false),
    )
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("agent_id", "=", agentId)
    .where("tool_key", "=", toolKey)
    .executeTakeFirst();
  if (Number(res.numDeletedRows) === 0) return;
  await audit(t, {
    actorAccountId: accountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "tool_grant.revoked",
    target: agentId,
    detail: { toolKey },
  });
}
