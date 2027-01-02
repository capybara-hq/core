import { connectorToolKey, parseToolKey } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { agentIdOf } from "../../conversations/conversation-agent.js";
import { ApiError } from "../../errors.js";
import { loadPeople } from "../../identity/account-avatar.js";
import { ORG_ROLES, roleAtLeast } from "../../orgs/roles.js";
import { rootConversationOf } from "../../runtime/subagents/child.js";
import { pluginDisplayNames } from "../display-names.js";
import { ownerEvidence, roleOf } from "./helpers.js";
import { isPrivateCommand, privateCommandReview } from "./private-command.js";
import { type ApprovalsDeps, canHandle, notFound, publicRecord, toRecord } from "./records.js";
import {
  APPROVALS_LIST_MAX,
  type ApprovalRecord,
  type ApprovalStatus,
  type ApprovalView,
} from "./types.js";

/** Map from agent id to the name in its current version definition. */
// org-filter: the agent ids come from the conversations of approval rows the callers already
// read in their org (views)
export async function agentNames(deps: ApprovalsDeps, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await deps.db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .innerJoin("agent_versions", (j) =>
      j
        .onRef("agent_versions.agent_id", "=", "agents.id")
        .onRef("agent_versions.version", "=", "agents.current_version"),
    )
    .select(["agents.id", "agent_versions.definition"])
    .where("agents.id", "in", ids)
    .execute();
  return new Map(
    rows.map((r) => {
      const name = (r.definition as { name?: unknown } | null)?.name;
      return [r.id, typeof name === "string" ? name : ""];
    }),
  );
}

function privateDeviceIdOf(r: ApprovalRecord): string | null {
  return r.kind === "network" &&
    r.detail !== null &&
    "class" in r.detail &&
    r.detail.class === "private"
    ? r.detail.deviceId
    : null;
}

function pluginOf(r: ApprovalRecord): string | null {
  if (r.connectorId !== null) return null;
  const p = parseToolKey(r.toolKey);
  return p?.kind === "extension" ? p.plugin : null;
}

/** Enrich approval records with conversation, run, agent, connector, device, and person fields. */
export async function buildApprovalViews(
  deps: ApprovalsDeps,
  recs: ApprovalRecord[],
): Promise<ApprovalView[]> {
  if (recs.length === 0) return [];
  const db = deps.db;
  const ctxRows = await db
    .selectFrom("runs")
    .innerJoin("conversations", "conversations.id", "runs.conversation_id")
    .select([
      "runs.id",
      "runs.trigger_account_id",
      "conversations.agent_id",
      "conversations.parent_conversation_id",
    ])
    .where("runs.id", "in", [...new Set(recs.map((r) => r.runId))])
    .execute()
    // a run's conversation always has an agent (an external one has no runs)
    .then((rows) => rows.map((r) => ({ ...r, agent_id: agentIdOf(r) })));
  const ctx = new Map(ctxRows.map((r) => [r.id, r]));
  // a sub-agent's approval links to the root conversation of its tree (agent map spec §7)
  const roots = new Map<string, string>();
  for (const p of new Set(ctxRows.flatMap((r) => r.parent_conversation_id ?? []))) {
    roots.set(p, await rootConversationOf(db.db, p));
  }
  const names = await agentNames(deps, [...new Set(ctxRows.map((r) => r.agent_id))]);
  const people = await loadPeople(
    db.db,
    recs.flatMap((r) => (r.decidedBy === null ? [] : [r.decidedBy])),
  );
  const connectorIds = [
    ...new Set(recs.flatMap((r) => (r.connectorId === null ? [] : [r.connectorId]))),
  ];
  // org-filter: connector ids from approval rows the callers already read in their org
  const apps =
    connectorIds.length === 0
      ? []
      : await db
          .selectFrom("connectors")
          .select(["id", "name", "slug"])
          .where("id", "in", connectorIds)
          .execute();
  const connectorById = new Map(apps.map((a) => [a.id, a]));
  const deviceIds = [
    ...new Set(
      recs.flatMap((r) => {
        const id = privateDeviceIdOf(r);
        return id === null ? [] : [id];
      }),
    ),
  ];
  // org-filter: device ids from approval rows the callers already read in their org
  const deviceRows =
    deviceIds.length === 0
      ? []
      : await db
          .selectFrom("devices")
          .select(["id", "name"])
          .where("id", "in", deviceIds)
          .where("deleted_at", "is", null)
          .execute();
  const deviceById = new Map(deviceRows.map((d) => [d.id, d]));
  const displayNames = await pluginDisplayNames(
    db.db,
    recs.flatMap((r) => {
      const p = pluginOf(r);
      return p === null ? [] : [p];
    }),
  );
  return recs.flatMap((r) => {
    const c = ctx.get(r.runId);
    if (!c) return [];
    const app = r.connectorId === null ? undefined : connectorById.get(r.connectorId);
    const prefix = app ? connectorToolKey(app.slug, "") : undefined;
    const p = pluginOf(r);
    const deviceId = privateDeviceIdOf(r);
    const deviceRow = deviceId === null ? undefined : deviceById.get(deviceId);
    return [
      {
        ...publicRecord(r),
        decidedByPerson: r.decidedBy === null ? null : (people.get(r.decidedBy) ?? null),
        toolName:
          prefix !== undefined && r.toolKey.startsWith(prefix)
            ? r.toolKey.slice(prefix.length)
            : r.toolKey,
        connector: app ? { id: app.id, name: app.name, slug: app.slug } : null,
        extension:
          p === null ? null : { name: p, displayName: displayNames.get(p) ?? { zh: p, en: p } },
        // The inbox requires a non-null label object. Direct approvals carry no Bot data.
        agent: { id: names.has(c.agent_id) ? c.agent_id : "", name: names.get(c.agent_id) ?? "" },
        device: deviceRow ? { id: deviceRow.id, name: deviceRow.name } : null,
        ...(c.parent_conversation_id !== null
          ? {
              conversationPath: `/chat/${roots.get(c.parent_conversation_id) ?? c.parent_conversation_id}?subagent=${r.conversationId}`,
              parentConversationId: c.parent_conversation_id,
              rootConversationId: roots.get(c.parent_conversation_id) ?? c.parent_conversation_id,
            }
          : { conversationPath: `/chat/${r.conversationId}` }),
        initiatorAccountId: c.trigger_account_id,
      },
    ];
  });
}

