import { type QueryClient, replaceEqualDeep, type UseQueryOptions } from "@tanstack/react-query";
import { ApiClientError } from "../api";
import { getConversationDevice } from "../artifacts";
import {
  type BackgroundTaskOutput,
  type BackgroundTaskUnavailable,
  type Conversation,
  type ConversationEvent,
  fromStart,
  getAgentTree,
  getConversation,
  getConversationUsage,
  getToolInfo,
  listBackgroundTasks,
  listEventsBefore,
  listQueue,
  listSubagents,
  readBackgroundTaskOutput,
  readToolOutput,
  renameConversation,
  type ToolInfo,
  toolOutputSize,
} from "../conversations";
import { fileText, listFiles } from "../files";
import { listFilePreviewers, renderFilePreview } from "../previewers";
import { toolKeysOf } from "../tool-keys";
import type { UiLocale } from "../ui";
import { appendEvents, type EventWindow } from "./conversation-events";
import { approvalQuery, invocableSkillsQuery, questionQuery } from "./conversation-org";
import { defineQuery } from "./define";
import { keys } from "./keys";
import { membersQuery } from "./members";
import { mountedClock } from "./observations";
import { permissionsQuery } from "./permissions";

export * from "./conversation-events";
export * from "./conversation-org";

/**
 * The conversation page's reads (web query cache spec §5, §6): the row and the event log, the
 * pieces outside the log (queue, files, device, sub-agents, usage, tool info) and the org's
 * configuration the page shows (models, connectors, contributions, limits, skills).
 */

// Stamps belong to the actual GET. A cache write, hydration or remount cannot
// restart a send's lifetime. Use the longer elapsed time across sleep or a clock adjustment.
const sendReads = new WeakMap<object, { wall: number; monotonic: number }>();
export function sendTimeLeft(wait: { remainingMs: number | null }) {
  const start = sendReads.get(wait);
  if (
    !start ||
    wait.remainingMs === null ||
    !Number.isInteger(wait.remainingMs) ||
    wait.remainingMs > 600000
  )
    return 0;
  const elapsed = Math.max(Date.now() - start.wall, performance.now() - start.monotonic);
  return elapsed >= 0 ? Math.max(0, wait.remainingMs - elapsed) : 0;
}

/** The conversation row (title, agent, selection). */
export const conversationQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).row(),
    fn: async ({ client, signal }) => {
      const load = async () => {
        const start = { wall: Date.now(), monotonic: performance.now() };
        const { conversation } = await getConversation(orgId, id, signal);
        for (const wait of conversation.localSendWaits ?? []) sendReads.set(wait, start);
        return conversation;
      };
      const clock = mountedClock(client, keys.org(orgId).conversation(id).row());
      if (!clock) return load();
      const page = await clock.read(
        async () => ({ conversations: [await load()] as const }),
        signal,
      );
      return page.conversations[0];
    },
    // An equal lifetime on a new reply is a different sample, stamped at request start.
    keep: (old, next) =>
      (next as Conversation)?.localStartReview || (next as Conversation)?.localSendWaits
        ? next
        : replaceEqualDeep(old, next),
    freshness: "live",
  });

/**
 * The log's last page (`before=end`, turn-aligned by the kernel), in seq order: the stream appends
 * to it ({@link appendEvents}) and scrolling up prepends the pages before it
 * ({@link loadEarlierEvents}). Never refetched wholesale while cached (`events` freshness), and a
 * later hydration merges into it ({@link mergeHydratedEvents}) instead of replacing what the
 * stream appended or the reader loaded.
 */
export const eventsQuery = (orgId: string, id: string) =>
  defineQuery<EventWindow>({
    key: keys.org(orgId).conversation(id).events(),
    fn: () =>
      listEventsBefore(orgId, id, "end").then((r) => ({
        events: r.events,
        turnsBefore: r.turnsBefore ?? 0,
        people: r.people,
      })),
    freshness: "events",
  });

