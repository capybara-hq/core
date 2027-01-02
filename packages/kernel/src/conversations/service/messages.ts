import type { ConversationSource } from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../../agents/definition.js";
import { computerRequired } from "../../devices/conversation-policy.js";
import { ApiError } from "../../errors.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import { projectSkillOf } from "../../runtime/context/project-root.js";
import type { RenderedInvocation } from "../../skills/invoke.js";
import { agentIdOfView } from "../conversation-agent.js";
import type { AppendEvent } from "../event-log.js";
import { type ConversationEvent, type LogContentBlock, refFileId } from "../events.js";
import { userMessageIdemKey } from "../idem-keys.js";
import { type MessageContext, readMessageContext } from "../message-context.js";
import { planSelection, readSelection, type Selection, sameSelection } from "../selection.js";
import { messageFiles, withFileLines } from "./sql-helpers.js";
import {
  type ConversationsHost,
  type ConversationView,
  type InternalMessageOptions,
  NO_REPLY_SKIPS,
  notFound,
  type ReplySkips,
  type ResolvedExtra,
  type UserMessageInput,
} from "./types.js";

/** The conversation's source (where it comes from: web, IM, an automation). */
async function sourceOf(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
): Promise<ConversationSource> {
  const row = await host.db
    .selectFrom("conversations")
    .select("source")
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .executeTakeFirstOrThrow();
  return row.source as ConversationSource;
}

function buildUserMessage(
  accountId: string,
  input: UserMessageInput,
  extra: ResolvedExtra,
  fileBlocks: LogContentBlock[],
  invoked: RenderedInvocation | undefined,
  context: MessageContext,
  markers: Pick<InternalMessageOptions, "schedule" | "automationEvent"> = {},
): AppendEvent {
  const { schedule, automationEvent } = markers;
  // a skill invocation's rendered text replaces the typed arguments as content[0]; tokens
  // put their placeholders into the text
  const text = invoked?.text ?? extra.text ?? input.text;
  return {
    type: "user_message",
    ...(input.clientMessageId !== undefined && {
      idemKey: userMessageIdemKey(input.clientMessageId),
    }),
    payload: {
      // Omit an empty text block when sending files only (providers reject empty text);
      // with `@` resources `text` is always non-empty (`content[0]`).
      content: [
        ...(text === "" ? [] : [{ type: "text" as const, text }]),
        ...extra.blocks,
        ...fileBlocks,
      ],
      ...(extra.attachments.length > 0 && { attachments: extra.attachments }),
      ...(extra.projectFiles !== undefined &&
        extra.projectFiles.length > 0 && { projectFiles: extra.projectFiles }),
      ...(extra.conversationRefs !== undefined &&
        extra.conversationRefs.length > 0 && { conversationRefs: extra.conversationRefs }),
      ...(extra.connectorMentions !== undefined &&
        extra.connectorMentions.length > 0 && { connectorMentions: extra.connectorMentions }),
      ...(extra.inline !== undefined && extra.inline.length > 0 && { inline: extra.inline }),
      authorAccountId: accountId,
      ...context,
      ...(input.clientMessageId !== undefined && { clientMessageId: input.clientMessageId }),
      ...(input.retryOf !== undefined && { retryOf: input.retryOf }),
      ...(invoked !== undefined && { skill: invoked.skill }),
      ...(schedule !== undefined && { schedule }),
      ...(automationEvent !== undefined && { automationEvent }),
    },
  };
}

