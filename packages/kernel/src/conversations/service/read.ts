import { sql } from "kysely";
import { directDisabled } from "../../agents/direct.js";
import { LOCAL_SERVICE } from "../../device-access/host-decisions.js";
import { deviceRoot } from "../../devices/conversation-policy.js";
import { ApiError } from "../../errors.js";
import { loadPeople, type PersonRef } from "../../identity/account-avatar.js";
import { rootConversationOf } from "../../runtime/subagents/child.js";
import { parentReachable } from "../access.js";
import { type AgentTreeNode, readAgentTree } from "../agent-tree.js";
import { agentIdOf } from "../conversation-agent.js";
import type { SidebarOptions } from "../conversation-lists.js";
import type { ConversationEvent } from "../events.js";
import { TARGET_POINT } from "../external/external-calls.js";
import { ageStartReview, localStartReviews } from "../external/local-start-reviews.js";
import { attachLocalTurns } from "../external/local-turns.js";
import { pageClock } from "../external/page-clock.js";
import { visibleWaits } from "../external/service/send-window.js";
import { deviceOffline } from "../external/service/stop-recovery.js";
import { conversationTree } from "../tree.js";
import { conversationView, toUsage, usageSums, viewColumns } from "./sql-helpers.js";
import {
  type ConversationsHost,
  type ConversationView,
  EVENTS_TURN_EXTEND,
  notFound,
  type UsageRow,
  type UsageTotals,
} from "./types.js";

/**
 * {@link readableConversation} for an external conversation (local agents spec Part 2): the
 * viewer's, while its extension serves `conversation-target@1` in the org (the org guard checked
 * the membership); anything else → `conversation.not_found`.
 */
async function readableExternal(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  viewerAccountId: string,
) {
  const row = await host.db
    .selectFrom("conversations")
    .select(viewColumns())
    .select(
      sql<boolean>`conversations.external_delivered_seq>=0 AND EXISTS (SELECT 1 FROM capybara.local_stop_intents s WHERE s.org_id=${orgId}
      AND s.conversation_id=${conversationId} AND s.pending_enrollment IS NOT NULL)`.as("hasStop"),
    )
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", viewerAccountId)
    .where("deleted_at", "is", null)
    .where("kind", "=", "external")
    .select(
      sql<boolean>`conversations.external_delivered_seq>=0 AND EXISTS (SELECT 1 FROM capybara.local_send_windows w
      WHERE w.org_id=${orgId} AND w.conversation_id=${conversationId}
        AND w.delivery_seq>conversations.external_delivered_seq AND w.state='waiting')`.as(
        "hasWaits",
      ),
    )
    .executeTakeFirst();
  if (
    !row ||
    row.external === null ||
    !(await host.points.serves(orgId, TARGET_POINT, row.external.extension))
  )
    throw notFound();
  return row;
}

/** `get`'s row, with the conversation's kind. */
async function readableConversation(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  viewerAccountId: string,
) {
  const row = await host.db
    .selectFrom("conversations")
    .select(viewColumns())
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", viewerAccountId)
    .where("deleted_at", "is", null)
    // Hidden eval replay conversations (kind 'eval') are not reachable here (only the trajectory
    // viewer shows them); a sub-agent's conversation is, for its owner (sub-agents spec §6.1)
    .where("kind", "in", ["chat", "subagent"])
    .where(parentReachable(viewerAccountId))
    .executeTakeFirst();
  if (!row) return readableExternal(host, orgId, conversationId, viewerAccountId);
  try {
    await host.agents.forConversation(orgId, agentIdOf(row), viewerAccountId);
  } catch (e) {
    if (e instanceof ApiError && e.code === "agent.not_found") throw notFound();
    throw e;
  }
  return row;
}

async function inheritedPolicy(host: ConversationsHost, orgId: string, conversationId: string) {
  const root = await deviceRoot(host.db.db, orgId, conversationId);
  if (!root) throw notFound();
  return root.device_policy;
}

