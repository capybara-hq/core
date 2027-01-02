import type { SandboxHandle } from "@capybara-hq/plugin-sdk";
import { type SqlBool, sql } from "kysely";
import { conversationVisibleTo } from "../agents/agent-lookup.js";
import { avatarView } from "../agents/avatar-view.js";
import { directChatSql } from "../agents/direct.js";
import type { AgentAvatar } from "../agents/profile.js";
import type { DialInRelay } from "../dial-in/relay.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import type { DeviceProjectReach } from "../sandbox/device-sandbox.js";
import { projectBindingError, projectRoots } from "../sandbox/project-binding.js";
import type {
  ConversationAgent,
  ConversationListRow,
  ExternalConversationView,
  toView,
} from "./conversations.service.js";
import type { LocalObservationProjection } from "./external/local-observation-projection.js";
import type { TargetIcons } from "./external/target-icons.js";

/** Escapes `\`, `%` and `_` so user text is matched literally by `LIKE … ESCAPE '\'`. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * SQL for the activity of the conversation row aliased/named `ref` (a correlated subquery).
 * A run waiting on its sub-agents (status waiting with `wait_expires_at`, set only for a
 * `subagents` wait) is still working, so it reports `running`; only a wait for a person
 * (approval, input) reports `waiting`. An idle compact run is not activity (idle compaction spec
 * §6: quiet): the latest other run decides. An external conversation has no runs: its target's
 * reported `external_state` decides (`running` / `waiting`; `idle` and `ended` are no activity).
 */
export function activitySql(ref: string) {
  const id = sql.ref(`${ref}.id`);
  return sql<"running" | "waiting" | null>`CASE WHEN ${sql.ref(`${ref}.kind`)} = 'external'
    THEN CASE WHEN ${sql.ref(`${ref}.external_state`)} IN ('running', 'waiting')
      THEN ${sql.ref(`${ref}.external_state`)} END
    ELSE (
    SELECT CASE
      WHEN lr.status IN ('queued', 'running') THEN 'running'
      WHEN lr.status = 'waiting' AND lr.wait_expires_at IS NOT NULL THEN 'running'
      WHEN lr.status = 'waiting' THEN 'waiting' END
    FROM capybara.runs lr
    WHERE lr.conversation_id = ${id} AND lr.compact_origin IS DISTINCT FROM 'idle'
    ORDER BY lr.created_at DESC, lr.id DESC LIMIT 1
  ) END`;
}

/** A conversation target as the lists name it (`external.extension`, `external.targetKey`). */
export interface ConversationTargetRef {
  extension: string;
  targetKey: string;
}

/**
 * SQL: the conversation row aliased/named `ref` is an external conversation of one of `serving`
 * (the extensions serving `conversation-target@1` in the org); false when there are none.
 */
function externalOf(serving: readonly string[], ref: string) {
  if (serving.length === 0) return sql<SqlBool>`false`;
  return sql<SqlBool>`(${sql.ref(`${ref}.kind`)} = 'external'
    AND ${sql.ref(`${ref}.external`)}->>'extension' = ANY(${[...serving]}::text[]))`;
}

/** SQL: the conversation row aliased/named `ref` is an external conversation with target `t`. */
function targetIs(t: ConversationTargetRef, ref: string) {
  const ext = sql.ref(`${ref}.external`);
  return sql<SqlBool>`(${sql.ref(`${ref}.kind`)} = 'external'
    AND ${ext}->>'extension' = ${t.extension} AND ${ext}->>'targetKey' = ${t.targetKey})`;
}

export interface Scope {
  orgId: string;
  accountId: string;
  serving: string[];
}
export type Entry = "bot" | "direct" | "target";
export interface Filters {
  entry?: Entry;
  conversationId?: string;
  agentId?: string;
  deviceId?: string;
  target?: ConversationTargetRef;
  locationKey?: string;
  archived?: boolean | "all";
  q?: string;
  state?: "running" | "waiting";
}

