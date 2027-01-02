import { sql } from "kysely";
import { directChatSql } from "../../agents/direct.js";
import { projectFilePath } from "../../devices/project-paths.js";
import { clipped } from "../../devices/project-rules.js";
import { ApiError } from "../../errors.js";
import {
  attachmentMeta,
  type ReadResource,
  resourceBlockText,
} from "../../tools/connector-content.js";
import type { MentionableConnectorsService } from "../../tools/mentionable-connectors.js";
import { READ_RESOURCE } from "../../tools/resources.js";
import { agentIdOf } from "../conversation-agent.js";
import { activitySql } from "../conversation-lists.js";
import { conversationRefText, REF_TURN_MESSAGES, refMessageText } from "../conversation-ref.js";
import { TARGET_POINT } from "../external/external-calls.js";
import {
  connectorMentionText,
  foldLabel,
  MENTION_LOAD_MAX_TOOLS,
  type MessageToken,
  numberLabels,
  placeholder,
  renderInline,
  tokenEntityKey,
} from "../inline-tokens.js";
import {
  conversationRefUnavailable,
  projectFileText,
  projectFileUnavailable,
  uploadsBeside,
} from "./sql-helpers.js";
import type {
  ConnectorMention,
  ConversationRefMeta,
  ConversationsHost,
  MessageAgentContext,
  ProjectFilesTarget,
  ResolvedExtra,
  UserMessageInput,
} from "./types.js";

/** Resolves what a message's tokens reference before it is written ({@link resolveTokens}). */
export async function resolveExtraFlow(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  input: Pick<UserMessageInput, "text" | "tokens" | "files" | "skill">,
  target?: ProjectFilesTarget,
  agentContext?: MessageAgentContext,
): Promise<ResolvedExtra> {
  if (input.tokens !== undefined) {
    return resolveTokens(host, orgId, accountId, input, input.tokens, target, agentContext);
  }
  return { blocks: [], attachments: [] };
}

/**
 * {@link resolveExtraFlow} for a message with tokens (composer inline tokens spec §3), as the
 * sender, outside any transaction; any refusal writes nothing. Each entity is resolved once however
 * often its token repeats: project file paths are normalized first (a path leaving the project →
 * `device.path_outside_project` before anything is read), then the connectors named and the
 * resources' connectors against the agent's tools in one resolution
 * (`MentionableConnectorsService.resolveForMessage`: `conversation.connector_unavailable`),
 * the project files and the referenced conversations as without tokens, the resources last
 * (`ConnectorContent.readResources`; one whose `read_resource` the agent is not offered →
 * `connector.resources_disabled`), and the files' names. Labels are numbered per kind in text
 * order (file tokens before uploads); each marker becomes its placeholder in the text (the trimmed
 * arguments of a skill invocation, where `inline` then points). Blocks, in order: resources,
 * project files, conversations, connector mentions; the files' blocks follow in the write.
 */
