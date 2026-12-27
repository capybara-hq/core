import type { ExternalConversationState } from "@capybara-hq/plugin-sdk";
import { type SqlBool, sql } from "kysely";
import { avatarView } from "../../agents/avatar-view.js";
import type { AgentAvatar } from "../../agents/profile.js";
import type {
  ConversationKind,
  ConversationSubject,
  ExternalRef,
  TitleSource,
} from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { NamedIcon } from "../../extensions/plugin-icons.js";
import { cacheWriteTierRows } from "../../models/cache-write-usage.js";
import { type LogContentBlock, refFileId } from "../events.js";
import type { TargetIcons } from "../external/target-icons.js";
import { fileLine, foldLabel, numberLabels } from "../inline-tokens.js";
import { NO_SELECTION, type Selection } from "../selection.js";
import {
  COLUMNS,
  type ConversationAgent,
  type ConversationTargetRef,
  type ConversationView,
  type ProjectState,
  type ResolvedExtra,
  type UsageRow,
  type UsageTotals,
  type UserMessageInput,
} from "./types.js";

/**
 * SQL for the {@link ProjectState} of the conversation row aliased/named `ref` (a correlated
 * subquery on the latest `project_root` event, served by `conversation_events_project_root_idx`).
 */
// org-filter: correlated subquery over an outer conversations query filtered by org_id
export function projectStateSql(ref: string) {
  const id = sql.ref(`${ref}.id`);
  return sql<ProjectState | null>`(
    SELECT CASE
      WHEN pe.payload ? 'unavailable'
        THEN jsonb_build_object('unavailable', pe.payload->'unavailable'->>'reason')
      ELSE jsonb_build_object('loaded', true, 'agentsMd', pe.payload ? 'agentsMd') END
    FROM capybara.conversation_events pe
    WHERE pe.conversation_id = ${id} AND pe.type = 'project_root'
    ORDER BY pe.seq DESC LIMIT 1
  )`;
}

/** The columns of a single-conversation response: {@link COLUMNS} and its project state. */
export const viewColumns = () =>
  [...COLUMNS, projectStateSql("conversations").as("project_state")] as const;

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

/**
 * SQL: the conversation row aliased/named `ref` is an external conversation of one of `serving`
 * (the extensions serving `conversation-target@1` in the org); false when there are none.
 */
export function externalOf(serving: readonly string[], ref: string) {
  if (serving.length === 0) return sql<SqlBool>`false`;
  return sql<SqlBool>`(${sql.ref(`${ref}.kind`)} = 'external'
    AND ${sql.ref(`${ref}.external`)}->>'extension' = ANY(${[...serving]}::text[]))`;
}

/**
 * SQL: the `ConversationGroup` key of the conversation row aliased/named `ref`: its agent id,
 * or `target/<extension>/<targetKey>/<deviceId>` for an external conversation.
 */
export function groupKeySql(ref: string) {
  const ext = sql.ref(`${ref}.external`);
  return sql<string>`CASE WHEN ${sql.ref(`${ref}.kind`)} = 'external'
    THEN 'target/' || (${ext}->>'extension') || '/' || (${ext}->>'targetKey') || '/' || COALESCE(${sql.ref(`${ref}.device_id`)}, '')
    ELSE ${sql.ref(`${ref}.agent_id`)} END`;
}

