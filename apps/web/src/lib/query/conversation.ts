import type { DehydratedState, QueryClient, UseQueryOptions } from "@tanstack/react-query";
import { listModels } from "../agents";
import { ApiClientError } from "../api";
import { getApproval } from "../approvals";
import { getConversationDevice } from "../artifacts";
import {
  getConnector,
  getMyToolPolicies,
  listConnectorKinds,
  listConnectorPrompts,
  listConnectorResources,
  listConnectors,
  listMentionableConnectors,
} from "../connectors";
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
  listAllEvents,
  listBackgroundTasks,
  listEvents,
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
import type { PersonRef } from "../people";
import { listFilePreviewers, renderFilePreview } from "../previewers";
import { getQuestion } from "../questions";
import { projectBindingKey } from "../sha256";
import { listInvocableSkills } from "../skills";
import { toolKeysOf } from "../tool-keys";
import { listUiContributions, type UiLocale } from "../ui";
import { getUploadLimits } from "../uploads";
import { defineQuery } from "./define";
import { keys } from "./keys";
import { membersQuery } from "./members";
import { permissionsQuery } from "./permissions";

/**
 * The conversation page's reads (web query cache spec §5, §6): the row and the event log, the
 * pieces outside the log (queue, files, device, sub-agents, usage, tool info) and the org's
 * configuration the page shows (models, connectors, contributions, limits, skills).
 */

/** The conversation row (title, agent, selection). */
export const conversationQuery = (orgId: string, id: string) =>
  defineQuery({
    key: keys.org(orgId).conversation(id).row(),
    fn: ({ signal }) => getConversation(orgId, id, signal).then((r) => r.conversation),
    freshness: "live",
  });

/**
 * The cached part of a conversation's log (history paging spec §3): `events` is a contiguous
 * suffix of the log in seq order, `turnsBefore` how many runs started before its first event.
 */
export interface EventWindow {
  events: ConversationEvent[];
  turnsBefore: number;
  /**
   * The accounts the cached events name, by id (the events response's `people`, read time). An id
   * the map lacks has left the platform. Absent in a window nothing has read yet (a seeded one).
   */
  people?: Record<string, PersonRef>;
}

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
    fn: () => getAgentTree(orgId, id).then((r) => r.root),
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

/**
 * The agent's invocable skills for the composer's `/` menu, with the conversation's trial drafts
 * when `conversationId` is the caller's own. A conversation the caller cannot read lists without it.
 */
export const invocableSkillsQuery = (
  orgId: string,
  agentId: string,
  conversationId?: string,
  /** A new conversation's picked device project: its skills as last read (no conversation yet). */
  project?: { deviceId: string; name: string; path: string },
) => {
  const pick =
    conversationId === undefined && project
      ? {
          deviceId: project.deviceId,
          name: project.name,
          binding: projectBindingKey(project.deviceId, project.name, project.path),
        }
      : undefined;
  return defineQuery({
    key: keys.org(orgId).invocableSkills(agentId, conversationId ?? null, pick),
    fn: () =>
      listInvocableSkills(orgId, agentId, conversationId, pick)
        .catch((e: unknown) => {
          if (
            conversationId !== undefined &&
            e instanceof ApiClientError &&
            e.code === "conversation.not_found"
          )
            return listInvocableSkills(orgId, agentId);
          throw e;
        })
        .then((r) => r.skills),
    freshness: "orgConfig",
  });
};

/** The extensions' UI contributions of every org-reachable slot (`useSlotContributions` filters). */
export const contributionsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).contributions(),
    fn: () => listUiContributions(orgId).then((r) => r.items),
    freshness: "orgConfig",
  });

/** The org's connectors (`{ connectors }`, as the kernel answers). */
export const connectorsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).connectors(),
    fn: () => listConnectors(orgId),
    // live like the inbox: other people's requests and switches change its request fields
    freshness: "live",
  });

/** The connector kinds the org can create connectors of (`{ kinds }`; org admins). */
export const connectorKindsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).connectorKinds(),
    fn: () => listConnectorKinds(orgId),
    freshness: "orgConfig",
  });

/** The attachment limits the composer checks files against. */
export const attachmentLimitsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).attachmentLimits(),
    fn: () => getUploadLimits(orgId),
    freshness: "orgConfig",
  });

/**
 * The org's chat models by provider (`{ providers }`, as the kernel answers): what an agent, a
 * conversation or a template can run, so every picker reads this one.
 */
