import type { CacheWriteByTtl, ExternalConversationState } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { visibleTo } from "../../agents/agent-lookup.js";
import type { AgentAvatar } from "../../agents/profile.js";
import type {
  ConversationKind,
  ConversationSubject,
  ExternalRef,
  TitleSource,
} from "../../db/kernel-schema.js";
import { TARGET_POINT } from "../external/external-calls.js";
import {
  activitySql,
  escapeLike,
  externalOf,
  groupKeySql,
  targetIs,
  toConversationAgent,
  toUsage,
  toView,
  usageSums,
} from "./sql-helpers.js";
import {
  COLUMNS,
  type ConversationAgent,
  type ConversationGroup,
  type ConversationListRow,
  type ConversationsHost,
  type ConversationTargetRef,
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
  opts: {
    after?: string;
    limit: number;
    agentId?: string;
    target?: ConversationTargetRef;
    deviceId?: string;
    archived?: boolean;
    q?: string;
    state?: "running" | "waiting";
    total?: boolean;
  },
): Promise<{ conversations: ConversationListRow[]; total?: number }> {
  const serving = await servingTargets(host, orgId);
  let q = host.db
    .selectFrom("conversations")
    .select(COLUMNS)
    .select(activitySql("conversations").as("activity"))
    // The total of every match, computed before LIMIT in this same statement. It costs
    // O(matches) (the window reads every matching row instead of stopping at the page), which
    // is why only the first page asks for it.
    .$if(opts.total === true, (qb) => qb.select(sql<string>`count(*) OVER ()`.as("total_count")))
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    // hidden eval replay conversations (kind 'eval') are not among my conversations; external
    // ones are while a target serves the org. Without one, keep the fixed kind literal so
    // generic plans can use the partial chat index.
    .where((eb) =>
      serving.length === 0
        ? eb("kind", "=", sql.lit("chat"))
        : eb("kind", "in", ["chat", "external"]),
    )
    .where("deleted_at", "is", null)
    .where("archived_at", opts.archived === true ? "is not" : "is", null)
    .where((eb) => {
      const agentVisible = eb.exists(
        eb
          .selectFrom("agents")
          .select(sql`1`.as("one"))
          .whereRef("agents.id", "=", "conversations.agent_id")
          .where("agents.org_id", "=", orgId)
          .where("agents.deleted_at", "is", null)
          .where(visibleTo(accountId)),
      );
      return serving.length === 0
        ? agentVisible
        : eb.or([agentVisible, externalOf(serving, "conversations")]);
    })
    .orderBy("updated_at", "desc")
    .orderBy("id", "desc")
    .limit(opts.limit);
  if (opts.agentId !== undefined) q = q.where("agent_id", "=", opts.agentId);
  if (opts.target !== undefined) q = q.where(targetIs(opts.target, "conversations"));
  if (opts.deviceId !== undefined) q = q.where("device_id", "=", opts.deviceId);
  if (opts.q !== undefined) {
    q = q.where(sql<boolean>`conversations.title ILIKE ${`%${escapeLike(opts.q)}%`} ESCAPE '\\'`);
  }
  if (opts.state !== undefined) {
    q = q.where(sql<boolean>`${activitySql("conversations")} = ${opts.state}`);
  }
  if (opts.after !== undefined) {
    const after = opts.after;
    q = q.where(
      (eb) =>
        sql<boolean>`(${eb.ref("updated_at")}, ${eb.ref("id")}) < (
          SELECT c.updated_at, c.id FROM capybara.conversations c
          WHERE c.id = ${after} AND c.org_id = ${orgId} AND c.account_id = ${accountId}
        )`,
    );
  }
  const rows = await q.execute();
  const agents = await listAgents(host, orgId, accountId, [
    ...new Set(rows.flatMap((r) => (r.agent_id === null ? [] : [r.agent_id]))),
  ]);
  const icons = await host.targetIcons.resolve(
    orgId,
    accountId,
    rows.map((r) => r.external),
  );
  const conversations = rows.map((r, i) => ({
    ...toView(r, icons[i] ?? null),
    agent: r.agent_id === null ? null : (agents.get(r.agent_id) ?? null),
  }));
  if (opts.total !== true) return { conversations };
  return { conversations, total: Number(rows[0]?.total_count ?? 0) };
}