export interface SidebarOptions {
  relay?: Pick<DialInRelay, "online">;
  interactive?: boolean;
  observations?: Pick<LocalObservationProjection, "read">;
}

export interface GroupOptions extends SidebarOptions {
  entry?: Entry;
  perGroup: number;
  limit: number;
  after?: string;
  archived?: boolean;
  q?: string;
  state?: "running" | "waiting";
}

interface DeviceLabel {
  deviceId: string;
  deviceName: string | null;
  deviceAvailable: boolean;
}

type Location =
  | { kind: "unbound" }
  | (DeviceLabel & { kind: "device" })
  | (DeviceLabel & { kind: "project"; project: { name: string; path: string } });

export type PendingAction = "approval" | "question" | "unknown";

export interface ConversationGroup {
  entry?: Entry;
  /** Includes matching conversations beyond the current row page. */
  pendingActions?: PendingAction[];
  /**
   * Earliest expiry among the owner's live local start reviews across all matching rows.
   * Independent of pendingActions. This display hint grants no authority.
   */
  localStartReview?: ConversationListRow["localStartReview"];
  key: string;
  location: Location;
  total: number;
  canNew: boolean;
  latestAt: Date;
  more: boolean;
  /** More uses this row cursor. The group page has its own cursor. */
  next: string | null;
  conversations: ConversationListRow[];
}

export interface GroupsPage {
  groups: ConversationGroup[];
  next: string | null;
  archivedCount: number;
  recentAgentIds: string[];
  cursorMissing?: true;
}

// JSON framing preserves exact path bytes and distinguishes a device-only binding from a
// directory. This is a scoped identifier only. It never substitutes for the visibility predicate.
export const locationKey = sql<string>`encode(sha256(convert_to(jsonb_build_array(
  conversations.org_id, conversations.account_id, conversations.device_id,
  CASE WHEN conversations.device_id IS NOT NULL THEN conversations.project_path END
)::text, 'UTF8')), 'hex') COLLATE "C"`;

// Native entry tabs group by visible Bot or as one direct group. Unfiltered history
// and the target tab retain exact device and directory keys for location actions.
export function groupKey(entry?: Entry) {
  if (entry !== "bot" && entry !== "direct") return locationKey;
  const bot = entry === "bot" ? sql`conversations.agent_id` : sql`NULL::text`;
  return sql<string>`encode(sha256(convert_to(jsonb_build_array(conversations.org_id,conversations.account_id,${entry}::text,${bot})::text,'UTF8')),'hex') COLLATE "C"`;
}

export function visibleConversations(db: KernelDb, scope: Scope, opts: Filters) {
  const { orgId, accountId, serving } = scope;
  const agents = db
    .selectFrom("agents")
    .select("agents.id")
    .where("agents.org_id", "=", orgId)
    .where("agents.deleted_at", "is", null)
    .where(conversationVisibleTo(accountId));
  let q = db
    .selectFrom("conversations")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .where(sql<boolean>`((conversations.kind='chat' AND conversations.agent_id IN ${agents})
      OR ${externalOf(serving, "conversations")})`);
  if (opts.entry === "target") q = q.where("kind", "=", "external");
  if (opts.entry === "bot" || opts.agentId !== undefined)
    q = q.where("kind", "=", "chat").where(directChatSql, "=", false);
  if (opts.entry === "direct") q = q.where(directChatSql);
  if (opts.conversationId !== undefined) q = q.where("id", "=", opts.conversationId);
  if (opts.archived !== "all") q = q.where("archived_at", opts.archived ? "is not" : "is", null);
  if (opts.locationKey !== undefined) q = q.where(groupKey(opts.entry), "=", opts.locationKey);
  if (opts.agentId !== undefined) q = q.where("agent_id", "=", opts.agentId);
  if (opts.target !== undefined) q = q.where(targetIs(opts.target, "conversations"));
  if (opts.deviceId !== undefined) q = q.where("device_id", "=", opts.deviceId);
  if (opts.q !== undefined) {
    q = q.where(sql<boolean>`conversations.title ILIKE ${`%${escapeLike(opts.q)}%`} ESCAPE '\\'`);
  }
  if (opts.state !== undefined) q = q.where(activitySql("conversations"), "=", opts.state);
  return q;
}