export async function getConversation(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  viewerAccountId: string,
  interactive = false,
): Promise<ConversationView> {
  const row = await readableConversation(host, orgId, conversationId, viewerAccountId);
  const view = await conversationView(host, row);
  if (row.parent_conversation_id)
    view.devicePolicy = await inheritedPolicy(host, orgId, conversationId);
  const choices = row.external?.options;
  if (view.external && choices) {
    if (choices.model !== undefined) view.external.model = choices.model;
    if (choices.effort !== undefined) view.external.effort = choices.effort;
  }
  if (view.external?.extension === "local-agents") {
    if (
      interactive &&
      row.archived_at === null &&
      row.account_id === viewerAccountId &&
      "hasStop" in row &&
      row.hasStop
    )
      view.localStop = "online";
    if (interactive && row.archived_at === null && "hasWaits" in row && row.hasWaits) {
      const waits = await visibleWaits(host.db, { orgId, conversationId });
      if (waits.length) view.localSendWaits = waits;
    }
    // Archive markers copy even rejected or delegated choices. Check the last non-marker
    // decision and tree settlement in the same snapshot as the revision shown to the owner.
    const latest = await host.db
      .selectFrom("device_person_modes as m")
      .innerJoin("conversations as c", "c.id", "m.conversation_id")
      .select(["m.revision", "m.mode", "m.revoked_at"])
      .select(
        sql<boolean>`
        c.archived_at is null and c.external_delivered_seq > 0
        and m.decision @> '{"archived":true}'::jsonb and m.revoked_reason = 'archived'
        and m.device_id = c.device_id and m.account_id = c.account_id
        and m.agent = c.external->>'targetKey'
        and m.root = coalesce(c.project_path, '~/.capybara/workspace/' || c.device_id)
        and (
          select p.revoked_reason = 'archived' and p.decision->>'initiator' = 'person'
            and p.device_id = m.device_id and p.account_id = m.account_id
            and p.agent = m.agent and p.root = m.root and p.mode = m.mode
          from capybara.device_person_modes p
          where p.org_id = m.org_id and p.conversation_id = m.conversation_id
            and p.revision < m.revision and not (p.decision @> '{"archived":true}'::jsonb)
          order by p.revision desc limit 1
        )
        and not exists (
          select 1 from capybara.device_work_bindings b
          where b.org_id = m.org_id and b.conversation_id = m.conversation_id
            and b.service = ${LOCAL_SERVICE} and b.status <> 'stopped'
        )`.as("restorable"),
      )
      .where("m.org_id", "=", orgId)
      .where("c.org_id", "=", orgId)
      .where("c.account_id", "=", viewerAccountId)
      .where("m.conversation_id", "=", conversationId)
      .orderBy("m.revision", "desc")
      .limit(1)
      .executeTakeFirst();
    view.external.modeRevision = latest?.revision ?? 0;
    // The launch option can outlive its grant. A revoked decision must stay
    // selectable for explicit confirmation after the previous tree stops.
    if (latest?.revoked_at === null) view.external.mode = latest.mode;
    else if (latest) {
      view.external.unconfirmedMode = latest.mode;
      if (latest.restorable && row.archived_at === null) view.external.archivedMode = latest.mode;
    }
  }
  return view;
}

export async function ownedConversation(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
): Promise<ConversationView> {
  const row = await readableConversation(host, orgId, conversationId, accountId);
  if (row.kind === "subagent") {
    throw new ApiError("conversation.read_only", "A sub-agent's conversation takes no messages");
  }
  // Only the internal write path needs the execution ID.
  return { ...(await conversationView(host, row)), agentId: row.agent_id };
}

export async function getWithOwnerTx(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  viewerAccountId: string,
  interactive: boolean,
): Promise<ConversationView & { owner: PersonRef | null }> {
  const conversation = await getConversation(
    host,
    orgId,
    conversationId,
    viewerAccountId,
    interactive,
  );
  const owner = await host.person(conversation.accountId);
  if (
    interactive &&
    conversation.external?.extension === "local-agents" &&
    conversation.archivedAt === null
  ) {
    const { byId } = await localStartReviews(
      host.db.db,
      orgId,
      viewerAccountId,
      sql`SELECT ${conversationId}::text AS id, ${conversationId}::text AS display_id, ''::text AS group_key`,
    );
    const remainingMs = byId.get(conversationId);
    if (remainingMs) conversation.localStartReview = { remainingMs };
  }
  return { ...conversation, owner };
}