async function resolveTokens(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  input: Pick<UserMessageInput, "text" | "files" | "skill">,
  tokens: readonly MessageToken[],
  target: ProjectFilesTarget | undefined,
  agentContext: MessageAgentContext | undefined,
): Promise<ResolvedExtra> {
  // keyed first: a project file path leaving the project is refused before anything is read
  const keyed = tokens.map((t) => ({ t, key: tokenEntityKey(t) }));
  const distinct = <K extends MessageToken["type"]>(kind: K) => {
    const seen = new Set<string>();
    return keyed.flatMap(({ t, key }) => {
      if (t.type !== kind || seen.has(key)) return [];
      seen.add(key);
      return [t as Extract<MessageToken, { type: K }>];
    });
  };
  const named = distinct("connector").map((t) => t.connectorId);
  const resourceRefs = distinct("resource").map(({ connectorId, uri }) => ({ connectorId, uri }));
  const paths = [...new Set(distinct("projectFile").map((t) => projectFilePath(t.path)))];
  const conversationIds = distinct("conversation").map((t) => t.id);
  const fileTokenIds = distinct("file").map((t) => t.id);
  // a file both named by a token and uploaded is attached once, as the token
  const uploads = uploadsBeside(input.files ?? [], fileTokenIds);
  // the per-message file cap, before anything remote is read (attaching checks it again)
  host.libraryFiles.checkMessageFileCount(fileTokenIds.length + uploads.length);

  // the agent's tools first (the database only), then the checks as without tokens, the
  // resources (remote reads) last
  let resolved: Awaited<ReturnType<MentionableConnectorsService["resolveForMessage"]>> | undefined;
  if (named.length > 0 || resourceRefs.length > 0) {
    if (agentContext === undefined) {
      throw new Error("resolveTokens: connector or resource tokens need the agent's context");
    }
    resolved = await host.mentions.resolveForMessage(
      orgId,
      agentContext.agent,
      {
        source: agentContext.source,
        ...(agentContext.noComputer && { noComputer: true }),
        sandboxConversationId: agentContext.sandboxConversationId,
      },
      named,
    );
  }
  const toolSearch = resolved?.toolSearch === true;
  const mentioned = resolved?.connectors ?? [];
  const files = await checkProjectFiles(
    host,
    orgId,
    accountId,
    paths.map((path) => ({ path })),
    target,
  );
  const conversations = await readConversationRefs(
    host,
    orgId,
    accountId,
    conversationIds.map((id) => ({ id })),
    target?.conversationId,
  );
  const read: ReadResource[] =
    resolved === undefined || resourceRefs.length === 0
      ? []
      : await host.content.readResources(
          orgId,
          accountId,
          resourceRefs,
          new Set(
            resolved.tools.flatMap((t) =>
              t.source.kind === "connector" &&
              t.source.resources === true &&
              t.source.name === READ_RESOURCE
                ? [t.source.connectorId]
                : [],
            ),
          ),
        );
  const fileNames = await host.libraryFiles.labelsFor(orgId, accountId, [
    ...fileTokenIds,
    ...uploads,
  ]);

  // labels, numbered per kind in text order
  const connectorName = new Map<string, string>([
    ...mentioned.map((c) => [c.id, c.name] as const),
    ...read.map((r) => [r.connectorId, r.connectorName] as const),
  ]);
  const connectorLabels = numberLabels(
    keyed.flatMap(({ t }) =>
      t.type === "connector" || t.type === "resource"
        ? [
            {
              key: t.connectorId,
              label: foldLabel(connectorName.get(t.connectorId) ?? t.connectorId),
            },
          ]
        : [],
    ),
  );
  const resourceName = new Map(read.map((r) => [`resource:${r.connectorId}:${r.uri}`, r.name]));
  const conversationTitle = new Map(
    conversations.map((c) => [`conversation:${c.meta.id}`, c.meta.title]),
  );
  const labelOfKey = (t: MessageToken, key: string): string => {
    switch (t.type) {
      case "connector":
        return foldLabel(connectorName.get(t.connectorId) ?? t.connectorId);
      case "resource":
        return foldLabel(resourceName.get(key) ?? t.uri);
      case "file":
        return foldLabel(fileNames.get(t.id) ?? t.id);
      case "projectFile":
        return foldLabel(key.slice("projectFile:".length));
      case "conversation":
        return foldLabel(conversationTitle.get(key) ?? "") || "Untitled conversation";
    }
  };
  // numbered per kind (each kind has its own placeholder), file tokens before uploads
  const kindLabels = new Map<string, string>();
  for (const kind of ["resource", "file", "projectFile", "conversation"] as const) {
    const items = [
      ...keyed
        .filter(({ t }) => t.type === kind)
        .map(({ t, key }) => ({ key, label: labelOfKey(t, key) })),
      ...(kind === "file"
        ? uploads.map((id) => ({ key: `file:${id}`, label: foldLabel(fileNames.get(id) ?? id) }))
        : []),
    ];
    for (const [k, v] of numberLabels(items)) kindLabels.set(k, v);
  }
  const labelOf = (t: MessageToken): string =>
    t.type === "connector"
      ? (connectorLabels.get(t.connectorId) ?? t.connectorId)
      : (kindLabels.get(tokenEntityKey(t)) ?? "");
  const connectorLabelOf = (id: string): string => connectorLabels.get(id) ?? id;
  const rendered = renderInline(
    input.skill === undefined ? input.text : input.text.trim(),
    // `inline` names a project file by its normalized path
    tokens.map((t) => (t.type === "projectFile" ? { ...t, path: projectFilePath(t.path) } : t)),
    labelOf,
    connectorLabelOf,
  );

  const connectorMentions: ConnectorMention[] = mentioned.map((c) => {
    const keys = c.tools.map((t) => t.key);
    return {
      connectorId: c.id,
      slug: c.slug,
      name: c.name,
      toolCount: keys.length,
      // recorded whatever the send-time tool search state: request building reads the loaded
      // keys only under tool search, so they are inert when a step has it off
      loadedTools: keys.length <= MENTION_LOAD_MAX_TOOLS ? keys : [],
    };
  });
  const blocks = [
    ...read.map((r) =>
      resourceBlockText(
        r,
        placeholder(
          "resource",
          kindLabels.get(`resource:${r.connectorId}:${r.uri}`) ?? r.name,
          connectorLabelOf(r.connectorId),
        ),
      ),
    ),
    ...(files?.paths ?? []).map(
      (path) =>
        `${placeholder("projectFile", kindLabels.get(`projectFile:${path}`) ?? path)} ${projectFileText(path, files?.root ?? "")}`,
    ),
    ...conversations.map(
      (c) =>
        `${placeholder("conversation", kindLabels.get(`conversation:${c.meta.id}`) ?? "")}\n${c.text}`,
    ),
    ...mentioned.map((c) =>
      connectorMentionText({
        label: connectorLabelOf(c.id),
        name: foldLabel(c.name),
        slug: c.slug,
        toolCount: c.tools.length,
        toolSearch,
      }),
    ),
  ].map((text) => ({ type: "text" as const, text }));
  const fileLabels = new Map(
    [...fileTokenIds, ...uploads].map((id) => [id, kindLabels.get(`file:${id}`) ?? id]),
  );
  return {
    blocks,
    text: rendered.text,
    inline: rendered.inline,
    connectorMentions,
    fileTokenIds,
    fileLabels,
    attachments: read.map(attachmentMeta),
    ...(files !== undefined && {
      projectFiles: files.paths.map((path) => ({ path })),
      projectRoot: files.root,
    }),
    ...(conversations.length > 0 && { conversationRefs: conversations.map((c) => c.meta) }),
  };
}