// The archived entry and the native picker both ignore the sidebar's search and cursor.
export async function historySummary(db: KernelDb, scope: Scope, entry?: Entry) {
  const visible = visibleConversations(db, scope, {
    archived: "all",
    ...(entry && { entry }),
  }).select([
    sql<string | null>`CASE WHEN NOT ${directChatSql} THEN agent_id END`.as("agent_id"),
    "archived_at",
    "updated_at",
  ]);
  const { rows } = await sql<{ archived: string; recent: string[] }>`
    WITH history AS ${visible}
    SELECT (SELECT count(*) FROM history WHERE archived_at IS NOT NULL) AS archived,
      ARRAY(SELECT agent_id FROM history WHERE archived_at IS NULL AND agent_id IS NOT NULL
        GROUP BY agent_id ORDER BY max(updated_at) DESC, agent_id DESC) AS recent
  `.execute(db.db);
  return { archivedCount: Number(rows[0]?.archived ?? 0), recentAgentIds: rows[0]?.recent ?? [] };
}

/** Preserve PostgreSQL microseconds across page requests. */
export function rowCursor(ref: "conversations" | "c") {
  const id = sql.ref(`${ref}.id`);
  const updated = sql.ref(`${ref}.updated_at`);
  return sql<string>`${id} || '.' || (extract(epoch FROM ${updated})*1000000)::bigint::text`;
}

export function locationAnchor(db: KernelDb, scope: Scope, opts: Filters, after: string) {
  const match = /^([a-zA-Z0-9_-]+)\.(-?\d{1,19})$/.exec(after);
  if (!match) return null;
  const [, id, micros] = match;
  if (!id || !micros) return null;
  const anchor = visibleConversations(db, scope, opts)
    .select("id")
    .where("id", "=", id)
    .where(sql<boolean>`extract(epoch FROM updated_at)*1000000 >= ${micros}::numeric`);
  return {
    anchor,
    before: sql<boolean>`(extract(epoch FROM updated_at)*1000000,id) < (${micros}::numeric,${id})`,
  };
}

type LocationRow = Parameters<typeof toView>[0] & {
  group_key: string;
  cursor: string;
  row_cursor: string;
  total: string;
  device_name: string | null;
  device_available: boolean;
  can_new: boolean;
  owner_machine: boolean;
  device_report: unknown;
  device_handle: SandboxHandle | null;
};

export function locationOf(row: LocationRow): Location {
  if (row.device_id === null) return { kind: "unbound" };
  const device = {
    deviceId: row.device_id,
    deviceName: row.device_name,
    deviceAvailable: row.device_available,
  };
  if (row.project_name !== null && row.project_path !== null)
    return {
      ...device,
      kind: "project",
      project: { name: row.project_name, path: row.project_path },
    };
  return { ...device, kind: "device" };
}