/** Messages an older version queued (leftovers the kernel still sends) and whether they are paused. */
export const queueQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).queue(),
    fn: () =>
      listQueue(orgId, id).then((r) => ({
        items: r.items,
        paused: r.paused,
        ...(r.pauseReason !== undefined ? { pauseReason: r.pauseReason } : {}),
      })),
    freshness: "live",
  });

/** The conversation's file outputs (the kernel's order: newest first by first delivery). */
export const filesQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).files(),
    fn: () => listFiles(orgId, id),
    freshness: "live",
  });

/**
 * The device the conversation runs in (with its state); `null` when none is bound or the bound
 * one was deleted (the conversation's `deviceId` tells which).
 */
export const conversationDeviceQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).device(),
    fn: () => getConversationDevice(orgId, id),
    freshness: "live",
  });

/** The sub-agents, newest first (read once one was dispatched). */
export const subagentsQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).subagents(),
    fn: () => listSubagents(orgId, id).then((r) => r.subagents),
    freshness: "live",
  });

/**
 * The agent tree of a root conversation (the agent map's level 1, and the composer's agents chip:
 * read once the conversation has dispatched a sub-agent).
 */
export const agentTreeQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).agentTree(),
    fn: ({ signal }) => getAgentTree(orgId, id, signal).then((r) => r.root),
    freshness: "live",
  });

/** The tokens with the sub-agents' (read once one was dispatched). */
export const usageQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).usage(),
    fn: () => getConversationUsage(orgId, id).then((r) => r.usage),
    freshness: "live",
  });

/**
 * Whether the log names background tasks the background section reads (background Bash spec §5):
 * a `Bash` call with `run_in_background: true`, a `background_task_finished`, or a dispatched
 * sub-agent (whose own tasks the section nests under it; they are in the child's log, not here).
 * A window that does not start at the log's beginning may (history paging spec §5): read then.
 */
export function hasBackgroundTasks(events: readonly ConversationEvent[]): boolean {
  // a window that does not start at the beginning may hold the launch above it
  if (!fromStart(events)) return true;
  return events.some(
    (e) =>
      e.type === "background_task_finished" ||
      e.type === "subagent_dispatched" ||
      (e.type === "assistant_message" &&
        e.payload.content.some(
          (b) =>
            b.type === "tool_call" &&
            b.name === "Bash" &&
            typeof b.input === "object" &&
            b.input !== null &&
            (b.input as Record<string, unknown>).run_in_background === true,
        )),
  );
}

/** The background tasks, the conversation's and its sub-agents', newest first. */
export const backgroundTasksQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).background(),
    fn: () => listBackgroundTasks(orgId, id).then((r) => r.tasks),
    freshness: "live",
  });

/** How often the output panel reads a running task's output again. */
export const TASK_OUTPUT_POLL_MS = 2000;

/**
 * A task's output tail; `{ unreadable }` when nothing is readable now (409
 * `background_task.output_unavailable`, with its reason when the kernel sent one). Polled every
 * {@link TASK_OUTPUT_POLL_MS} while the task runs ({@link taskOutputPollMs}); `changed: background`
 * reads it once more when the task finishes.
 */
export const taskOutputQuery = (orgId: string, id: string, taskId: string) =>
  defineQuery<BackgroundTaskOutput | { unreadable: BackgroundTaskUnavailable | null }>({
    key: keys.org(orgId).conversation(id).backgroundOutput(taskId),
    fn: () =>
      readBackgroundTaskOutput(orgId, id, taskId).catch((e: unknown) => {
        if (e instanceof ApiClientError && e.code === "background_task.output_unavailable")
          return { unreadable: unavailableOf(e.rawDetails[0]) };
        throw e;
      }),
    freshness: "live",
  });

const REASONS = new Set<string>([
  "starting",
  "not_started",
  "device_offline",
  "suspended",
  "rebuilt",
  "output_missing",
  "no_access",
  "unavailable",
  "read_failed",
]);

/** The 409's `details[0]`, when it is a reason the page knows. */
function unavailableOf(d: unknown): BackgroundTaskUnavailable | null {
  if (typeof d !== "object" || d === null) return null;
  const { reason, provider } = d as Record<string, unknown>;
  if (typeof reason !== "string" || !REASONS.has(reason)) return null;
  return {
    reason: reason as BackgroundTaskUnavailable["reason"],
    provider: typeof provider === "string" ? provider : null,
  };
}