/**
 * {@link resolveExtraFlow}'s referenced conversations (@ conversations spec §1), read as the
 * sender outside any transaction, once each in the body's order. Each must be the sender's own
 * chat in this org, not deleted, its agent still visible (`readable` plus `kind = 'chat'`), or
 * their external conversation whose extension serves the org (local agents spec Part 2); any
 * other → `conversation.reference_unavailable` (`details: [{ id }]`, the same for every case);
 * one with no `user_message` yet → the same code with `reason: "empty"`; the conversation
 * being written in → `conversation.reference_self`.
 */
async function readConversationRefs(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  refs: readonly { id: string }[],
  selfId: string | undefined,
): Promise<{ text: string; meta: ConversationRefMeta }[]> {
  if (refs.length === 0) return [];
  const ids = [...new Set(refs.map((r) => r.id))];
  if (selfId !== undefined && ids.includes(selfId)) {
    throw new ApiError(
      "conversation.reference_self",
      "A message cannot reference the conversation it is written in; remove that reference",
      [{ id: selfId }],
    );
  }
  const refused: { id: string; reason?: "empty" }[] = [];
  const read: { text: string; meta: ConversationRefMeta }[] = [];
  for (const id of ids) {
    const one = await host.readConversationRef(orgId, accountId, id);
    if (one === "unavailable") refused.push({ id });
    else if (one === "empty") refused.push({ id, reason: "empty" });
    else read.push(one);
  }
  // the unavailable ones first: a client reads the first detail's reason for its copy
  if (refused.length > 0) {
    throw conversationRefUnavailable([
      ...refused.filter((r) => r.reason === undefined),
      ...refused.filter((r) => r.reason !== undefined),
    ]);
  }
  return read;
}

async function referenceAgentName(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  row: { agent_id: string | null; is_direct: boolean },
) {
  const agent = await host.agents.forConversation(orgId, agentIdOf(row), accountId);
  return row.is_direct ? null : agent.definition.name;
}