export async function locationRows(
  db: KernelDb,
  scope: Scope & {
    instanceProjectReach: () => Promise<DeviceProjectReach | undefined>;
    deviceProviders: string[];
    projectProviders: string[];
    ownerProviders: string[];
  },
  opts: Filters & { limit: number; perGroup: number; after?: string },
) {
  const visible = visibleConversations(db, scope, opts).select([
    "id",
    "updated_at",
    groupKey(opts.entry).as("group_key"),
    directChatSql.as("is_direct"),
  ]);
  // Freeze the original page boundary to microsecond precision. New activity in the cursor
  // group can't push already returned groups onto the next page. Still require a visible anchor.
  const [key, micros] = opts.after?.split(".") ?? [];
  const cursor =
    opts.after === undefined
      ? sql``
      : sql`
    AND EXISTS(SELECT 1 FROM ranked WHERE group_key=${key} AND rn=1
      AND extract(epoch FROM updated_at)*1000000 >= ${micros}::numeric)
    AND (extract(epoch FROM updated_at)*1000000,group_key) < (${micros}::numeric,${key})`;
  // Rank narrow authorized rows once. Fetch the full payload only by the selected primary
  // keys, never by the shared device or directory, which can also hold hidden conversations.
  const { rows } = await sql<LocationRow>`
    WITH visible AS ${visible}, ranked AS (
      SELECT *, row_number() OVER (PARTITION BY group_key ORDER BY updated_at DESC,id DESC) AS rn,
        count(*) OVER (PARTITION BY group_key) AS total
      FROM visible
    ), page AS (
      SELECT group_key,updated_at FROM ranked WHERE rn=1 ${cursor}
      ORDER BY updated_at DESC,group_key DESC LIMIT ${opts.limit + 1}
    )
    SELECT r.group_key, r.total,r.is_direct,
      ${rowCursor("c")} AS row_cursor,
      r.group_key || '.' || (extract(epoch FROM page.updated_at)*1000000)::bigint::text AS cursor,
      d.name AS device_name,d.id IS NOT NULL AS device_available,
      d.provider=ANY(${scope.ownerProviders}::text[]) AS owner_machine,
      CASE WHEN r.rn=1 AND p.name IS NOT NULL THEN d.report END AS device_report,
      CASE WHEN r.rn=1 AND p.name IS NOT NULL THEN i.handle END AS device_handle,
      (r.rn=1 AND d.id IS NOT NULL AND d.provider IS NOT NULL AND d.provider=ANY(${scope.deviceProviders}::text[])
        AND d.logged_out_at IS NULL AND d.engine_unauthorized_at IS NULL
        AND (i.provider IS NULL OR i.provider=d.provider)
        AND ((c.project_name IS NULL AND c.project_path IS NULL)
          OR (p.name IS NOT NULL AND d.provider=ANY(${scope.projectProviders}::text[])
            AND (p.confirmed_at IS NOT NULL OR d.provider<>ALL(${scope.ownerProviders}::text[]))))) AS can_new,
      c.id,c.org_id,c.agent_id,c.account_id,c.title,c.title_source,c.selection,c.last_seq,
      c.created_at,c.updated_at,c.parent_conversation_id,c.subagent_type,c.archived_at,c.device_id,c.device_policy,
      c.automation_id,c.subject,c.project_name,c.project_path,c.kind,c.external,c.external_state,
      ${activitySql("c")} AS activity
    FROM page JOIN ranked r ON r.group_key=page.group_key AND r.rn<=${opts.perGroup}
    JOIN capybara.conversations c ON c.id=r.id AND c.org_id=${scope.orgId} AND c.account_id=${scope.accountId}
    LEFT JOIN capybara.devices d ON d.id=c.device_id AND d.org_id=c.org_id
      AND d.owner_account_id=c.account_id AND d.owner_kind='personal' AND d.deleted_at IS NULL
    LEFT JOIN capybara.device_instances i ON i.device_id=d.id AND i.org_id=d.org_id
    LEFT JOIN capybara.device_projects p ON p.device_id=d.id AND p.name=c.project_name AND p.path=c.project_path
    ORDER BY page.updated_at DESC,page.group_key DESC,r.rn
  `.execute(db.db);
  const projects = rows.filter((row) => row.can_new && row.project_name !== null);
  const reach = projects.some((row) => !row.owner_machine)
    ? await scope.instanceProjectReach()
    : undefined;
  for (const row of projects) {
    if (row.project_name === null || row.project_path === null) continue;
    const roots = projectRoots(
      row.device_report,
      row.device_handle,
      row.owner_machine ? undefined : reach,
    );
    row.can_new =
      projectBindingError(
        { name: row.project_name, path: row.project_path },
        { ...roots, owner: row.owner_machine },
      ) === null;
  }
  return rows;
}

