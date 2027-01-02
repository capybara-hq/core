import { apiFetch } from "./api";
import type { ConversationGroupsPage, ConversationListPage } from "./conversation-locations";
import type { ConversationUsage, QueueItem, QueuePauseReason } from "./conversations/content";
import {
  type ConversationEvent,
  EVENTS_PAGE,
  HISTORY_PAGE,
  type LocalSendResult,
} from "./conversations/events";
import {
  type FirstMessageAnswer,
  type LocalLaunch,
  type MessageInput,
  messageBody,
} from "./conversations/messages";
import { OUTPUT_MAX_PAGES, type OutputPage, type ToolInfo } from "./conversations/tools";
import type {
  AgentTreeNode,
  BackgroundTaskOutput,
  BackgroundTaskView,
  Conversation,
  ConversationSearch,
  SubagentView,
} from "./conversations/views";
import type { PersonRef } from "./people";

/**
 * Kernel conversation API types and HTTP client (browser view: only fields used by the UI;
 * timestamps are JSON strings; web never imports kernel code).
 *
 * Pure types, constants, and helpers live under `./conversations/*` and are re-exported here;
 * kernel HTTP client functions stay directly in this module so `check:web-ui` tracks every
 * conversation reader.
 */

export type {
  ConversationFacet,
  ConversationGroup,
  ConversationGroupsPage,
  ConversationListPage,
  LocationDevice,
  LocationRef,
} from "./conversation-locations";
export {
  type Approver,
  type ContentBlock,
  type ConversationRefMeta,
  type ConversationUsage,
  type FormAnswer,
  type InlineEntry,
  type InputForm,
  MAX_CONVERSATION_REFS,
  type MediaSource,
  type MessageAttachment,
  type MessageToken,
  type ModelRef,
  type ProjectRootPayload,
  type ProjectState,
  type QueueItem,
  type QueuePauseReason,
  refId,
  type Selection,
  type SkillInvocationRecord,
  type StopReason,
  type SubagentEndStatus,
  TOKEN_MARKER,
} from "./conversations/content";
export {
  type ConversationEvent,
  EVENTS_PAGE,
  fromStart,
  HISTORY_PAGE,
  type LocalSendResult,
} from "./conversations/events";
export {
  type AgentFirstMessageRequest,
  browserContext,
  type FirstMessageAnswer,
  type FirstMessageRequest,
  isTargetRequest,
  type LocalLaunch,
  type MessageInput,
  NoCurrentOrgError,
  serializeFirstMessage,
  type TargetFirstMessageRequest,
} from "./conversations/messages";
export {
  type ApprovalPolicy,
  type CommandAsk,
  type HandoffTarget,
  type NetworkBlockedLayer,
  OUTPUT_MAX_PAGES,
  type OutputPage,
  type PermissionScope,
  type ReviewRecord,
  type SandboxEscalation,
  type SiteApprovalSummary,
  type ToolDisplay,
  type ToolIcon,
  type ToolInfo,
  type ToolResultImage,
  type ToolView,
} from "./conversations/tools";
export type {
  AgentTreeNode,
  BackgroundTaskOutput,
  BackgroundTaskStatus,
  BackgroundTaskUnavailable,
  BackgroundTaskView,
  Conversation,
  ConversationAgent,
  ConversationKind,
  ConversationListRow,
  ConversationSearch,
  ExternalConversationState,
  ExternalConversationView,
  ExternalDisplayState,
  SubagentView,
} from "./conversations/views";
export type {
  ExternalNoticeCode,
  ExternalRequestCloseReason,
  ExternalRequestOption,
  ExternalReview,
  ExternalTurnFailureCode,
} from "./external-event-types";