/** SQL: the conversation row aliased/named `ref` is an external conversation with target `t`. */
export function targetIs(t: ConversationTargetRef, ref: string) {
  const ext = sql.ref(`${ref}.external`);
  return sql<SqlBool>`(${sql.ref(`${ref}.kind`)} = 'external'
    AND ${ext}->>'extension' = ${t.extension} AND ${ext}->>'targetKey' = ${t.targetKey})`;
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

/**
 * The model-visible text of one referenced project file (composer menus §5): English, logged in
 * the `user_message`, so replay rebuilds it from the log as it is.
 */
export const projectFileText = (path: string, root: string): string =>
  `Referenced project file: ${path} (in the project root ${root}; read it with Read when needed).`;

/** A message's uploads without the files its file tokens already name (attached once). */
export const uploadsBeside = (
  uploads: readonly string[],
  fileTokenIds: readonly string[],
): string[] => {
  const named = new Set(fileTokenIds);
  return uploads.filter((id) => !named.has(id));
};

/** The files a message attaches, in block order: its file tokens' files, then its uploads. */
export const messageFiles = (
  input: Pick<UserMessageInput, "files">,
  extra: Pick<ResolvedExtra, "fileTokenIds">,
): string[] => {
  const tokens = extra.fileTokenIds ?? [];
  return [...tokens, ...uploadsBeside(input.files ?? [], tokens)];
};

/**
 * The files' blocks with a `[file: <label>]` text block before each media block (composer inline
 * tokens spec §3.3), so the model reads which file each one is (an image is sent bare). A file
 * with no given label is labelled by its name, numbered after the given labels.
 */
export function withFileLines(
  blocks: readonly LogContentBlock[],
  labels?: ReadonlyMap<string, string>,
): LogContentBlock[] {
  const given = labels ?? new Map<string, string>();
  const numbered = numberLabels([
    ...[...given].map(([id, label]) => ({ key: id, label })),
    ...blocks.flatMap((b) =>
      (b.type === "image" || b.type === "document" || b.type === "file") && b.source.kind === "ref"
        ? [{ key: refFileId(b.source), label: foldLabel(b.name ?? "") }]
        : [],
    ),
  ]);
  return blocks.flatMap((b) =>
    (b.type === "image" || b.type === "document" || b.type === "file") && b.source.kind === "ref"
      ? [
          {
            type: "text" as const,
            text: fileLine(
              given.get(refFileId(b.source)) ?? numbered.get(refFileId(b.source)) ?? "",
            ),
          },
          b,
        ]
      : [b],
  );
}

/**
 * A referenced conversation that cannot be referenced (422, `details: [{ id, reason? }]`): one
 * code and one message for every case, so another person's conversation reads as a missing one.
 */
export const conversationRefUnavailable = (details: { id: string; reason?: "empty" }[]): ApiError =>
  new ApiError(
    "conversation.reference_unavailable",
    details.every((d) => d.reason === "empty")
      ? "A referenced conversation has no messages yet; remove it and send again"
      : "A referenced conversation is not available; remove it and send again",
    details,
  );

/** A message's project file that cannot be referenced (422, `details: [{ path }]` or `reason`). */
export const projectFileUnavailable = (message: string, details: unknown[]): ApiError =>
  new ApiError("conversation.project_file_unavailable", message, details);

/** A conversation row (its {@link COLUMNS}) as the {@link ConversationView} the routes answer. */
export function toView(
  r: {
    id: string;
    org_id: string;
    kind: ConversationKind;
    agent_id: string | null;
    external: ExternalRef | null;
    external_state: ExternalConversationState;
    account_id: string;
    title: string | null;
    title_source: TitleSource | null;
    selection: unknown;
    last_seq: string;
    created_at: Date;
    updated_at: Date;
    parent_conversation_id: string | null;
    subagent_type: string | null;
    archived_at: Date | null;
    device_id: string | null;
    automation_id: string | null;
    subject: ConversationSubject | null;
    project_name: string | null;
    project_path: string | null;
    activity?: "running" | "waiting" | null;
    project_state?: ProjectState | null;
  },
  icon: NamedIcon | null = null,
): ConversationView {
  return {
    id: r.id,
    orgId: r.org_id,
    kind: r.kind,
    agentId: r.agent_id,
    external:
      r.external === null
        ? null
        : {
            icon,
            extension: r.external.extension,
            targetKey: r.external.targetKey,
            label: r.external.label,
            state: r.external_state,
          },
    accountId: r.account_id,
    title: r.title,
    titleSource: r.title_source,
    selection: (r.selection as Selection | null) ?? NO_SELECTION,
    lastSeq: Number(r.last_seq),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    parentConversationId: r.parent_conversation_id,
    subagentType: r.subagent_type,
    archivedAt: r.archived_at,
    deviceId: r.device_id,
    automationId: r.automation_id,
    subject:
      r.subject === null
        ? null
        : {
            source: r.subject.source,
            kind: r.subject.kind,
            id: r.subject.id,
            title: r.subject.title,
          },
    project:
      r.project_name !== null && r.project_path !== null
        ? { name: r.project_name, path: r.project_path }
        : null,
    projectState: r.project_state ?? null,
    activity: r.activity ?? null,
  };
}

/** The sums of the `usage` events matching `where` (over `conversation_events e`), one row. */
// org-filter: callers scope `where` to conversations already filtered by org_id
export const usageSums = (where: ReturnType<typeof sql>) => sql`
  WITH usage_events AS (
    SELECT e.payload
    FROM capybara.conversation_events e
    WHERE e.type = 'usage' AND ${where}
  ), write_tiers AS (
    SELECT tier.ttl, sum(tier.tokens) AS tokens
    FROM usage_events e
    CROSS JOIN LATERAL (${cacheWriteTierRows(sql`e.payload`)}) tier
    GROUP BY tier.ttl
  )
  SELECT
    coalesce(sum((e.payload->>'inputTokens')::bigint), 0) AS input_tokens,
    coalesce(sum((e.payload->>'outputTokens')::bigint), 0) AS output_tokens,
    coalesce(sum((e.payload->>'cacheReadTokens')::bigint), 0) AS cache_read_tokens,
    coalesce(sum((e.payload->>'cacheWriteTokens')::bigint), 0) AS cache_write_tokens,
    (SELECT jsonb_agg(jsonb_build_object('ttl', ttl, 'tokens', tokens) ORDER BY ttl)
     FROM write_tiers) AS cache_write_by_ttl
  FROM usage_events e
`;

export const toUsage = (r: UsageRow): UsageTotals => ({
  inputTokens: Number(r.input_tokens),
  outputTokens: Number(r.output_tokens),
  cacheReadTokens: Number(r.cache_read_tokens),
  cacheWriteTokens: Number(r.cache_write_tokens),
  ...(r.cache_write_by_ttl !== null && { cacheWriteByTtl: r.cache_write_by_ttl }),
});

export async function toTargetView(
  icons: Pick<TargetIcons, "resolve">,
  row: Parameters<typeof toView>[0],
) {
  if (!row.external?.iconKey) return toView(row);
  const [icon] = await icons.resolve(row.org_id, row.account_id, [row.external]);
  return toView(row, icon ?? null);
}