/** A {@link ConversationAgent} from an agent row and its current definition's name. */
export function toConversationAgent(r: {
  id: string;
  name: string | null;
  profile_avatar: unknown;
  profile_updated_at: Date;
}): ConversationAgent {
  return {
    id: r.id,
    name: r.name ?? "",
    profile: {
      avatar: avatarView(r.profile_avatar as AgentAvatar),
      updatedAt: r.profile_updated_at.toISOString(),
    },
  };
}

type HistoryFacet =
  | { kind: "agent"; agent: ConversationAgent }
  | ({ kind: "target" } & DeviceLabel &
      Pick<ExternalConversationView, "extension" | "targetKey" | "label" | "icon">);

export interface HistoryPage {
  conversations: ConversationListRow[];
  next: string | null;
  total?: number;
  cursorMissing?: true;
  facets?: HistoryFacet[];
}

/** Search and the selected chip narrow the page, never the available alternatives.
 * Rank only identity fields. Resolve display data once per distinct agent or target/device. */
export async function historyFacets(
  db: KernelDb,
  scope: Scope,
  archived: boolean,
  icons: Pick<TargetIcons, "resolve">,
  entry?: Entry,
): Promise<HistoryFacet[]> {
  const visible = visibleConversations(db, scope, { archived, ...(entry && { entry }) })
    .where(directChatSql, "=", false)
    .select([
      "id",
      "updated_at",
      "agent_id",
      sql`CASE WHEN kind='external' THEN device_id END`.as("device_id"),
      sql`external->>'extension'`.as("extension"),
      sql`external->>'targetKey'`.as("target_key"),
    ]);
  const { rows } = await sql<{
    agent_id: string | null;
    name: string | null;
    profile_avatar: unknown;
    profile_updated_at: Date;
    extension: string | null;
    target_key: string | null;
    label: string;
    icon_key: string | null;
    device_id: string | null;
    device_name: string | null;
    device_available: boolean;
  }>`
    WITH visible AS ${visible}, latest AS (
      SELECT DISTINCT ON (agent_id,extension,target_key,device_id) * FROM visible
      WHERE agent_id IS NOT NULL OR device_id IS NOT NULL
      ORDER BY agent_id,extension,target_key,device_id,updated_at DESC,id DESC
    )
    SELECT l.agent_id,v.definition->>'name' AS name,a.profile_avatar,a.profile_updated_at,
      l.extension,l.target_key,c.external->>'label' AS label,c.external->>'iconKey' AS icon_key,
      l.device_id,d.name AS device_name,d.id IS NOT NULL AS device_available
    FROM latest l
    JOIN capybara.conversations c ON c.id=l.id AND c.org_id=${scope.orgId} AND c.account_id=${scope.accountId}
    LEFT JOIN capybara.agents a ON a.id=l.agent_id AND a.org_id=c.org_id
    LEFT JOIN capybara.agent_versions v ON v.agent_id=a.id AND v.version=a.current_version
    LEFT JOIN capybara.devices d ON d.id=l.device_id AND d.org_id=c.org_id
      AND d.owner_kind='personal' AND d.owner_account_id=c.account_id AND d.deleted_at IS NULL
    ORDER BY l.updated_at DESC,l.id DESC
  `.execute(db.db);
  const resolved = await icons.resolve(
    scope.orgId,
    scope.accountId,
    rows.map((r) =>
      r.extension ? { extension: r.extension, iconKey: r.icon_key ?? undefined } : null,
    ),
  );
  const facets: HistoryFacet[] = [];
  for (const [i, r] of rows.entries()) {
    if (r.agent_id !== null)
      facets.push({ kind: "agent", agent: toConversationAgent({ ...r, id: r.agent_id }) });
    else if (r.extension && r.target_key && r.device_id)
      facets.push({
        kind: "target",
        extension: r.extension,
        targetKey: r.target_key,
        label: r.label,
        icon: resolved[i] ?? null,
        deviceId: r.device_id,
        deviceName: r.device_name,
        deviceAvailable: r.device_available,
      });
  }
  return facets;
}