export async function listConversationGroups(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  opts: {
    perGroup: number;
    limit: number;
    after?: string;
    archived?: boolean;
    q?: string;
    state?: "running" | "waiting";
  },
): Promise<{ groups: ConversationGroup[]; next: string | null; archivedCount: number }> {
  const serving = await servingTargets(host, orgId);
  const visibleAgents = host.db
    .selectFrom("agents")
    .select("agents.id")
    .where("agents.org_id", "=", orgId)
    .where("agents.deleted_at", "is", null)
    .where(visibleTo(accountId));
  // a chat conversation of a listed agent, or an external one of a serving target
  const listed = sql`((c.kind = 'chat' AND c.agent_id IN ${visibleAgents}) OR ${externalOf(serving, "c")})`;
  const archivedFilter =
    opts.archived === true ? sql`c.archived_at IS NOT NULL` : sql`c.archived_at IS NULL`;
  const searchFilter =
    opts.q === undefined ? sql`` : sql`AND c.title ILIKE ${`%${escapeLike(opts.q)}%`} ESCAPE '\\'`;
  const stateFilter =
    opts.state === undefined ? sql`` : sql`AND ${activitySql("c")} = ${opts.state}`;
  const cursor =
    opts.after === undefined
      ? sql``
      : sql`WHERE (g.latest_at, g.group_key) < (
          SELECT g2.latest_at, g2.group_key FROM g g2 WHERE g2.group_key = ${opts.after}
        )`;
  const { rows } = await sql<{
    group_key: string;
    device_name: string | null;
    device_available: boolean;
    latest_at: Date;
    agent_id: string | null;
    agent_name: string | null;
    profile_avatar: AgentAvatar | null;
    profile_updated_at: Date | null;
    id: string;
    org_id: string;
    account_id: string;
    title: string | null;
    title_source: TitleSource | null;
    selection: unknown;
    last_seq: string;
    created_at: Date;
    updated_at: Date;
    parent_conversation_id: string | null;
    automation_id: string | null;
    subject: ConversationSubject | null;
    subagent_type: string | null;
    archived_at: Date | null;
    device_id: string | null;
    project_name: string | null;
    project_path: string | null;
    kind: ConversationKind;
    external: ExternalRef | null;
    external_state: ExternalConversationState;
    activity: "running" | "waiting" | null;
  }>`
    WITH g AS (
      SELECT c.agent_id, c.external->>'extension' AS extension,
        c.external->>'targetKey' AS target_key,
        CASE WHEN c.kind = 'external' THEN c.device_id END AS target_device,
        ${groupKeySql("c")} AS group_key, max(c.updated_at) AS latest_at
      FROM capybara.conversations c
      WHERE c.org_id = ${orgId} AND c.account_id = ${accountId}
        AND c.deleted_at IS NULL AND ${archivedFilter} ${searchFilter} ${stateFilter}
        AND ${listed}
      GROUP BY 1, 2, 3, 4, 5
    ), page AS (
      SELECT g.agent_id, g.extension, g.target_key, g.target_device, g.group_key, g.latest_at FROM g
      ${cursor}
      ORDER BY g.latest_at DESC, g.group_key DESC
      LIMIT ${opts.limit + 1}
    )
    SELECT page.group_key, d.name AS device_name, d.id IS NOT NULL AS device_available, page.latest_at, page.agent_id, v.definition ->> 'name' AS agent_name,
      a.profile_avatar, a.profile_updated_at, cs.id, cs.org_id, cs.account_id, cs.title, cs.title_source, cs.selection, cs.last_seq,
      cs.created_at, cs.updated_at, cs.parent_conversation_id, cs.subagent_type,
      cs.archived_at, cs.device_id, cs.automation_id, cs.subject, cs.project_name, cs.project_path,
      cs.kind, cs.external, cs.external_state, cs.activity
    FROM page
    LEFT JOIN capybara.devices d ON d.id = page.target_device AND d.org_id = ${orgId}
      AND d.owner_kind = 'personal' AND d.owner_account_id = ${accountId} AND d.deleted_at IS NULL
    LEFT JOIN capybara.agents a ON a.id = page.agent_id
    LEFT JOIN capybara.agent_versions v ON v.agent_id = a.id AND v.version = a.current_version
    CROSS JOIN LATERAL (
      SELECT c.id, c.org_id, c.account_id, c.title, c.title_source, c.selection, c.last_seq,
        c.created_at, c.updated_at, c.parent_conversation_id, c.subagent_type,
        c.archived_at, c.device_id, c.automation_id, c.subject, c.project_name, c.project_path,
        c.kind, c.external, c.external_state, ${activitySql("c")} AS activity
      FROM capybara.conversations c
      WHERE c.org_id = ${orgId} AND c.account_id = ${accountId}
        AND c.deleted_at IS NULL AND ${archivedFilter} ${searchFilter} ${stateFilter}
        AND (
          (page.agent_id IS NOT NULL AND c.kind = 'chat' AND c.agent_id = page.agent_id)
          OR (page.agent_id IS NULL AND c.kind = 'external'
            AND c.external->>'extension' = page.extension
            AND c.external->>'targetKey' = page.target_key
            AND c.device_id IS NOT DISTINCT FROM page.target_device)
        )
      ORDER BY c.updated_at DESC, c.id DESC
      LIMIT ${opts.perGroup + 1}
    ) cs
    ORDER BY page.latest_at DESC, page.group_key DESC, cs.updated_at DESC, cs.id DESC
  `.execute(host.db.db);
  const groups: ConversationGroup[] = [];
  let current: ConversationGroup | undefined;
  const icons = await host.targetIcons.resolve(
    orgId,
    accountId,
    rows.map((r) => r.external),
  );
  for (const [i, r] of rows.entries()) {
    if (current?.key !== r.group_key) {
      current = {
        key: r.group_key,
        agent:
          r.agent_id === null || r.profile_updated_at === null
            ? null
            : toConversationAgent({
                id: r.agent_id,
                name: r.agent_name,
                profile_avatar: r.profile_avatar,
                profile_updated_at: r.profile_updated_at,
              }),
        // the newest conversation's label names its target (rows come newest first)
        target:
          r.agent_id === null && r.external !== null
            ? {
                extension: r.external.extension,
                targetKey: r.external.targetKey,
                label: r.external.label,
                deviceId: r.device_id,
                deviceName: r.device_name,
                deviceAvailable: r.device_available,
                icon: icons[i] ?? null,
                canNew: false,
              }
            : null,
        latestAt: r.latest_at,
        conversations: [],
        more: false,
      };
      groups.push(current);
    }
    if (current.conversations.length < opts.perGroup) {
      current.conversations.push(toView(r, icons[i] ?? null));
    } else current.more = true;
  }
  const page = groups.slice(0, opts.limit);
  const next = groups.length > opts.limit ? (page.at(-1)?.key ?? null) : null;
  // The archived entry's count ignores `q` and `state`
  const counted = await sql<{ n: string }>`
    SELECT count(*) AS n FROM capybara.conversations c
    WHERE c.org_id = ${orgId} AND c.account_id = ${accountId}
      AND c.deleted_at IS NULL AND c.archived_at IS NOT NULL
      AND ${listed}
  `.execute(host.db.db);
  return { groups: page, next, archivedCount: Number(counted.rows[0]?.n ?? 0) };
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