export async function postUserMessageFlow(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
  input: UserMessageInput,
  signal?: AbortSignal,
): Promise<ConversationEvent> {
  const conv = await host.writable(orgId, conversationId, accountId);
  // A retry returns the written event before resolving today's model or resources.
  if (input.clientMessageId !== undefined) {
    const existing = await host.eventLog.findByIdem(
      conversationId,
      userMessageIdemKey(input.clientMessageId),
    );
    if (existing) {
      await host.runs.ensureRunAfterCommit(conversationId);
      return existing;
    }
  }
  if (
    conv.devicePolicy === "none" &&
    (input.tokens?.some((t) => t.type === "projectFile") ||
      (input.skill && projectSkillOf(input.skill.name)))
  )
    throw computerRequired();
  const namesConnectors =
    input.tokens?.some((t) => t.type === "connector" || t.type === "resource") === true;
  const needsAgent =
    input.model !== undefined ||
    input.effort !== undefined ||
    input.skill !== undefined ||
    namesConnectors;
  const agent = needsAgent
    ? (await host.agents.forConversation(orgId, agentIdOfView(conv), accountId)).definition
    : undefined;
  const extra = await host.resolveExtra(
    orgId,
    accountId,
    input,
    { ...conv, conversationId, signal },
    agent !== undefined && namesConnectors
      ? {
          agent,
          source: await sourceOf(host, orgId, conversationId),
          sandboxConversationId: conversationId,
        }
      : undefined,
  );
  const invoked =
    agent === undefined
      ? undefined
      : await host.prepareSkill(
          orgId,
          accountId,
          agentIdOfView(conv),
          { conversationId, deviceId: conv.deviceId },
          agent,
          {
            ...(input.skill !== undefined && { skill: input.skill }),
            text: extra.text ?? input.text,
          },
        );
  // one transaction: the sender, time zone and language are read with the message's write
  // (run context spec §3.2)
  let current = conv.selection;
  let posted: { event: ConversationEvent; skipped: ReplySkips; toSeq: number } | undefined;
  let next: Selection | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    next =
      agent === undefined
        ? null
        : await host.planSwitch(orgId, agent, current, input, conv.entry === "direct");
    const result = await host.postIn(
      orgId,
      conversationId,
      accountId,
      input,
      next,
      extra,
      invoked,
      input.model !== undefined || input.effort !== undefined ? current : undefined,
    );
    if ("selection" in result) {
      current = result.selection;
      continue;
    }
    posted = result;
    break;
  }
  if (posted === undefined) {
    throw new ApiError("conflict", "The conversation selection changed; send the message again");
  }
  const { event, skipped, toSeq } = posted;
  await host.eventLog.notify(conversationId, toSeq);
  await host.announceSkipped(skipped);
  if (next !== null) await host.eventLog.publishChanged(conversationId, "selection");
  // The message is written: it brings an archived conversation back into the default lists
  if (conv.archivedAt !== null) {
    await host.db
      .updateTable("conversations")
      .set({ archived_at: null })
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .execute();
    await host.eventLog.publishChanged(conversationId, "archived");
  }
  await host.runs.ensureRunAfterCommit(conversationId);
  return event;
}

export async function postInTx(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
  input: UserMessageInput,
  next: Selection | null,
  extra: ResolvedExtra,
  invoked: RenderedInvocation | undefined,
  expectedSelection: Selection | undefined,
): Promise<
  { event: ConversationEvent; skipped: ReplySkips; toSeq: number } | { selection: Selection }
> {
  // Serialize the partial pick with the append. Provider resolution runs outside this
  // transaction; if another send changed the selection, revalidate its model before retrying.
  const row = await host.db
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw notFound();
  if (expectedSelection !== undefined) {
    const selection = await readSelection(host.db.db, conversationId);
    if (!sameSelection(expectedSelection, selection)) return { selection };
  }

  const blocks = await host.bindIn(
    orgId,
    conversationId,
    accountId,
    messageFiles(input, extra),
    extra.fileLabels,
  );
  const written = await host.writeMessage(
    orgId,
    conversationId,
    accountId,
    input,
    next,
    extra,
    blocks,
    invoked,
  );
  const event = written.events.at(-1) as ConversationEvent;
  return {
    event,
    skipped: written.skipped,
    toSeq: Math.max(event.seq, written.skippedToSeq ?? 0),
  };
}

