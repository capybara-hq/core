import type { CacheWriteByTtl } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { visibleTo } from "../../agents/agent-lookup.js";
import { directChatSql } from "../../agents/direct.js";
import {
  activitySql,
  type ConversationGroup,
  type GroupOptions,
  type GroupsPage,
  type HistoryPage,
  historyFacets,
  historySummary,
  locationAnchor,
  locationOf,
  locationRows,
  rowCursor,
  toConversationAgent,
  visibleConversations,
} from "../conversation-lists.js";
import { TARGET_POINT } from "../external/external-calls.js";
import { attachLocalTurns } from "../external/local-turns.js";
import { attachSidebarHints } from "../list-actions.js";
import { attachUnread } from "../read-positions.js";
import { toUsage, toView, usageSums } from "./sql-helpers.js";
import {
  COLUMNS,
  type ConversationAgent,
  type ConversationListRow,
  type ConversationsHost,
  type ListMineOptions,
  notFound,
  type SubagentView,
} from "./types.js";

/**
 * The extensions that serve `conversation-target@1` in the org now: the external conversations
 * the lists show (local agents spec Part 2).
 */
async function servingTargets(host: ConversationsHost, orgId: string): Promise<string[]> {
  const { providers } = await host.points.providersFor(orgId, TARGET_POINT);
  return providers.map((p) => p.extension);
}

/**
 * The agents of `ids` that are in this org, not deleted and visible to the viewer, by id, in one
 * statement (the same visibility as the agents read path).
 */
async function listAgents(
  host: ConversationsHost,
  orgId: string,
  viewerAccountId: string,
  ids: string[],
): Promise<Map<string, ConversationAgent>> {
  if (ids.length === 0) return new Map();
  const rows = await host.db
    .selectFrom("agents")
    .innerJoin("agent_versions as v", (j) =>
      j.onRef("v.agent_id", "=", "agents.id").onRef("v.version", "=", "agents.current_version"),
    )
    .select([
      "agents.id",
      "agents.profile_avatar",
      "agents.profile_updated_at",
      sql<string | null>`v.definition ->> 'name'`.as("name"),
    ])
    .where("agents.id", "in", ids)
    .where("agents.org_id", "=", orgId)
    .where("agents.deleted_at", "is", null)
    .where(visibleTo(viewerAccountId))
    .execute();
  return new Map(rows.map((r) => [r.id, toConversationAgent(r)]));
}