/** Approvals the current user can handle (newest first, up to {@link APPROVALS_LIST_MAX}); `status` defaults to all. */
export async function listApprovals(
  deps: ApprovalsDeps,
  orgId: string,
  accountId: string,
  status?: ApprovalStatus,
): Promise<ApprovalView[]> {
  const role = await roleOf(deps, orgId, accountId);
  const roles = role === null ? [] : ORG_ROLES.filter((r) => roleAtLeast(role, r));
  let q = deps.db
    .selectFrom("approvals")
    .innerJoin("runs", "runs.id", "approvals.run_id")
    .selectAll("approvals")
    .where("approvals.org_id", "=", orgId)
    .where((eb) =>
      eb.or([
        eb("approvals.requested_for", "=", accountId),
        eb.and([
          eb("approvals.requested_for", "is", null),
          roles.length === 0 ? eb.lit(false) : eb("approvals.approver_role", "in", [...roles]),
          eb("runs.trigger_account_id", "!=", accountId),
        ]),
      ]),
    );
  if (status !== undefined) q = q.where("approvals.status", "=", status);
  // Expired approvals not yet processed by the timeout job are no longer listed as pending
  // (deciding one returns `approval.already_decided`).
  if (status === "pending") q = q.where("approvals.expires_at", ">", sql<Date>`now()`);
  const rows = await q.orderBy("approvals.created_at", "desc").limit(APPROVALS_LIST_MAX).execute();
  return buildApprovalViews(deps, rows.map(toRecord));
}

/** Approval detail; throws `approval.not_found` when the current user cannot handle it (no existence leak). */
export async function getApproval(
  deps: ApprovalsDeps,
  orgId: string,
  id: string,
  accountId: string,
  session = false,
): Promise<ApprovalView> {
  const row = await deps.db
    .selectFrom("approvals")
    .innerJoin("runs", "runs.id", "approvals.run_id")
    .selectAll("approvals")
    .select("runs.trigger_account_id")
    .select(sql<boolean>`approvals.expires_at > now()`.as("live"))
    .where("approvals.id", "=", id)
    .where("approvals.org_id", "=", orgId)
    .executeTakeFirst();
  if (!row) throw notFound();
  const role = await roleOf(deps, orgId, accountId);
  const rec = toRecord(row);
  if (!canHandle(rec, row.trigger_account_id, accountId, role)) throw notFound();
  const [view] = await buildApprovalViews(deps, [rec]);
  if (!view) throw notFound();
  const d = rec.detail;
  if (
    session &&
    row.live &&
    rec.status === "pending" &&
    rec.requestedFor === accountId &&
    isPrivateCommand(d) &&
    isPrivateCommand(view.detail)
  ) {
    const review = privateCommandReview(d);
    if (!review.complete) return { ...view, detail: { ...view.detail, ...review } };
    try {
      // A request may have outlived a device transfer or a change of enrollment.
      const current = await ownerEvidence(deps, orgId, d.deviceId, accountId, rec.runId);
      if (
        current.machineId !== d.machineId ||
        current.epoch !== d.epoch ||
        current.ceilingRevision !== d.ceilingRevision
      )
        return view;
    } catch (error) {
      if (error instanceof ApiError) return view;
      throw error;
    }
    return { ...view, scopes: rec.scopes, detail: { ...view.detail, ...review } };
  }
  return view;
}

/**
 * Detail without decider authorization (kernel-internal: outbound channel delivery builds IM
 * approval cards); returns null if missing. Never return directly to callers — HTTP routes use {@link getApproval}.
 */
// org-filter: approvalId comes from an approval event payload in the conversation's own event
// log (channel outbound cards), kernel-written, never caller input
export async function describeApproval(
  deps: ApprovalsDeps,
  id: string,
): Promise<ApprovalView | null> {
  const row = await deps.db
    .selectFrom("approvals")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row) return null;
  const [view] = await buildApprovalViews(deps, [toRecord(row)]);
  return view ?? null;
}