/**
 * The selection a message switches to, or null when it changes nothing. A model equal to the
 * agent's means "back to the agent's model" (null); a model change without `effort` resets the
 * effort. The target model must resolve (`agent.model_unavailable`) and declare the effort
 * (`validation_failed`). Resolving is the agent editor's check, for the org (its effective
 * provider config, spec B §5.5) and its disabled lists: a model the platform or the org disabled,
 * or a non-chat model, is refused (spec B §5.3), as the run worker's `fallBackIfUnavailable` falls
 * back from it.
 */
export async function planModelSwitch(
  host: ConversationsHost,
  orgId: string,
  agent: AgentDefinition,
  current: Selection,
  input: Pick<UserMessageInput, "model" | "effort">,
  direct = false,
): Promise<Selection | null> {
  const next = planSelection(direct ? null : agent.model, current, input);
  if (next === null) return null;
  const { model, effort } = next;
  const { info } = await host.providers.resolve(orgId, model ?? agent.model);
  if (effort !== null) {
    const knob = info.parameters.find((p) => p.key === "effort");
    const values = (knob?.schema as { enum?: unknown[] } | undefined)?.enum ?? [];
    if (!values.includes(effort)) {
      throw new ApiError("validation_failed", "Request validation failed", [
        { path: "effort", message: `The model does not offer effort "${effort}"` },
      ]);
    }
  }
  return next;
}

export async function checkPickFlow(
  host: ConversationsHost,
  orgId: string,
  conv: ConversationView,
  accountId: string,
  pick: Pick<UserMessageInput, "model" | "effort">,
): Promise<void> {
  if (pick.model === undefined && pick.effort === undefined) return;
  const agent = await host.agents.forConversation(orgId, agentIdOfView(conv), accountId);
  await host.planSwitch(orgId, agent.definition, conv.selection, pick, conv.entry === "direct");
}

export async function skipWaitsInTx(
  host: ConversationsHost,
  conversationId: string,
  accountId: string,
  messageSeq: number,
): Promise<{ skipped: ReplySkips; toSeq: number | null }> {
  const q = await host.questions.skipPendingIn(conversationId, accountId, messageSeq);
  const n = await host.approvals.skipNetworkIn(conversationId, accountId);
  for (const w of [...q.records, ...n.records]) await host.runs.resumeIn(w.runId, w.id);
  const here = n.seqs.get(conversationId);
  const toSeq = q.toSeq === null && here === undefined ? null : Math.max(q.toSeq ?? 0, here ?? 0);
  return { skipped: { questions: q.records, network: n.records, seqs: n.seqs }, toSeq };
}

export async function announceSkippedFlow(
  host: ConversationsHost,
  skipped: ReplySkips,
): Promise<void> {
  for (const q of skipped.questions) {
    await host.events.emit("question.answered", {
      id: q.id,
      orgId: q.orgId,
      conversationId: q.conversationId,
      runId: q.runId,
      outcome: "skipped",
    });
  }
  for (const [conversationId, seq] of skipped.seqs) {
    await host.eventLog.notify(conversationId, seq);
  }
  for (const a of skipped.network) {
    await host.events.emit("approval.decided", {
      id: a.id,
      orgId: a.orgId,
      conversationId: a.conversationId,
      runId: a.runId,
      status: "skipped",
    });
  }
}