export const modelsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).models("chat"),
    fn: () => listModels(orgId, "chat"),
    // live like the inbox: other people's requests and switches change its request fields
    freshness: "live",
  });

/** The org's enabled models of every kind (the purposes pick by the purpose's kind). */
export const allModelsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).models("all"),
    fn: () => listModels(orgId),
    // live like the inbox: other people's requests and switches change its request fields
    freshness: "live",
  });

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

/** One approval as its approver reads it (a viewer who may not decide gets a 404). */
export const approvalQuery = (orgId: string, approvalId: string) =>
  defineQuery({
    key: keys.org(orgId).approval(approvalId),
    fn: () => getApproval(orgId, approvalId).then((r) => r.approval),
    freshness: "live",
  });

/** One question (a sub-agent's, which the parent's log names only by id). */
export const questionQuery = (orgId: string, questionId: string) =>
  defineQuery({
    key: keys.org(orgId).question(questionId),
    fn: () => getQuestion(orgId, questionId).then((r) => r.question),
    freshness: "live",
  });

/** One connector's detail (its auth decides how Connect starts). */
export const connectorQuery = (orgId: string, connectorId: string) =>
  defineQuery({
    key: keys.org(orgId).connector(connectorId),
    fn: () => getConnector(orgId, connectorId).then((r) => r.connector),
    freshness: "orgConfig",
  });

/** The viewer's own tool policies for their connection of one connector (the card's 权限). */
export const myToolPoliciesQuery = (orgId: string, connectorId: string) =>
  defineQuery({
    key: keys.org(orgId).connectorMyPolicies(connectorId),
    fn: () => getMyToolPolicies(orgId, connectorId),
    freshness: "mine",
  });

/** The connectors' prompts for the composer's `/` menu. */
export const connectorPromptsQuery = (orgId: string) =>
  defineQuery({
    key: keys.org(orgId).connectorPrompts(),
    fn: () => listConnectorPrompts(orgId),
    freshness: "orgConfig",
  });

/** One connector's resources for the `@` menu's second level, searched on the kernel by `query`. */
export const connectorResourcesQuery = (orgId: string, connectorId: string, query: string) =>
  defineQuery({
    key: keys.org(orgId).connectorResources(connectorId, query),
    fn: () => listConnectorResources(orgId, connectorId, query),
    freshness: "orgConfig",
  });

/**
 * The connectors the `@` menu offers for `agentId` (composer inline tokens spec §4): read once per
 * agent and filtered in the browser as the query changes.
 */