export async function listMineConversations(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  opts: ListMineOptions,
): Promise<HistoryPage> {
  const scope = { orgId, accountId, serving: await servingTargets(host, orgId) };
  const visible = visibleConversations(host.db, scope, opts);
  let q = visible
    .select(COLUMNS)
    .select(directChatSql.as("is_direct"))
    .select(activitySql("conversations").as("activity"))
    .$if(opts.total === true, (qb) => qb.select(sql<string>`count(*) OVER ()`.as("total_count")))
    .orderBy("updated_at", "desc")
    .orderBy("id", "desc")
    .$if(opts.locationKey !== undefined, (qb) =>
      qb.select(rowCursor("conversations").as("row_cursor")),
    )
    .limit(opts.limit + 1);
  const cursor =
    opts.locationKey && opts.after ? locationAnchor(host.db, scope, opts, opts.after) : undefined;
  const missing = { conversations: [], next: null, cursorMissing: true as const };
  if (cursor === null) return missing;
  if (cursor) q = q.where(cursor.before).where(sql<boolean>`exists ${cursor.anchor}`);
  else if (opts.after !== undefined) {
    // Flat history retains its position when the previous page's last row was archived.
    const position = host.db
      .selectFrom("conversations")
      .select(["updated_at", "id"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("id", "=", opts.after);
    q = q.where(sql<boolean>`(updated_at,id) < ${position}`);
  }
  const rows = await q.execute();
  if (cursor && rows.length === 0 && !(await cursor.anchor.executeTakeFirst())) return missing;
  const page = rows.slice(0, opts.limit);
  const conversations = await listRows(host, orgId, accountId, page);
  if (opts.interactive) await attachUnread(host.db, orgId, accountId, conversations);
  const last = page.at(-1);
  const next = rows.length > opts.limit ? (last?.row_cursor ?? last?.id ?? null) : null;
  const result = {
    conversations,
    next,
    ...(opts.total && { total: Number(rows[0]?.total_count ?? 0) }),
    ...(opts.facets &&
      opts.after === undefined && {
        facets: await historyFacets(host.db, scope, !!opts.archived, host.targetIcons, opts.entry),
      }),
  };
  // No further I/O after projecting the remaining lifetime of a live hint.
  if (opts.locationKey) await attachSidebarHints(host.db, scope, opts, result);
  else if (opts.interactive && !opts.archived)
    await attachLocalTurns(host.db, scope, conversations, opts.relay);
  return result;
}

async function listRows(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  rows: Parameters<typeof toView>[0][],
): Promise<ConversationListRow[]> {
  const agents = await listAgents(host, orgId, accountId, [
    ...new Set(rows.flatMap((r) => (r.agent_id === null ? [] : [r.agent_id]))),
  ]);
  const icons = await host.targetIcons.resolve(
    orgId,
    accountId,
    rows.map((r) => r.external),
  );
  return rows.map((r, i) => ({
    ...toView(r, icons[i] ?? null),
    ...(r.is_direct && !host.directChatEnabled && { directReadOnly: true as const }),
    agent: r.agent_id === null ? null : (agents.get(r.agent_id) ?? null),
  }));
}

export async function listConversationGroups(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  opts: GroupOptions,
): Promise<GroupsPage> {
  const scope = await host.locations.scope(orgId, accountId);
  const rows = await locationRows(host.db, scope, opts);
  const summary = await historySummary(host.db, scope, opts.entry);
  const groups: ConversationGroup[] = [];
  const views = await listRows(host, orgId, accountId, rows);
  let current: ConversationGroup | undefined;
  let cursor: string | null = null;
  let next: string | null = null;
  for (const [i, row] of rows.entries()) {
    if (current?.key !== row.group_key) {
      if (groups.length === opts.limit) {
        next = cursor;
        break;
      }
      current = {
        ...(opts.entry && { entry: opts.entry }),
        key: row.group_key,
        location:
          opts.entry === "bot" || opts.entry === "direct" ? { kind: "unbound" } : locationOf(row),
        latestAt: row.updated_at,
        canNew: opts.entry !== "bot" && opts.entry !== "direct" && row.can_new,
        total: Number(row.total),
        more: Number(row.total) > opts.perGroup,
        next: null,
        conversations: [],
      };
      groups.push(current);
      cursor = row.cursor;
    }
    if (current.more) current.next = row.row_cursor;
    const view = views[i];
    if (view) current.conversations.push(view);
  }
  if (opts.after && groups.length === 0) {
    const [locationKey = "", micros] = opts.after.split(".");
    const anchor = await visibleConversations(host.db, scope, { ...opts, locationKey })
      .where(sql<boolean>`extract(epoch FROM updated_at)*1000000 >= ${micros}::numeric`)
      .select("id")
      .executeTakeFirst();
    if (!anchor) return { ...summary, groups, next: null, cursorMissing: true };
  }
  if (opts.interactive)
    await attachUnread(
      host.db,
      orgId,
      accountId,
      groups.flatMap((g) => g.conversations),
    );
  await attachSidebarHints(host.db, scope, opts, { groups });
  return { ...summary, groups, next };
}

export async function listConversationSubagents(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  viewerAccountId: string,
  opts: { after?: string; limit: number },
): Promise<{ subagents: SubagentView[]; next: string | null }> {
  if (!(await host.isAccessible(orgId, conversationId, viewerAccountId))) throw notFound();
  const cursor =
    opts.after === undefined
      ? sql``
      : sql`AND (c.created_at, c.id) < (
          SELECT c2.created_at, c2.id FROM capybara.conversations c2
          WHERE c2.id = ${opts.after} AND c2.org_id = ${orgId}
            AND c2.parent_conversation_id = ${conversationId}
        )`;
  const { rows } = await sql<{
    id: string;
    subagent_type: string | null;
    title: string | null;
    description: string | null;
    status: SubagentView["status"];
    run_created_at: Date;
    started_at: Date | null;
    finished_at: Date | null;
    tool_calls: string;
    input_tokens: string;
    output_tokens: string;
    cache_read_tokens: string;
    cache_write_tokens: string;
    cache_write_by_ttl: CacheWriteByTtl[] | null;
    approval_ids: string[];
    question_ids: string[];
    watched_question_ids: string[];
  }>`
    WITH page AS (
      -- the page of children first, so the per-child work below runs for this page only
      -- (batch 11 m3)
      SELECT c.id, c.created_at, c.subagent_type, c.title
      FROM capybara.conversations c
      WHERE c.org_id = ${orgId} AND c.parent_conversation_id = ${conversationId}
        AND c.kind = 'subagent'
        AND EXISTS (
          SELECT 1 FROM capybara.subagent_dispatches sd WHERE sd.child_conversation_id = c.id
        )
        ${cursor}
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT ${opts.limit + 1}
    ),
    described AS (
      SELECT DISTINCT ON (e.payload->>'subagentId')
        e.payload->>'subagentId' AS id, e.payload->>'description' AS description
      FROM capybara.conversation_events e
      WHERE e.conversation_id = ${conversationId} AND e.type = 'subagent_dispatched'
        AND e.payload->>'subagentId' IN (SELECT id FROM page)
      ORDER BY e.payload->>'subagentId', e.seq DESC
    )
    SELECT c.id, c.subagent_type, c.title, d.description, r.status,
      r.created_at AS run_created_at, r.started_at, r.finished_at,
      (SELECT count(*) FROM capybara.conversation_events e
        WHERE e.conversation_id = c.id AND e.run_id = r.id AND e.type = 'tool_result'
      ) AS tool_calls,
      u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens,
      u.cache_write_by_ttl,
      ARRAY(SELECT a.id FROM capybara.approvals a
        WHERE a.conversation_id = c.id AND a.status = 'pending' AND a.expires_at > now()
        ORDER BY a.created_at, a.id) AS approval_ids,
      ARRAY(SELECT q.id FROM capybara.questions q
        WHERE q.conversation_id = c.id AND q.status = 'pending' AND q.expires_at > now()
        ORDER BY q.created_at, q.id) AS question_ids,
      ARRAY(SELECT q.id FROM capybara.questions q
        WHERE q.conversation_id = c.id AND q.status = 'pending' AND q.expires_at > now()
          AND (q.spec->>'watch')::boolean IS TRUE
        ORDER BY q.created_at, q.id) AS watched_question_ids
    FROM page c
    CROSS JOIN LATERAL (
      SELECT sd.child_run_id FROM capybara.subagent_dispatches sd
      WHERE sd.child_conversation_id = c.id
      ORDER BY sd.created_at DESC, sd.child_run_id DESC
      LIMIT 1
    ) latest
    JOIN capybara.runs r ON r.id = latest.child_run_id
    CROSS JOIN LATERAL (${usageSums(sql`e.conversation_id = c.id`)}) u
    LEFT JOIN described d ON d.id = c.id
    ORDER BY c.created_at DESC, c.id DESC
  `.execute(host.db.db);
  const subagents = rows.slice(0, opts.limit).map(
    (r): SubagentView => ({
      id: r.id,
      agentType: r.subagent_type ?? "",
      description: r.description ?? r.title ?? "",
      status: r.status,
      toolCalls: Number(r.tool_calls),
      startedAt: (r.started_at ?? r.run_created_at).toISOString(),
      finishedAt: r.finished_at?.toISOString() ?? null,
      usage: toUsage(r),
      pendingApprovalIds: r.approval_ids,
      pendingQuestionIds: r.question_ids,
      watchedQuestionIds: r.watched_question_ids,
    }),
  );
  const next = rows.length > opts.limit ? (subagents.at(-1)?.id ?? null) : null;
  return { subagents, next };
}