export async function writeMessageTx(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
  input: UserMessageInput,
  next: Selection | null,
  extra: ResolvedExtra,
  blocks: LogContentBlock[],
  invoked: RenderedInvocation | undefined,
  internal: InternalMessageOptions = {},
): Promise<{
  events: ConversationEvent[];
  skipped: ReplySkips;
  skippedToSeq: number | null;
}> {
  const events: AppendEvent[] = [];
  if (next !== null) {
    events.push({
      type: "model_switched",
      ...(input.clientMessageId !== undefined && {
        idemKey: `switch:${input.clientMessageId}`,
      }),
      payload: { ...next, byAccountId: accountId, reason: "user" },
    });
  }
  const context = await readMessageContext(host.db.db, {
    orgId,
    accountId,
    senderName: input.senderName,
    browser: { timeZone: input.timeZone, locale: input.locale },
    im: input.im,
    timeZoneOverride: internal.timeZoneOverride,
  });
  events.push(buildUserMessage(accountId, input, extra, blocks, invoked, context, internal));
  const { events: written, fresh } = await host.eventLog.appendInReport(conversationId, events);
  const message = written.at(-1) as ConversationEvent;
  // the run this message starts is owed with it: the direct ensureRun after the commit may never
  // happen (the process died) or fail (transactional outbox spec §6)
  if (fresh.at(-1) === true) await host.runs.oweEnsureRun(conversationId, message.seq, orgId);
  // the files this message attached were first referred to by it (a queued message's files keep
  // a null `first_seq`: they were attached when queued, before the message had a seq)
  const fileIds = blocks.flatMap((b) =>
    (b.type === "image" || b.type === "document" || b.type === "file") && b.source.kind === "ref"
      ? [refFileId(b.source)]
      : [],
  );
  if (fileIds.length > 0) {
    await host.db.db
      .updateTable("conversation_files")
      .set({ first_seq: message.seq })
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("file_id", "in", fileIds)
      .where("first_seq", "is", null)
      .execute();
  }
  const skips =
    fresh.at(-1) === true
      ? await host.skipWaitsIn(conversationId, accountId, message.seq)
      : { skipped: NO_REPLY_SKIPS, toSeq: null };
  if (next !== null) {
    const db = host.db.db;
    // the cache follows the log (a retried message's switch may be an old, deduped event that a
    // later switch already replaced), read under the row lock append took
    await db
      .updateTable("conversations")
      .set({ selection: JSON.stringify(await readSelection(db, conversationId)) })
      .where("id", "=", conversationId)
      .where("org_id", "=", orgId)
      .execute();
  }
  return { events: written, skipped: skips.skipped, skippedToSeq: skips.toSeq };
}

/**
 * Renders the message's skill invocation (phase D), or undefined when it has none. Resolved
 * against the agent's current version and, for an existing conversation, its trial drafts.
 */
export async function prepareSkillFlow(
  host: ConversationsHost,
  orgId: string,
  accountId: string,
  agentId: string,
  where: {
    conversationId: string | undefined;
    deviceId: string | null;
    project?: { name: string; path: string };
  },
  agent: AgentDefinition,
  input: Pick<UserMessageInput, "skill" | "text">,
): Promise<RenderedInvocation | undefined> {
  if (input.skill === undefined) return undefined;
  const { conversationId, deviceId, project } = where;
  return host.invoker.prepare({
    orgId,
    agentId,
    accountId,
    ...(conversationId !== undefined && { conversationId }),
    ...(project !== undefined && { project }),
    deviceId,
    agent,
    name: input.skill.name,
    args: input.text,
  });
}

export async function prepareQueuedSkillFlow(
  host: ConversationsHost,
  orgId: string,
  conv: ConversationView,
  accountId: string,
  input: Pick<UserMessageInput, "skill" | "text">,
): Promise<RenderedInvocation | undefined> {
  if (input.skill === undefined) return undefined;
  if (conv.devicePolicy === "none" && projectSkillOf(input.skill.name)) throw computerRequired();
  const agent = await host.agents.forConversation(orgId, agentIdOfView(conv), accountId);
  return host.prepareSkill(
    orgId,
    accountId,
    agentIdOfView(conv),
    { conversationId: conv.id, deviceId: conv.deviceId },
    agent.definition,
    input,
  );
}

export async function bindFilesInTx(
  host: ConversationsHost,
  orgId: string,
  conversationId: string,
  accountId: string,
  files: readonly string[],
  labels?: ReadonlyMap<string, string>,
): Promise<LogContentBlock[]> {
  if (files.length === 0) return [];
  const blocks = await host.libraryFiles.attachForMessage(orgId, conversationId, accountId, files);
  afterCommit(() => host.eventLog.publishChanged(conversationId, "files"));
  return withFileLines(blocks, labels);
}