/** The output query's `refetchInterval`: every 2 s while the task runs, never once it ended. */
export const taskOutputPollMs = (status: string | undefined): number | false =>
  status === "running" ? TASK_OUTPUT_POLL_MS : false;

/** The most keys one `GET …/tools?keys=` takes (kernel `TOOL_INFO_MAX_KEYS`). */
const TOOL_BATCH = 100;

/** Display metadata of the tools `toolKeys` name (in batches); the key holds them sorted. */
export const toolInfoQuery = (orgId: string, id: string, toolKeys: readonly string[]) => {
  const sorted = [...toolKeys].sort();
  return defineQuery<ToolInfo[]>({
    key: keys.org(orgId).conversation(id).toolInfo(sorted),
    fn: async () => {
      const batches: string[][] = [];
      for (let i = 0; i < sorted.length; i += TOOL_BATCH)
        batches.push(sorted.slice(i, i + TOOL_BATCH));
      const answers = await Promise.all(batches.map((b) => getToolInfo(orgId, id, b)));
      return answers.flatMap((a) => a.tools);
    },
    freshness: "orgConfig",
  });
};

/** A call's full archived output (paged in; `complete: false` past the most it reads). */
export const toolOutputQuery = (orgId: string, id: string, outputId: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).output(outputId, "text"),
    fn: () => readToolOutput(orgId, id, outputId),
    freshness: "events",
  });

/** The size (characters) of a call's archived output, for "View all". */
export const toolOutputSizeQuery = (orgId: string, id: string, outputId: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).output(outputId, "size"),
    fn: () => toolOutputSize(orgId, id, outputId),
    freshness: "events",
  });

/** The extension previewers that accept a file. */
export const filePreviewersQuery = (orgId: string, id: string, fileId: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).filePreviewers(fileId),
    fn: () => listFilePreviewers(orgId, id, fileId).then((r) => r.previewers),
    freshness: "orgConfig",
  });

/** A file's preview by an extension previewer (a rendered view). */
export const filePreviewQuery = (
  orgId: string,
  id: string,
  fileId: string,
  p: { plugin: string; id: string },
  locale: UiLocale,
) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).filePreview(fileId, `${p.plugin}/${p.id}`, locale),
    fn: () => renderFilePreview(orgId, id, fileId, p, locale).then((r) => r.view),
    freshness: "live",
  });

/** A file's text for the built-in previews (the first bytes; `truncated` past them). */
export const fileTextQuery = (orgId: string, id: string, fileId: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).filePreview(fileId, "builtin", ""),
    fn: ({ signal }) => fileText(orgId, id, fileId, signal),
    freshness: "live",
  });

/** Both route prefetch and hash navigation require a known owner of an internal root. */
export function ownsAgentMap(
  row: Conversation | undefined,
  accountId: string | undefined,
): boolean {
  return (
    accountId !== undefined &&
    row?.accountId === accountId &&
    row.kind !== "external" &&
    !row.parentConversationId
  );
}

/**
 * What the conversation page reads once it has the log and the row (the route's `then`, as
 * today's snapshot did): the tool info the events name, the sub-agents, usage and (a root
 * conversation's) agent tree once one was dispatched (or the window does not start at the log's
 * beginning), the background tasks once the log names one
 * ({@link hasBackgroundTasks}), the members once a run another account stopped shows, and the
 * agent's invocable skills (with the conversation's trial drafts when it is the caller's), and
 * the approvals and questions the window names without their outcome ({@link openWaitReads}).
 */