export const mentionableConnectorsQuery = (orgId: string, agentId: string) =>
  defineQuery({
    key: keys.org(orgId).mentionableConnectors(agentId),
    fn: () => listMentionableConnectors(orgId, agentId).then((r) => r.connectors),
    freshness: "orgConfig",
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

/** `a` and `b` merged by seq: none twice, ascending. */
function mergeBySeq(
  a: readonly ConversationEvent[],
  b: readonly ConversationEvent[],
): ConversationEvent[] {
  const bySeq = new Map<number, ConversationEvent>();
  for (const e of a) bySeq.set(e.seq, e);
  for (const e of b) if (!bySeq.has(e.seq)) bySeq.set(e.seq, e);
  return [...bySeq.values()].sort((x, y) => x.seq - y.seq);
}

/**
 * Two windows of one log united by seq when they overlap or touch (the earlier start's
 * `turnsBefore`); disjoint ones would leave a gap, so `incoming` (the newer read) wins whole.
 */
export function mergeWindows(cached: EventWindow, incoming: EventWindow): EventWindow {
  const a = cached.events;
  const b = incoming.events;
  const people = { ...cached.people, ...incoming.people };
  const withPeople = (w: EventWindow): EventWindow =>
    Object.keys(people).length === 0 ? w : { ...w, people };
  if (a.length === 0) return withPeople(incoming);
  if (b.length === 0) return withPeople(cached);
  const aFirst = (a[0] as ConversationEvent).seq;
  const bFirst = (b[0] as ConversationEvent).seq;
  const aLast = (a.at(-1) as ConversationEvent).seq;
  const bLast = (b.at(-1) as ConversationEvent).seq;
  if (bFirst > aLast + 1 || aFirst > bLast + 1) return withPeople(incoming);
  return withPeople({
    events: mergeBySeq(a, b),
    turnsBefore: aFirst <= bFirst ? cached.turnsBefore : incoming.turnsBefore,
  });
}

const isEventsKey = (k: readonly unknown[]) =>
  k.length === 5 && k[0] === "org" && k[2] === "conversation" && k[4] === "events";

/**
 * A dehydrated state (a later server render: `router.refresh()`) with every conversation log the
 * cache already holds merged into it, so hydrating it never drops events the stream appended
 * after the server read, nor the earlier pages the reader loaded: the cached window and the
 * server's are united by seq ({@link mergeWindows}).
 */
export function mergeHydratedEvents(qc: QueryClient, state: DehydratedState): DehydratedState {
  return {
    ...state,
    queries: state.queries.map((q) => {
      if (!isEventsKey(q.queryKey)) return q;
      const cached = qc.getQueryData<EventWindow>(q.queryKey);
      const incoming = q.state.data as EventWindow | undefined;
      if (cached === undefined || incoming === undefined) return q;
      return { ...q, state: { ...q.state, data: mergeWindows(cached, incoming) } };
    }),
  };
}

/** Joins `people` into the cached window's map (nothing while the log is not cached). */
function addPeople(
  qc: QueryClient,
  orgId: string,
  id: string,
  people: Record<string, PersonRef>,
): void {
  if (Object.keys(people).length === 0) return;
  qc.setQueryData<EventWindow>(keys.org(orgId).conversation(id).events(), (win) =>
    win === undefined ? win : { ...win, people: { ...win.people, ...people } },
  );
}

/** The payload keys of an event that can name an account the page has not read yet. */
const STREAMED_PERSON_KEYS = [
  "authorAccountId",
  "triggerAccountId",
  "byAccountId",
  "requestedFor",
] as const;

/**
 * The people reads in flight, per query client: `<orgId>/<conversation id>/<account id>`. A second
 * frame naming an id whose read still runs reads nothing.
 */
const peopleReads = new WeakMap<QueryClient, Set<string>>();

/**
 * Reads the people a streamed event names when the window does not know them yet (an account that
 * joined the conversation after the page loaded): the events read for that one event carries the
 * sidecar. At most one read runs per conversation and unknown id at a time. Only a window a read
 * filled is checked (a seeded one is the viewer's own conversation: its people are known from the
 * session). A failed read leaves the id as departed.
 */
export async function learnPeople(
  qc: QueryClient,
  orgId: string,
  id: string,
  event: ConversationEvent,
): Promise<void> {
  const payload = event.payload as Record<string, unknown> | null;
  const known = qc.getQueryData<EventWindow>(keys.org(orgId).conversation(id).events())?.people;
  if (known === undefined) return;
  let inFlight = peopleReads.get(qc);
  if (inFlight === undefined) {
    inFlight = new Set();
    peopleReads.set(qc, inFlight);
  }
  const reading = inFlight;
  const ids = new Set<string>();
  for (const k of STREAMED_PERSON_KEYS) {
    const v = payload?.[k];
    if (typeof v === "string" && known[v] === undefined && !reading.has(`${orgId}/${id}/${v}`)) {
      ids.add(`${orgId}/${id}/${v}`);
    }
  }
  if (ids.size === 0) return;
  for (const key of ids) reading.add(key);
  try {
    const page = await listEvents(orgId, id, event.seq - 1, 1);
    addPeople(qc, orgId, id, page.people);
  } catch {
    // cosmetic: the id shows as a former member until the next read
  } finally {
    for (const key of ids) reading.delete(key);
  }
}

/**
 * Merges `events` into the cached log of the conversation by `seq`: none twice, in ascending
 * order. Returns how many were new. Nothing happens while the log is not cached (the stream opens
 * only once it is). `people` (the read's sidecar) joins the window's map.
 */
export function appendEvents(
  qc: QueryClient,
  orgId: string,
  id: string,
  events: readonly ConversationEvent[],
  people?: Record<string, PersonRef>,
  onAdded?: (event: ConversationEvent) => void,
): { added: number } {
  let fresh: ConversationEvent[] = [];
  if (people !== undefined) addPeople(qc, orgId, id, people);
  qc.setQueryData<EventWindow>(keys.org(orgId).conversation(id).events(), (win) => {
    if (win === undefined || events.length === 0) return win;
    const cur = win.events;
    const last = cur.at(-1)?.seq ?? 0;
    const incoming = [...events].sort((a, b) => a.seq - b.seq);
    // The stream's usual case: everything is newer than the log's end.
    if ((incoming[0] as ConversationEvent).seq > last) {
      fresh = incoming.filter((e, i) => i === 0 || e.seq !== incoming[i - 1]?.seq);
      return { ...win, events: [...cur, ...fresh] };
    }
    // An event older than the window's start is above it: the window stays contiguous.
    const first = cur[0]?.seq ?? 0;
    const seen = new Set(cur.map((e) => e.seq));
    for (const e of incoming) {
      if (seen.has(e.seq) || e.seq < first) continue;
      seen.add(e.seq);
      fresh.push(e);
    }
    if (fresh.length === 0) return win;
    return { ...win, events: [...cur, ...fresh].sort((a, b) => a.seq - b.seq) };
  });
  if (onAdded) fresh.forEach(onAdded);
  return { added: fresh.length };
}

/**
 * Reads what the cached log lacks after its end and merges it ({@link appendEvents}): a resync
 * that never replaces the cache, so an event the stream appends meanwhile survives (the log is
 * never refetched wholesale, {@link eventsQuery}). Nothing is read while the log is not cached.
 */
export async function catchUpEvents(
  qc: QueryClient,
  orgId: string,
  id: string,
  onAdded?: (event: ConversationEvent) => void,
): Promise<{ added: number }> {
  const cached = qc.getQueryData<EventWindow>(keys.org(orgId).conversation(id).events());
  if (cached === undefined) return { added: 0 };
  const { events, people } = await listAllEvents(orgId, id, cached.events.at(-1)?.seq ?? 0);
  return appendEvents(qc, orgId, id, events, people, onAdded);
}

/**
 * Reads the page before the cached window's first event and prepends it (history paging spec §3):
 * the kernel extends it back to a turn's start, and its `turnsBefore` replaces the window's.
 * Returns how many events were new. Nothing is read while the log is not cached or already starts
 * at the beginning. Like {@link catchUpEvents} it merges into the one cached window (the stream
 * keeps appending to it meanwhile) instead of being a query of its own.
 */
export async function loadEarlierEvents(
  qc: QueryClient,
  orgId: string,
  id: string,
): Promise<{ added: number }> {
  const key = keys.org(orgId).conversation(id).events();
  const cached = qc.getQueryData<EventWindow>(key);
  const first = cached?.events[0]?.seq;
  if (cached === undefined || first === undefined || first === 1) return { added: 0 };
  const page = await listEventsBefore(orgId, id, first);
  addPeople(qc, orgId, id, page.people);
  let added = 0;
  qc.setQueryData<EventWindow>(key, (win) => {
    if (win === undefined) return win;
    const start = win.events[0]?.seq ?? Number.POSITIVE_INFINITY;
    const older = page.events.filter((e) => e.seq < start);
    added = older.length;
    if (added === 0) return win;
    return {
      events: [...older.sort((a, b) => a.seq - b.seq), ...win.events],
      turnsBefore: page.turnsBefore ?? 0,
    };
  });
  return { added };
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
 * What a reopened stream's catch-up makes stale when it delivered events (spec §6, "Returning to
 * a conversation"): the queue, files, device, sub-agents, the agent tree, usage, background
 * tasks, the row, the tool info and the conversation's extension views. Otherwise they follow
 * their freshness class.
 */
/**
 * Whether a logged event is a `Platform` call that went through: the agent acted for the person
 * (renamed a conversation, switched a tool off in the org, changed its own profile …). The web
 * cannot tell which reads the call touched, so {@link invalidateAfterPlatformCall} marks them all.
 */
export const isPlatformCallDone = (e: ConversationEvent): boolean =>
  e.type === "tool_result" && e.payload.toolKey === "Platform" && !e.payload.isError;

/**
 * After a `Platform` call: every cached read except event logs (kept current by the stream) is
 * stale. Shown reads refetch at once, the rest on their next mount, as after the person's own
 * write; `mine` reads (fresh forever) would otherwise keep the old value until a reload.
 */
export function invalidateAfterPlatformCall(qc: QueryClient): Promise<void> {
  return qc.invalidateQueries({ predicate: (q) => !q.queryKey.includes("events") });
}

export const CONVERSATION_SIDE_KEYS = (orgId: string, id: string): (readonly unknown[])[] => {
  const c = keys.org(orgId).conversation(id);
  return [
    c.queue(),
    c.files(),
    c.device(),
    c.subagents(),
    c.agentTree(),
    c.usage(),
    c.background(),
    c.row(),
    c.toolInfoAll(),
    // the owner's permissions (a profile change while away); a viewer's has no observer
    c.permissions(),
    keys.org(orgId).uiViews(id),
  ];
};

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