export async function attachLocalDetail(
  host: ConversationsHost,
  view: ConversationView,
  viewerAccountId: string,
  relay: SidebarOptions["relay"],
) {
  const { orgId, accountId } = view;
  if (viewerAccountId !== accountId || !view.deviceId) return;
  if (relay && (view.localStop || view.localSendWaits)) {
    const offline = await deviceOffline(relay, view.deviceId);
    if (view.localStop && offline) view.localStop = "offline";
    // A reply releases the stop before the next worker claims the waiting input.
    if (!view.localStop && view.localSendWaits && offline === false) view.localSendResuming = true;
  }
  if (view.external?.state !== "running" && view.external?.state !== "waiting") {
    // An idle conversation still needs a read-only composer. Never read its log.
    const device = await host.db
      .selectFrom("devices")
      .select(["logged_out_at", "deleted_at"])
      .where("org_id", "=", orgId)
      .where("owner_account_id", "=", viewerAccountId)
      .where("owner_kind", "=", "personal")
      .where("id", "=", view.deviceId)
      .executeTakeFirst();
    if (device?.logged_out_at || device?.deleted_at) view.localReadOnly = true;
    return;
  }
  const scope = { orgId, accountId, serving: ["local-agents"] };
  const elapsed = pageClock();
  await attachLocalTurns(host.db, scope, [view], relay);
  ageStartReview(view, elapsed());
}

export async function writableConversation(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
): Promise<ConversationView> {
  const view = await host.owned(orgId, conversationId, accountId);
  if (view.entry === "direct" && !host.directChatEnabled) throw directDisabled();
  if (view.kind === "external") {
    throw new ApiError(
      "conversation.external_read_only",
      "This conversation is with a local agent; it does not run here",
    );
  }
  return view;
}

export async function readConversationAgentTree(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  viewerAccountId: string,
): Promise<{ root: AgentTreeNode }> {
  if (!(await host.isAccessible(orgId, conversationId, viewerAccountId))) throw notFound();
  const root = await readAgentTree(host.db.db, orgId, conversationId);
  if (!root) throw notFound();
  return { root };
}

export async function readConversationUsage(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  viewerAccountId: string,
): Promise<UsageTotals> {
  if (!(await host.isAccessible(orgId, conversationId, viewerAccountId))) throw notFound();
  const ids = (await conversationTree(host.db.db, conversationId)).map((c) => c.id);
  const { rows } = await sql<UsageRow>`${usageSums(
    sql`e.conversation_id IN (${sql.join(ids.length > 0 ? ids : [conversationId])})`,
  )}`.execute(host.db.db);
  const row = rows[0];
  return row
    ? toUsage(row)
    : { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

export async function readSandboxConversationOf(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
): Promise<string> {
  const row = await host.db
    .selectFrom("conversations")
    .select("parent_conversation_id")
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!row?.parent_conversation_id) return conversationId;
  return rootConversationOf(host.db.db, row.parent_conversation_id);
}

export async function readPerson(
  host: ConversationsHost,
  accountId: string,
): Promise<PersonRef | null> {
  return (await loadPeople(host.db.db, [accountId])).get(accountId) ?? null;
}

export async function listConversationEvents(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  viewerAccountId: string,
  afterSeq: number,
  limit: number,
): Promise<ConversationEvent[]> {
  await host.get(orgId, conversationId, viewerAccountId);
  return host.eventLog.readAfter(conversationId, afterSeq, limit);
}

export async function listConversationEventsBefore(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  viewerAccountId: string,
  beforeSeq: number | null,
  limit: number,
): Promise<{ events: ConversationEvent[]; turnsBefore: number }> {
  await host.get(orgId, conversationId, viewerAccountId);
  return host.eventLog.readTurnPageBefore(conversationId, beforeSeq, limit, EVENTS_TURN_EXTEND);
}

export async function listEventsWithPeopleTx(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  viewerAccountId: string,
  page: { before: number | null; limit: number } | { after: number; limit: number },
): Promise<{
  events: ConversationEvent[];
  turnsBefore?: number;
  people: Record<string, PersonRef>;
}> {
  const result =
    "before" in page
      ? await host.listEventsBefore(orgId, conversationId, viewerAccountId, page.before, page.limit)
      : {
          events: await host.listEvents(
            orgId,
            conversationId,
            viewerAccountId,
            page.after,
            page.limit,
          ),
        };
  return { ...result, people: await host.eventPeople(result.events) };
}