export function conversationFollowUps(
  orgId: string,
  id: string,
  events: readonly ConversationEvent[],
  row: Conversation,
  accountId: string | undefined,
): UseQueryOptions<unknown, ApiClientError>[] {
  const out: UseQueryOptions<unknown, ApiClientError>[] = [];
  const add = <T>(o: UseQueryOptions<T, ApiClientError>) =>
    out.push(o as unknown as UseQueryOptions<unknown, ApiClientError>);
  const tools = toolKeysOf(events);
  if (tools.length > 0) add(toolInfoQuery(orgId, id, tools));
  // a window that does not start at the beginning may have a dispatch above it
  if (!fromStart(events) || events.some((e) => e.type === "subagent_dispatched")) {
    add(subagentsQuery(orgId, id));
    add(usageQuery(orgId, id));
    // the composer's agents chip counts the whole tree from the first paint (AC3); a sub-agent
    // conversation has no tree of its own (the API answers 404)
    if (ownsAgentMap(row, accountId)) add(agentTreeQuery(orgId, id));
  }
  if (hasBackgroundTasks(events)) add(backgroundTasksQuery(orgId, id));
  const stoppedByOther = events.some(
    (e) =>
      e.type === "run_aborted" &&
      e.payload.byAccountId !== null &&
      e.payload.byAccountId !== accountId,
  );
  if (stoppedByOther) add(membersQuery(orgId));
  // Unlike the legacy skills fallback, an unknown account never authorizes this owner-only read.
  if (accountId !== undefined && row.accountId === accountId) add(permissionsQuery(orgId, id));
  const mine = row.accountId === undefined || row.accountId === accountId;
  // a local agent's conversation has no agent, so no skills
  if (row.agentId !== null) add(invocableSkillsQuery(orgId, row.agentId, mine ? id : undefined));
  const waits = openWaitReads(events);
  for (const a of waits.approvals) add(approvalQuery(orgId, a));
  for (const q of waits.questions) add(questionQuery(orgId, q));
  return out;
}

/**
 * The approvals and questions whose state the log does not carry, so their cards read it: a
 * sub-agent's (`subagent_waiting` names only the id; its decision is logged in the child) and an
 * approval of this log whose `approval_decided` the window has not reached. Read before the first
 * paint, a decided card never paints as pending first.
 */
export function openWaitReads(events: readonly ConversationEvent[]): {
  approvals: string[];
  questions: string[];
} {
  const approvals = new Set<string>();
  const questions = new Set<string>();
  for (const e of events) {
    if (e.type === "subagent_waiting") {
      if (e.payload.kind === "approval" && e.payload.approvalId !== undefined)
        approvals.add(e.payload.approvalId);
      else if (e.payload.kind === "input" && e.payload.questionId !== undefined)
        questions.add(e.payload.questionId);
    } else if (e.type === "approval_requested") approvals.add(e.payload.approvalId);
    else if (e.type === "approval_decided") approvals.delete(e.payload.approvalId);
  }
  return { approvals: [...approvals], questions: [...questions] };
}

/**
 * The messages this tab sent to a conversation, by `clientMessageId`, with this tab's clock at the
 * send (`Date.now()`; per query client, in the browser): the working line and the composer's
 * running mode wait for their runs, at most 60 s from that time (conversation send spec §2.2;
 * never against the server's `createdAt`, which another clock wrote). It survives the `/` →
 * `/chat/<id>` handoff (the seed adds the first message); a send the kernel refused is removed
 * again. Never sent to the server.
 */
const sentBy = new WeakMap<QueryClient, Map<string, Map<string, number>>>();
export function sentHereOf(qc: QueryClient, orgId: string, id: string): Map<string, number> {
  let byConv = sentBy.get(qc);
  if (byConv === undefined) {
    byConv = new Map();
    sentBy.set(qc, byConv);
  }
  const scope = `${orgId}/${id}`;
  let sent = byConv.get(scope);
  if (sent === undefined) {
    sent = new Map();
    byConv.set(scope, sent);
  }
  return sent;
}

/**
 * A conversation just created with its first message (conversation send spec §2.1): the create's
 * answer is the row and every event the create wrote (`events`, from seq 1: a `model_switched`
 * before the message when the send switched), and a new
 * conversation has an empty queue, no files and no device, so those are known answers too and
 * `/chat/<id>` reads none of them; its stream opens after the last event's seq.
 */