const base = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}/conversations`;
const one = (orgId: string, id: string) => `${base(orgId)}/${encodeURIComponent(id)}`;

export const createConversation = (orgId: string, agentId: string) =>
  apiFetch<{ conversation: Conversation }>(base(orgId), {
    method: "POST",
    body: JSON.stringify({ agentId }),
  });

export const cancelLocalSend = (orgId: string, id: string, messageId: string) =>
  apiFetch<{ result: LocalSendResult | "started" }>(
    `${one(orgId, id)}/local-sends/${encodeURIComponent(messageId)}/cancel`,
    { method: "POST" },
  );

export const setLocalMode = (
  orgId: string,
  id: string,
  launch: LocalLaunch & { expectedRevision: number },
) => apiFetch(`${one(orgId, id)}/local-mode`, { method: "POST", body: JSON.stringify(launch) });

/**
 * Create on first send, atomically with the chosen permission profile: the conversation, its
 * profile and its first message in one call (the profile governs the first operation; nothing is
 * created and then changed). Sends `serializedBody` as it is: build it once with
 * {@link serializeFirstMessage}. A generic 409 `conflict` is a stale displayed scope or the same
 * id with another body; it never says whether an earlier attempt committed.
 */
export const submitFirstMessage = (orgId: string, serializedBody: string) =>
  apiFetch<FirstMessageAnswer>(`${base(orgId)}/first-message`, {
    method: "POST",
    body: serializedBody,
  });

/** Rename (owner only): a manual title is never regenerated. */
export const renameConversation = (orgId: string, id: string, title: string) =>
  apiFetch<{ conversation: Conversation }>(one(orgId, id), {
    method: "PATCH",
    body: JSON.stringify({ title }),
  });

/**
 * Manual compaction (context compaction spec §4.7): starts a compact run that summarizes the
 * conversation's earlier history, `202 { runId }`; the same run id comes back while one is queued
 * or running. The body is `{}` (the endpoint also accepts a bodyless POST; only an optional
 * `clientRequestId` may go in it). A busy conversation is `409 conversation.busy`; an eval or
 * someone else's is not found.
 */
export const compactConversation = (orgId: string, id: string) =>
  apiFetch<{ runId: string }>(`${one(orgId, id)}/compact`, {
    method: "POST",
    body: JSON.stringify({}),
  });

/** Archive or unarchive (owner only); archiving does not stop a running run. */
export const archiveConversation = (orgId: string, id: string, archived: boolean) =>
  apiFetch<{ conversation: Conversation }>(one(orgId, id), {
    method: "PATCH",
    body: JSON.stringify({ archived }),
  });

/** Delete (owner only, soft): stops a running run first. */
export const deleteConversation = (orgId: string, id: string) =>
  apiFetch<void>(one(orgId, id), { method: "DELETE" });

export const postReadPosition = (orgId: string, id: string, seq: number) =>
  apiFetch<void>(`${one(orgId, id)}/read-position`, {
    method: "POST",
    body: JSON.stringify({ seq }),
  });

/** A query string from the defined options, in the given order (`""` when none is set). */
function query(opts: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(opts)) if (v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s === "" ? "" : `?${s}`;
}

const searchQuery = (s: ConversationSearch) => {
  const q = s.q?.trim().slice(0, 100);
  return {
    q: q === "" ? undefined : q,
    state: s.state === undefined || s.state === "all" ? undefined : s.state,
    archived: s.archived === true ? "1" : undefined,
  };
};

/** Working locations by latest activity. Return the opaque page cursor unchanged. */
export const listConversationGroups = (
  orgId: string,
  opts: { perGroup?: number; limit?: number; after?: string } & ConversationSearch = {},
  signal?: AbortSignal,
) =>
  apiFetch<ConversationGroupsPage>(
    `${base(orgId)}/groups${query({
      perGroup: opts.perGroup,
      limit: opts.limit,
      after: opts.after,
      ...searchQuery(opts),
    })}`,
    signal ? { signal } : {},
  );

/** History reads request counts and chips on the first page only. */
export const listConversations = (
  orgId: string,
  opts: {
    agentId?: string;
    /** Only a local agent's conversations: `<extension>/<targetKey>`. */
    target?: string;
    deviceId?: string;
    locationKey?: string;
    after?: string;
    limit?: number;
    withTotal?: boolean;
    withFacets?: boolean;
  } & ConversationSearch = {},
  signal?: AbortSignal,
) =>
  apiFetch<ConversationListPage>(
    `${base(orgId)}${query({
      agentId: opts.agentId,
      target: opts.target,
      deviceId: opts.deviceId,
      locationKey: opts.locationKey,
      after: opts.after,
      limit: opts.limit,
      withTotal: opts.withTotal === true && opts.after === undefined ? "true" : undefined,
      withFacets: opts.withFacets && opts.after === undefined ? "true" : undefined,
      ...searchQuery(opts),
    })}`,
    signal ? { signal } : {},
  );

export const getConversation = (orgId: string, id: string, signal?: AbortSignal) =>
  apiFetch<{ conversation: Conversation }>(one(orgId, id), signal ? { signal } : {});

export const listEvents = (
  orgId: string,
  id: string,
  after: number,
  limit = EVENTS_PAGE,
  signal?: AbortSignal,
) =>
  apiFetch<{ events: ConversationEvent[]; people: Record<string, PersonRef> }>(
    `${one(orgId, id)}/events?after=${after}&limit=${limit}`,
    signal ? { signal } : {},
  );

/**
 * The turn-aligned page of events before `before` (`"end"`: the log's last page), with how many
 * runs started before its first event (history paging spec §2).
 */
export const listEventsBefore = (
  orgId: string,
  id: string,
  before: number | "end",
  limit = HISTORY_PAGE,
) =>
  apiFetch<{
    events: ConversationEvent[];
    /** Every account the events name, by id (read time); an absent id has left. */
    people: Record<string, PersonRef>;
    turnsBefore?: number;
  }>(`${one(orgId, id)}/events?before=${before}&limit=${limit}`);

/** Read all events after `after`, page by page. */
export async function listAllEvents(
  orgId: string,
  id: string,
  after = 0,
): Promise<{ events: ConversationEvent[]; people: Record<string, PersonRef> }> {
  const out: ConversationEvent[] = [];
  const people: Record<string, PersonRef> = {};
  let cursor = after;
  for (;;) {
    const page = await listEvents(orgId, id, cursor);
    out.push(...page.events);
    Object.assign(people, page.people);
    const last = page.events.at(-1);
    if (page.events.length < EVENTS_PAGE || last === undefined) return { events: out, people };
    cursor = last.seq;
  }
}

/**
 * Sends a user message (sent during a run, it is an interjection): 202 `{ event }`. The kernel
 * resolves `tokens` as the sender (each U+FFFC in `text` becomes its placeholder, the referenced
 * blocks follow the text) and appends the uploads in `files` (finalized ids) as file blocks.
 */
export const postMessage = (orgId: string, id: string, m: MessageInput) =>
  apiFetch<{ event: ConversationEvent }>(`${one(orgId, id)}/messages`, {
    method: "POST",
    body: JSON.stringify({
      ...messageBody(m),
      expectedLocalModeRevision: m.expectedLocalModeRevision,
    }),
  });

export const listQueue = (orgId: string, id: string) =>
  apiFetch<{ items: QueueItem[]; paused: boolean; pauseReason?: QueuePauseReason }>(
    `${one(orgId, id)}/queue`,
  );

/** "Continue sending" after a pause. */
export const resumeQueue = (orgId: string, id: string) =>
  apiFetch<Record<string, never>>(`${one(orgId, id)}/queue/resume`, { method: "POST" });

export const getToolInfo = (orgId: string, id: string, keys: readonly string[]) =>
  apiFetch<{ tools: ToolInfo[] }>(
    `${one(orgId, id)}/tools?keys=${keys.map(encodeURIComponent).join(",")}`,
  );

/** The parent conversation's sub-agents, newest first (owner only). */
export const listSubagents = (orgId: string, id: string, limit = 100) =>
  apiFetch<{ subagents: SubagentView[]; next: string | null }>(
    `${one(orgId, id)}/subagents?limit=${limit}`,
  );

/** The conversation's token usage, its sub-agents' included. */
export const getConversationUsage = (orgId: string, id: string) =>
  apiFetch<{ usage: ConversationUsage }>(`${one(orgId, id)}/usage`);

/** The agent tree of a root conversation (its owner only; 404 for a sub-agent conversation). */
export const getAgentTree = (orgId: string, id: string) =>
  apiFetch<{ root: AgentTreeNode }>(`${one(orgId, id)}/agent-tree`);

/** The conversation's background tasks and its sub-agents', newest first. */
export const listBackgroundTasks = (orgId: string, id: string) =>
  apiFetch<{ tasks: BackgroundTaskView[] }>(`${one(orgId, id)}/background-tasks`);

/** A person's stop: the task after it (`running` with `stopping` while the stop goes on). */
export const stopBackgroundTask = (orgId: string, id: string, taskId: string) =>
  apiFetch<{ task: BackgroundTaskView }>(
    `${one(orgId, id)}/background-tasks/${encodeURIComponent(taskId)}/stop`,
    { method: "POST" },
  );

/**
 * The end of a task's output; 409 `background_task.output_unavailable` when nothing is readable,
 * its `details[0]` saying why ({@link BackgroundTaskUnavailable}).
 */
export const readBackgroundTaskOutput = (orgId: string, id: string, taskId: string) =>
  apiFetch<BackgroundTaskOutput>(
    `${one(orgId, id)}/background-tasks/${encodeURIComponent(taskId)}/output`,
  );

/**
 * Stops the current run: 202 `{ runId }` (null for a local agent's conversation, whose target is
 * asked to stop); with no active run the kernel answers 409 `run.not_active`.
 */
export const abortRun = (orgId: string, id: string) =>
  apiFetch<{ runId: string | null }>(`${one(orgId, id)}/abort`, { method: "POST" });

/**
 * The person's answer to a local agent's request (`external_request`): 202 `{ event, held }`, the
 * `external_request_answered` written once; a second answer is 409 `conversation.request_answered`.
 */
export const answerExternalRequest = (
  orgId: string,
  id: string,
  requestId: string,
  optionId: string,
  digest?: string,
) =>
  apiFetch<{ event: ConversationEvent; held: boolean }>(
    `${one(orgId, id)}/external-requests/${encodeURIComponent(requestId)}`,
    { method: "POST", body: JSON.stringify({ optionId, digest }) },
  );

/** Conversation event stream URL (SSE, via same-origin proxy). */
export const streamUrl = (orgId: string, id: string, after: number) =>
  `${one(orgId, id)}/stream?after=${after}`;

/**
 * Read the full archived tool output (`GET .../conversations/:id/outputs/:outputId`, page by page):
 * invisible conversation -> `conversation.not_found`; archive missing from conversation or expired
 * -> `conversation.output_not_found`. `complete` is false when exceeding {@link OUTPUT_MAX_PAGES}
 * pages.
 */
export async function readToolOutput(
  orgId: string,
  conversationId: string,
  outputId: string,
): Promise<{ text: string; complete: boolean }> {
  let text = "";
  let offset = 0;
  for (let page = 0; page < OUTPUT_MAX_PAGES; page++) {
    const q = offset === 0 ? "" : `?offset=${offset}`;
    const { output } = await apiFetch<{ output: OutputPage }>(
      `${one(orgId, conversationId)}/outputs/${encodeURIComponent(outputId)}${q}`,
    );
    text += output.text;
    if (output.next === null) return { text, complete: true };
    offset = output.next;
  }
  return { text, complete: false };
}

/** The size of an archived output (characters), from a one-character first page. */
export const toolOutputSize = (orgId: string, conversationId: string, outputId: string) =>
  apiFetch<{ output: OutputPage }>(
    `${one(orgId, conversationId)}/outputs/${encodeURIComponent(outputId)}?limit=1`,
  ).then((r) => r.output.totalChars);