/** One referenced conversation's block and metadata, or why it cannot be referenced. */
export async function readSingleConversationRef(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  id: string,
): Promise<{ text: string; meta: ConversationRefMeta } | "unavailable" | "empty"> {
  const row = await host.db
    .selectFrom("conversations")
    .select([
      "id",
      "kind",
      "title",
      "agent_id",
      "external",
      "external_state",
      "updated_at",
      directChatSql.as("is_direct"),
    ])
    .select(activitySql("conversations").as("activity"))
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("deleted_at", "is", null)
    // a sub-agent's or an eval replay conversation is never referenced
    .where("kind", "in", ["chat", "external"])
    .executeTakeFirst();
  if (!row) return "unavailable";
  const external = row.kind === "external";
  let agentName: string | null;
  if (external) {
    // an external conversation is named by its target (local agents spec Part 2, call 10a), and
    // referenced while its extension serves the org
    if (
      row.external === null ||
      !(await host.points.serves(orgId, TARGET_POINT, row.external.extension))
    )
      return "unavailable";
    agentName = row.external.label;
  } else {
    try {
      agentName = await referenceAgentName(host, orgId, accountId, row);
    } catch (e) {
      if (e instanceof ApiError && e.code === "agent.not_found") return "unavailable";
      throw e;
    }
  }
  // an external conversation's turns are its mirrored messages (no summaries: never compacted)
  const userType = external ? "external_user_message" : "user_message";
  const turnTypes = external
    ? (["external_user_message", "external_message"] as const)
    : (["user_message", "assistant_message"] as const);
  // the latest summary (conversation_events_compaction_summary_idx), then the newest messages
  // after what it covers
  // org-filter: conversation id was verified in orgId above
  const summary = await host.db
    .selectFrom("conversation_events")
    .select(["seq", sql<unknown>`payload`.as("payload")])
    .where("conversation_id", "=", id)
    .where("type", "=", "compaction_summary")
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  const summaryPayload = summary?.payload as { coversUpToSeq: number; text: string } | undefined;
  // org-filter: conversation id was verified in orgId above
  const rows = await host.db
    .selectFrom("conversation_events")
    .select(["seq", "type", sql<unknown>`payload`.as("payload")])
    .where("conversation_id", "=", id)
    .where("type", "in", turnTypes)
    // only messages with text count toward the cap (a run's tool-only steps carry none)
    .where(
      external
        ? sql<boolean>`payload ->> 'text' <> ''`
        : sql<boolean>`payload -> 'content' @> '[{"type":"text"}]'::jsonb`,
    )
    .where("seq", ">", String(summaryPayload?.coversUpToSeq ?? 0))
    .orderBy("seq", "desc")
    .limit(REF_TURN_MESSAGES)
    .execute();
  // nothing to quote: no summary and no message of the person yet (a long run's text replies may
  // fill the newest rows, and a files-only message has no text, so the log is asked when they
  // hold none)
  if (summary === undefined && !rows.some((r) => r.type === userType)) {
    // org-filter: conversation id was verified in orgId above
    const anyUser = await host.db
      .selectFrom("conversation_events")
      .select("seq")
      .where("conversation_id", "=", id)
      .where("type", "=", userType)
      .limit(1)
      .executeTakeFirst();
    if (anyUser === undefined) return "empty";
  }
  const messages = rows
    .slice()
    .reverse()
    .map((r) => ({
      role: r.type === userType ? ("user" as const) : ("assistant" as const),
      text: refMessageText(r.type, r.payload),
    }))
    .filter((m) => m.text !== "");
  const upToSeq = Math.max(Number(rows[0]?.seq ?? 0), Number(summary?.seq ?? 0));
  return {
    text: conversationRefText({
      id,
      title: row.title,
      agentName,
      lastActiveAt: row.updated_at,
      running: row.activity === "running",
      summary: summaryPayload?.text ?? null,
      messages,
    }),
    meta: {
      id,
      title: row.title,
      source: summary === undefined ? "excerpt" : "summary",
      upToSeq,
    },
  };
}

/** {@link resolveExtraFlow}'s project file check: the normalized paths and the root, or none. */
async function checkProjectFiles(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  refs: readonly { path: string }[],
  target: ProjectFilesTarget | undefined,
): Promise<{ paths: string[]; root: string } | undefined> {
  if (refs.length === 0) return undefined;
  const project = target?.project;
  if (!project || target?.deviceId == null) {
    throw projectFileUnavailable(
      "This conversation has no device project, so it cannot reference project files; start it in a project",
      [{ reason: "no_project" }],
    );
  }
  // normalized first (a path leaving the project is refused before the device is asked), once each
  const paths = [...new Set(refs.map((r) => projectFilePath(r.path)))];
  const { missing } = await host.projectFiles.statAll(
    { orgId, accountId, deviceId: target.deviceId },
    project.path,
    paths,
    target.signal,
  );
  if (missing.length > 0) {
    throw projectFileUnavailable(
      `${clipped(missing[0] as string)} is not a file in the project ${project.name}; pick it again`,
      // the whole normalized path, so the composer can mark the token it came from
      missing.map((path) => ({ path })),
    );
  }
  return { paths, root: project.path };
}