export function seedNewConversation(
  qc: QueryClient,
  orgId: string,
  conversation: Conversation,
  answer: { event: ConversationEvent; events: readonly ConversationEvent[] },
  /** This tab's clock when the message was sent (default: now). */
  sentAt: number = Date.now(),
): void {
  const c = keys.org(orgId).conversation(conversation.id);
  const { event } = answer;
  if (event.type === "user_message" && event.payload.clientMessageId !== undefined)
    sentHereOf(qc, orgId, conversation.id).set(event.payload.clientMessageId, sentAt);
  qc.setQueryData<Conversation>(c.row(), conversation);
  // An external create returns a summary, even with a title. The owner detail carries
  // the recorded model, effort and mode revision. Never wait for an SSE title hint.
  if (conversation.kind === "external")
    void qc.prefetchQuery({ ...conversationQuery(orgId, conversation.id), staleTime: 0 });
  const log = [...answer.events].sort((a, b) => a.seq - b.seq);
  qc.setQueryData<EventWindow>(c.events(), (cur) => cur ?? { events: [], turnsBefore: 0 });
  appendEvents(qc, orgId, conversation.id, log);
  const empty = <T>(key: readonly unknown[], value: T) => {
    if (qc.getQueryData(key) === undefined) qc.setQueryData<T>(key, value);
  };
  empty(c.queue(), { items: [], paused: false });
  empty(c.files(), []);
  // a conversation with no device bound has nothing to read; a bound one is read on demand
  if (!conversation.deviceId) empty(c.device(), null);
  let marks = seededAt.get(qc);
  if (marks === undefined) {
    marks = new Map();
    seededAt.set(qc, marks);
  }
  marks.set(`${orgId}/${conversation.id}`, Date.now());
}

/**
 * Conversations whose cache {@link seedNewConversation} just seeded, by `<orgId>/<id>`, with the
 * seed's time: their first stream open is no catch-up (nothing outside the log can have changed
 * since the answer), so it invalidates no side key and checks no title.
 */
const seededAt = new WeakMap<QueryClient, Map<string, number>>();
/** How long after the seed the stream's first events still count as the answer's own run. */
const SEEDED_WINDOW_MS = 10_000;
export function isFreshlySeeded(qc: QueryClient, orgId: string, id: string): boolean {
  const at = seededAt.get(qc)?.get(`${orgId}/${id}`);
  return at !== undefined && Date.now() - at < SEEDED_WINDOW_MS;
}

/**
 * Renames a conversation with its cached row taking the title first: the stream's `changed: title`
 * for this rename then finds the row unchanged and reads the sidebar's groups no second time. The
 * answer refreshes the row. A failure rolls back only its optimistic title, preserving concurrent
 * updates such as a revoked local mode. A row not cached is left alone.
 */
export async function renameWithRow(
  qc: QueryClient,
  orgId: string,
  conversationId: string,
  title: string,
): Promise<Conversation> {
  const rowKey = keys.org(orgId).conversation(conversationId).row();
  // A read of the row in flight would land over the new title (or revert to its state later).
  await qc.cancelQueries({ queryKey: rowKey });
  const before = qc.getQueryData<Conversation>(rowKey);
  if (before !== undefined) qc.setQueryData<Conversation>(rowKey, { ...before, title });
  try {
    const { conversation } = await renameConversation(orgId, conversationId, title);
    if (before !== undefined && conversation.kind === "external") {
      // The rename response omits owner fields. Keep the live detail while refreshing,
      // including any mode change delivered while the PATCH was in flight.
      await qc.cancelQueries({ queryKey: rowKey, exact: true });
      qc.setQueryData<Conversation>(
        rowKey,
        (current) =>
          current && {
            ...current,
            title: conversation.title,
            titleSource: conversation.titleSource,
          },
      );
      await qc.prefetchQuery({ ...conversationQuery(orgId, conversationId), staleTime: 0 });
    } else if (before !== undefined) qc.setQueryData<Conversation>(rowKey, conversation);
    return conversation;
  } catch (e) {
    if (before !== undefined) {
      qc.setQueryData<Conversation>(rowKey, (current) =>
        current?.title === title && current.titleSource === before.titleSource
          ? { ...current, title: before.title }
          : undefined,
      );
    }
    throw e;
  }
}
