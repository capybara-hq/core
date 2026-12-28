import { type ConversationEvent, streamUrl } from "./conversations";
import { LiveDrafts } from "./live-drafts";
import { PersonWaits } from "./person-waits";
import {
  applyBaseVerdict,
  baseOfDelta,
  type DraftTool,
  fetchRunDrafts,
  mergeBase,
  parseDraftTools,
  type RunDraftSnapshot,
} from "./run-drafts";
import { isSupersededFrame } from "./sse";

export type { DraftTool };

import { parseUiRefresh, type UiRefresh } from "./ui";

/**
 * A streaming update of one step's draft (only a draft: the step's `assistant_message` in the log
 * is the final content).
 *
 * - `text` / `thinking`: the SSE `event: delta` frame, `text` appended to that channel; `offset` is
 *   the characters of that channel before it (per channel, from 0 at each step and `step_reset`).
 * - `tool_start` / `tool_input` / `tool_base`: a streamed tool call (`callId`; streaming tool input
 *   spec §4): `tool_start` names it, `tool_input` appends `text` to its input (`offset` is the
 *   characters of that call's input before it, counted per call), `tool_base` sets the file a
 *   streaming `Write` replaces (`text`, `sha256`, and `guess` when the kernel guessed it before
 *   the call's path arrived; merged by `mergeBase`), `tool_base_verdict` confirms or rejects a
 *   guessed base once the path closed (`confirmed`; Write content-first spec §4.4).
 * - `step_reset`: the step starts over (its draft is dropped).
 * - `draft`: a step's draft so far, for each channel given (`text`, `thinking`; one left out is
 *   kept). With `replace` it sets those channels (a channel starting over at offset 0); with
 *   `resync` (an `event: draft` frame) a channel that is a prefix of what is shown keeps the longer
 *   (the stored draft can lag the screen) and any other replaces it (a reset, a new attempt);
 *   with neither, the longer wins (a draft read after a gap never shrinks what is shown). Produced by the stream opener's live drafts
 *   (`lib/live-drafts.ts`, spec 2026-11-07-run-input-and-live-drafts §4).
 */
export interface StreamDelta {
  runId: string;
  step: number;
  delta:
    | "text"
    | "thinking"
    | "tool_start"
    | "tool_input"
    | "tool_base"
    | "tool_base_verdict"
    | "step_reset"
    | "draft";
  /** The tool call a `tool_*` delta belongs to. */
  callId?: string;
  name?: string;
  sha256?: string;
  /** `tool_base` only: the base is a guess of the file at this path (no path parsed yet). */
  guess?: { path: string };
  /** `tool_base_verdict` only: the closed path confirmed the guessed base (else rejected it). */
  confirmed?: boolean;
  text?: string;
  /** `draft` only: the step's thinking so far. */
  thinking?: string;
  /**
   * `draft` only: the step's streamed tool calls so far (a call left out is kept, except by a
   * `resync`: it lists every call of the step this connection knows).
   */
  tools?: DraftTool[];
  offset?: number;
  /** `draft` only: set the channels given instead of keeping the longer. */
  replace?: boolean;
  /** `draft` only: keep what is shown where the channel given is a prefix of it, else set it. */
  resync?: boolean;
}

/** What `event: changed` names (kernel `CONVERSATION_CHANGES`). */
export type ConversationChange =
  | "title"
  | "queue"
  | "selection"
  | "files"
  | "archived"
  | "deleted"
  | "background"
  | "external_state";
const CHANGES = new Set<string>([
  "title",
  "queue",
  "selection",
  "files",
  "archived",
  "deleted",
  "background",
  "external_state",
]);

/**
 * SSE `event: subagent_progress` on a parent's stream: a sub-agent finished a step (ephemeral, not
 * in the log; a reconnecting client reads the numbers from `GET .../subagents`).
 */
export interface SubagentProgress {
  subagentId: string;
  step: number;
  toolCalls: number;
  lastToolKey?: string;
}

/**
 * SSE `event: compaction` (context compaction spec §4.6): a run of this conversation is compacting.
 * Ephemeral and display-only, never in the log; the `compaction_summary` / `compaction_failed`
 * event ends the row. `chunk` / `chunks` are set only in the chunked path (a real `i/N`); a
 * single-call compaction never shows a percentage.
 */
export interface CompactionProgress {
  runId: string;
  conversationId: string;
  agentId?: string;
  phase: "preparing" | "summarizing" | "writing";
  step: number;
  chunk?: number;
  chunks?: number;
  chars?: number;
  startedAt: number;
}

/**
 * The compaction progress after a frame: within one run an older frame never replaces a newer one
 * (the ordering guard); a frame of another run replaces what is shown — frames of different runs
 * are separate compactions, and a new run owns the row.
 */
export function acceptCompaction(
  current: CompactionProgress | null,
  next: CompactionProgress,
): CompactionProgress | null {
  if (current !== null && current.runId === next.runId && next.startedAt < current.startedAt) {
    return current;
  }
  return next;
}

/**
 * SSE `event: suggestion` (prompt suggestions spec §4): the person's likely next message after the
 * run `runId`, whose `run_finished` is `afterSeq`. A display-only hint, never in the log; the
 * reader's rule ({@link visibleSuggestion}) decides whether it still shows.
 */
export interface PromptSuggestion {
  runId: string;
  afterSeq: number;
  text: string;
}

/**
 * The suggestion kept after a frame: one for an older run (a lower `afterSeq`) never replaces a
 * newer one.
 */
export function acceptSuggestion(
  current: PromptSuggestion | null,
  next: PromptSuggestion,
): PromptSuggestion | null {
  if (current !== null && next.afterSeq < current.afterSeq) return current;
  if (
    current !== null &&
    current.runId === next.runId &&
    current.afterSeq === next.afterSeq &&
    current.text === next.text
  )
    return current;
  return next;
}

/**
 * The reader's rule (prompt suggestions spec §4): the suggestion shows only while its run is the
 * latest finished run in the client's log, the log holds no `user_message` and no `run_started`
 * after its `afterSeq`, and no run is going (`active`). Anything else hides it; nothing is deleted.
 */
export function visibleSuggestion(
  suggestion: PromptSuggestion | null,
  events: readonly ConversationEvent[],
  active: boolean,
): PromptSuggestion | null {
  if (suggestion === null || active) return null;
  let finished: ConversationEvent | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as ConversationEvent;
    if (e.seq > suggestion.afterSeq && (e.type === "user_message" || e.type === "run_started"))
      return null;
    if (e.type === "run_finished") {
      finished = e;
      break;
    }
  }
  return finished?.runId === suggestion.runId ? suggestion : null;
}

export interface StreamHandlers {
  onEvent(e: ConversationEvent): void;
  /**
   * The drafts' updates, in stream order and without gaps or repeats: a delta the draft already
   * holds is dropped, one that overlaps it is trimmed to what is new, and the deltas past a gap
   * are held until a draft read covers them (then one `draft` replaces the step's draft).
   */
  onDelta(d: StreamDelta): void;
  /**
   * `event: external_draft`: a local agent's message so far (`text` is the whole partial text of
   * `messageId`, not a delta; ephemeral, replaced by the stored `external_message`).
   */
  onExternalDraft?(d: { messageId: string; text: string }): void;
  /** `event: subagent_progress`: one of this conversation's sub-agents made progress. */
  onSubagentProgress?(p: SubagentProgress): void;
  /** `event: compaction`: a run of this conversation is compacting (ephemeral). */
  onCompaction?(p: CompactionProgress): void;
  /** `event: suggestion`: a prompt suggestion after a finished run (ephemeral). */
  onSuggestion?(s: PromptSuggestion): void;
  /** `event: ui`：插件的某个对话视图变了（去重新取）。 */
  onUi?(r: UiRefresh): void;
  /** `event: changed`: a part of the conversation outside the log changed (title, queue, …). */
  onChanged?(what: ConversationChange): void;
  /** 连接（含浏览器自动重连）已建立。 */
  onOpen?(): void;
  /**
   * 流已终止、不会再自动重连：`code` 为服务端 `event: error` 帧的错误码（如会话被吊销）；
   * 没有 `code` 表示连接被浏览器放弃（例如重连时得到非 200 响应）。
   */
  onError?(e: { code?: string }): void;
}

const CLOSED = 2;

/** Closes a stream and reports whether it ended or was superseded. */
export type StreamCloser = (() => void) & { isClosed(): boolean; isSuperseded(): boolean };

/**
 * Opens a conversation's event stream (`GET .../conversations/:id/stream?after=<seq>`, through
 * the same-origin proxy). After a drop the browser reconnects by itself with `Last-Event-ID` (the
 * kernel prefers it over `after`); an `event: error` frame from the server closes it for good, with
 * no reconnect. A superseded stream closes and leaves the next open to the foreground listener.
 * The closer's `isClosed()` is true once the stream is closed by the caller, by an error frame or
 * by the browser (`readyState` CLOSED). A connection dropped silently (a suspended background page)
 * may still read as open until the browser detects the loss.
 * Live drafts (`event: draft`, delta offsets) go through {@link LiveDrafts}: a reconnect resumes a
 * streaming reply without a gap or a repeat.
 */
export function openConversationStream(
  orgId: string,
  conversationId: string,
  afterSeq: number,
  handlers: StreamHandlers,
  /**
   * `eventsOnly`: a notification-only subscriber (an owner child following its root's profile):
   * live drafts (`draft` / `delta` frames) are ignored, so no draft is ever read for them.
   */
  opts: { eventsOnly?: boolean } = {},
): StreamCloser {
  const es = new EventSource(streamUrl(orgId, conversationId, afterSeq));
  let closed = false;
  let superseded = false;
  const live = new LiveDrafts(
    (d) => {
      if (!closed) handlers.onDelta(d);
    },
    (runId) => fetchRunDrafts(orgId, conversationId, runId),
  );
  const close = () => {
    closed = true;
    live.close();
    es.close();
  };
  const parse = (e: Event): unknown => {
    if (!(e instanceof MessageEvent) || typeof e.data !== "string") return undefined;
    try {
      return JSON.parse(e.data);
    } catch {
      return undefined;
    }
  };
  es.addEventListener("open", () => {
    if (closed) return;
    live.reset();
    handlers.onOpen?.();
  });
  es.addEventListener("event", (e) => {
    const data = parse(e);
    if (closed || data === undefined) return;
    live.event(data as ConversationEvent);
    handlers.onEvent(data as ConversationEvent);
  });
  es.addEventListener("draft", (e) => {
    if (opts.eventsOnly) return;
    const d = parse(e) as Partial<RunDraftSnapshot & { runId: string }> | undefined;
    if (closed || typeof d?.runId !== "string" || typeof d.step !== "number") return;
    live.draft({
      runId: d.runId,
      step: d.step,
      text: typeof d.text === "string" ? d.text : "",
      thinking: typeof d.thinking === "string" ? d.thinking : "",
      tools: parseDraftTools(d.tools),
    });
  });
  es.addEventListener("delta", (e) => {
    if (opts.eventsOnly) return;
    const data = parse(e);
    if (!closed && data !== undefined) live.delta(data as StreamDelta);
  });
  es.addEventListener("changed", (e) => {
    const what = (parse(e) as { what?: unknown } | undefined)?.what;
    if (!closed && typeof what === "string" && CHANGES.has(what))
      handlers.onChanged?.(what as ConversationChange);
  });
  es.addEventListener("external_draft", (e) => {
    if (opts.eventsOnly) return;
    const data = parse(e) as { messageId?: unknown; text?: unknown } | undefined;
    if (closed || typeof data?.messageId !== "string" || typeof data.text !== "string") return;
    handlers.onExternalDraft?.({ messageId: data.messageId, text: data.text });
  });
  es.addEventListener("subagent_progress", (e) => {
    const data = parse(e) as Partial<SubagentProgress> | undefined;
    if (closed || typeof data?.subagentId !== "string" || typeof data.toolCalls !== "number")
      return;
    handlers.onSubagentProgress?.(data as SubagentProgress);
  });
  es.addEventListener("compaction", (e) => {
    const data = parse(e) as Partial<CompactionProgress> | undefined;
    // a child's compaction is published only on the child's own stream: a frame naming another
    // conversation never draws a row here (the root does not render another agent's compaction)
    if (
      closed ||
      typeof data?.runId !== "string" ||
      data.conversationId !== conversationId ||
      typeof data.step !== "number" ||
      typeof data.startedAt !== "number"
    )
      return;
    handlers.onCompaction?.(data as CompactionProgress);
  });
  es.addEventListener("suggestion", (e) => {
    const data = parse(e) as Partial<PromptSuggestion> | undefined;
    if (
      closed ||
      typeof data?.runId !== "string" ||
      typeof data.afterSeq !== "number" ||
      typeof data.text !== "string" ||
      data.text === ""
    )
      return;
    handlers.onSuggestion?.({ runId: data.runId, afterSeq: data.afterSeq, text: data.text });
  });
  es.addEventListener("ui", (e) => {
    const r = parseUiRefresh(parse(e));
    if (!closed && r !== undefined) handlers.onUi?.(r);
  });
  es.addEventListener("closed", (e) => {
    if (closed || !isSupersededFrame(e)) return;
    superseded = true;
    close();
  });
  // 「error」既是服务端错误帧的事件名（MessageEvent，带 data），也是 EventSource 自身的连接错误（普通 Event）。
  es.addEventListener("error", (e) => {
    if (closed) return;
    const data = parse(e) as { code?: unknown } | undefined;
    if (data !== undefined) {
      close();
      handlers.onError?.(typeof data.code === "string" ? { code: data.code } : {});
      return;
    }
    // 仍在 CONNECTING：浏览器会自动重连，不打扰调用方
    if (es.readyState === CLOSED) {
      close();
      handlers.onError?.({});
    }
  });
  return Object.assign(close, {
    isClosed: () => closed || es.readyState === CLOSED,
    isSuperseded: () => superseded,
  });
}

// ---------------------------------------------------------------------------
// 会话状态归约
// ---------------------------------------------------------------------------

export interface Draft {
  runId: string;
  step: number;
  text: string;
  thinking: string;
  /** The step's streamed tool calls, in the order they first showed. */
  tools: DraftTool[];
}

export interface ChatState {
  /** 已收到的事件，按 seq 升序、不重复。 */
  events: ConversationEvent[];
  /** 已收到的最大 seq（重新订阅时作为 `after`）。 */
  lastSeq: number;
  /** 流式草稿，按首个增量到达的顺序。 */
  drafts: Draft[];
  /** 已有 assistant_message 的 `${runId}:${step}`：之后到达的增量一律忽略。 */
  finalized: Readonly<Record<string, true>>;
  /** 已到终态（finished / failed / aborted）的运行：之后到达的增量一律忽略。 */
  closedRuns: Readonly<Record<string, true>>;
  /** `run_started` 之后、终态事件之前，且不在等人处理。 */
  running: boolean;
  /** 运行在等人处理审批或输入请求（不是终态，也不算运行中）。 */
  waiting: boolean;
  /** The latest progress of each sub-agent (ephemeral stream messages), by sub-agent id. */
  progress: Readonly<Record<string, SubagentProgress>>;
  /**
   * A local agent's messages as they stream (`event: external_draft`), by `messageId`: the whole
   * text so far. A message whose `external_message` is in the log is not here.
   */
  externalDrafts: Readonly<Record<string, string>>;
  /** The `messageId`s whose `external_message` is in the log: a late draft frame is ignored. */
  externalDone: Readonly<Record<string, true>>;
}

export type ChatInput =
  | { kind: "events"; events: ConversationEvent[] }
  /** A local agent's message so far (`event: external_draft`). */
  | { kind: "external_draft"; messageId: string; text: string }
  | { kind: "delta"; delta: StreamDelta }
  /** The deltas of one animation frame, applied in order (one render per frame, I3). */
  | { kind: "deltas"; deltas: readonly StreamDelta[] }
  | {
      kind: "progress";
      progress: SubagentProgress;
      /**
       * A seed from `GET /subagents` (after loading or reconnecting): it has no step, so it only
       * raises the calls of what is already known instead of competing with stream steps.
       */
      seed?: boolean;
    };

export const initialChatState: ChatState = {
  events: [],
  lastSeq: 0,
  drafts: [],
  finalized: {},
  closedRuns: {},
  running: false,
  waiting: false,
  progress: {},
  externalDrafts: {},
  externalDone: {},
};

const TERMINAL = new Set<ConversationEvent["type"]>(["run_finished", "run_failed", "run_aborted"]);

const stepKey = (runId: string, step: number) => `${runId}:${step}`;

/** 二分查找 seq 的插入位置；`found` 表示已存在。 */
function locate(events: ConversationEvent[], seq: number): { at: number; found: boolean } {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const s = (events[mid] as ConversationEvent).seq;
    if (s === seq) return { at: mid, found: true };
    if (s < seq) lo = mid + 1;
    else hi = mid;
  }
  return { at: lo, found: false };
}

/** The run in progress and whether it waits for a person (`waiting` is not terminal: it goes on). */
function runPhase(events: ConversationEvent[]): { running: boolean; waiting: boolean } {
  let active: string | null = null;
  const waits = new PersonWaits();
  for (const e of events) {
    if (e.type === "run_started") {
      active = e.runId;
      waits.clear();
    } else if (e.runId === null || e.runId !== active) {
    } else if (TERMINAL.has(e.type)) {
      active = null;
      waits.clear();
    } else {
      waits.apply(e);
    }
  }
  return {
    running: active !== null && !waits.waiting,
    waiting: active !== null && waits.waiting,
  };
}

function mergeEvents(state: ChatState, incoming: ConversationEvent[]): ChatState {
  let events: ConversationEvent[] | undefined;
  const finalized: Record<string, true> = { ...state.finalized };
  const closedRuns: Record<string, true> = { ...state.closedRuns };
  const externalDone: Record<string, true> = { ...state.externalDone };
  for (const e of incoming) {
    const list = events ?? state.events;
    const { at, found } = locate(list, e.seq);
    if (found) continue;
    events ??= [...state.events];
    events.splice(at, 0, e);
    if (e.type === "assistant_message" && e.runId !== null) {
      finalized[stepKey(e.runId, e.payload.step)] = true;
    } else if (TERMINAL.has(e.type) && e.runId !== null) {
      closedRuns[e.runId] = true;
    } else if (e.type === "external_message") {
      externalDone[e.payload.messageId] = true;
    }
  }
  if (events === undefined) return state;
  const stillStreaming = Object.entries(state.externalDrafts).filter(([id]) => !externalDone[id]);
  const externalDrafts =
    stillStreaming.length === Object.keys(state.externalDrafts).length
      ? state.externalDrafts
      : Object.fromEntries(stillStreaming);
  const drafts = state.drafts.filter(
    (d) => !finalized[stepKey(d.runId, d.step)] && !closedRuns[d.runId],
  );
  return {
    events,
    lastSeq: Math.max(state.lastSeq, events.at(-1)?.seq ?? 0),
    drafts: drafts.length === state.drafts.length ? state.drafts : drafts,
    finalized,
    closedRuns,
    progress: state.progress,
    externalDrafts,
    externalDone,
    ...runPhase(events),
  };
}

/** A channel's text after a delta at `offset`: what it already holds is not added twice. */
function appendAt(have: string, text: string, offset: number | undefined): string {
  if (offset === undefined || offset >= have.length) return have + text;
  return offset + text.length <= have.length ? have : have + text.slice(have.length - offset);
}

function pickMergedChannel(
  have: string,
  got: string | undefined,
  d: Pick<StreamDelta, "resync" | "replace">,
): string {
  if (got === undefined) return have;
  if (d.resync) return have.startsWith(got) ? have : got;
  return !d.replace && got.length < have.length ? have : got;
}

function mergeOneTool(prev: DraftTool, t: DraftTool, d: StreamDelta): DraftTool | null {
  const input = pickMergedChannel(prev.input, t.input, d);
  const merged: DraftTool = { ...prev, input, name: prev.name === "" ? t.name : prev.name };
  const base = mergeBase(prev.base, t.base);
  if (base !== undefined) merged.base = base;
  if (t.inputTruncated === true) merged.inputTruncated = true;
  if (
    merged.input === prev.input &&
    merged.name === prev.name &&
    merged.base === prev.base &&
    merged.inputTruncated === prev.inputTruncated
  ) {
    return null;
  }
  return merged;
}

/**
 * The tools after a `draft` update: per call the merge rules of the text channels apply. A resync
 * (an `event: draft` frame at a (re)open) drops the step's calls it does not list: they are what
 * an earlier connection showed (an attempt a `step_reset` during the disconnect replaced). The
 * calls this connection saw after the open are in the frame's list already (the live drafts add
 * them), and a call the stored draft lagged behind on comes back with its next delta (a gap, then
 * a draft read).
 */
function mergeTools(
  have: DraftTool[],
  got: readonly DraftTool[] | undefined,
  d: StreamDelta,
): DraftTool[] {
  if (got === undefined) return have;
  let out = have;
  if (d.resync) {
    const listed = new Set(got.map((t) => t.id));
    const kept = have.filter((t) => listed.has(t.id));
    if (kept.length !== have.length) out = kept;
  }
  if (got.length === 0) return out;
  for (const t of got) {
    const at = out.findIndex((x) => x.id === t.id);
    if (at < 0) {
      out = [...out, t];
      continue;
    }
    const merged = mergeOneTool(out[at] as DraftTool, t, d);
    if (merged !== null) out = out.map((x, j) => (j === at ? merged : x));
  }
  return out;
}

const TOOL_DELTAS = new Set<StreamDelta["delta"]>([
  "tool_start",
  "tool_input",
  "tool_base",
  "tool_base_verdict",
]);

function nextToolForDelta(
  prev: DraftTool | undefined,
  callId: string,
  d: StreamDelta,
): DraftTool | null {
  const empty = (): DraftTool => ({ id: callId, name: d.name ?? "", input: "" });
  if (d.delta === "tool_start") {
    if (prev === undefined) return empty();
    return prev.name === "" && d.name !== undefined ? { ...prev, name: d.name } : null;
  }
  if (d.delta === "tool_base") {
    const base = mergeBase(prev?.base, baseOfDelta(d));
    if (base === undefined || base === prev?.base) return null;
    return { ...(prev ?? empty()), base };
  }
  if (d.delta === "tool_base_verdict") {
    // a verdict without a base is dropped (a draft carries both to a viewer that missed the base)
    if (prev?.base === undefined || typeof d.confirmed !== "boolean") return null;
    const base = applyBaseVerdict(prev.base, d.confirmed);
    return base === prev.base || base === undefined ? null : { ...prev, base };
  }
  const text = d.text ?? "";
  if (text === "") return null;
  const input = appendAt(prev?.input ?? "", text, d.offset);
  if (prev !== undefined && input === prev.input) return null;
  return { ...(prev ?? empty()), input };
}

/**
 * The tools after one `tool_start` / `tool_input` / `tool_base` / `tool_base_verdict` delta (same
 * array: no change).
 */
function applyToolDelta(have: DraftTool[], d: StreamDelta): DraftTool[] {
  if (d.callId === undefined) return have;
  const at = have.findIndex((x) => x.id === d.callId);
  const prev = at >= 0 ? (have[at] as DraftTool) : undefined;
  const next = nextToolForDelta(prev, d.callId, d);
  if (next === null) return have;
  return at >= 0 ? have.map((x, j) => (j === at ? next : x)) : [...have, next];
}

function nextDraftForToolDelta(prev: Draft | undefined, d: StreamDelta): Draft | null {
  const tools = applyToolDelta(prev?.tools ?? [], d);
  if (prev !== undefined && tools === prev.tools) return null;
  if (prev === undefined && tools.length === 0) return null;
  return {
    runId: d.runId,
    step: d.step,
    text: prev?.text ?? "",
    thinking: prev?.thinking ?? "",
    tools,
  };
}

function nextDraftForSnapshot(
  prev: Draft | undefined,
  d: StreamDelta,
): Draft | "remove" | "unchanged" {
  // a channel left out is kept; a merge never shrinks what is shown; a resync keeps what is
  // shown when the stored draft is only behind it (a prefix), and replaces anything else
  const next: Draft = {
    runId: d.runId,
    step: d.step,
    text: pickMergedChannel(prev?.text ?? "", d.text, d),
    thinking: pickMergedChannel(prev?.thinking ?? "", d.thinking, d),
    tools: mergeTools(prev?.tools ?? [], d.tools, d),
  };
  if (next.text === "" && next.thinking === "" && next.tools.length === 0) return "remove";
  if (
    prev !== undefined &&
    next.text === prev.text &&
    next.thinking === prev.thinking &&
    next.tools === prev.tools
  ) {
    return "unchanged";
  }
  return next;
}

function nextDraftForTextDelta(prev: Draft | undefined, d: StreamDelta): Draft | null {
  const text = d.text ?? "";
  if (text === "") return null;
  const base: Draft = prev ?? { runId: d.runId, step: d.step, text: "", thinking: "", tools: [] };
  const next: Draft = {
    runId: d.runId,
    step: d.step,
    tools: base.tools,
    text: d.delta === "text" ? appendAt(base.text, text, d.offset) : base.text,
    thinking: d.delta === "thinking" ? appendAt(base.thinking, text, d.offset) : base.thinking,
  };
  if (prev !== undefined && next.text === base.text && next.thinking === base.thinking) return null;
  return next;
}

function applyDelta(state: ChatState, d: StreamDelta): ChatState {
  const key = stepKey(d.runId, d.step);
  if (state.finalized[key] || state.closedRuns[d.runId]) return state;
  const i = state.drafts.findIndex((x) => x.runId === d.runId && x.step === d.step);
  const prev = i >= 0 ? (state.drafts[i] as Draft) : undefined;
  const without = () =>
    i < 0 ? state : { ...state, drafts: state.drafts.filter((_, j) => j !== i) };
  if (d.delta === "step_reset") return without();

  let next: Draft | null;
  if (TOOL_DELTAS.has(d.delta)) {
    next = nextDraftForToolDelta(prev, d);
  } else if (d.delta === "draft") {
    const res = nextDraftForSnapshot(prev, d);
    if (res === "remove") return without();
    next = res === "unchanged" ? null : res;
  } else {
    next = nextDraftForTextDelta(prev, d);
  }
  if (next === null) return state;
  const drafts =
    i >= 0 ? state.drafts.map((x, j) => (j === i ? next : x)) : [...state.drafts, next];
  return { ...state, drafts };
}

/**
 * 会话状态归约（纯函数）：
 * - 事件按 seq 合入，重复的忽略（乱序到达也按 seq 排列）；
 * - `delta` 累积到 `(runId, step)` 的流式草稿；`step_reset` 清空该步草稿；a `draft` sets its channels
 *   (`replace`), keeps a longer channel it is a prefix of (`resync`) or keeps the longer of each;
 *   a delta with an `offset` adds only what the draft does not hold yet;
 *   该步的 `assistant_message` 到达后草稿被它替换，之后再到的增量忽略（回放期间排队的增量可能晚到）；
 * - 运行到终态后丢弃其草稿、忽略其增量；`run_started` 之后、终态之前 `running` 为 true。
 * 没有变化时返回原 state。
 */
export function reduceChat(state: ChatState, input: ChatInput): ChatState {
  if (input.kind === "progress") {
    const p = input.progress;
    const prev = state.progress[p.subagentId];
    if (input.seed) {
      if (prev !== undefined && prev.toolCalls >= p.toolCalls) return state;
      const next = prev === undefined ? p : { ...prev, toolCalls: p.toolCalls };
      return { ...state, progress: { ...state.progress, [p.subagentId]: next } };
    }
    // stream messages can arrive out of order: keep the furthest step
    if (prev !== undefined && prev.step > p.step) return state;
    return { ...state, progress: { ...state.progress, [p.subagentId]: p } };
  }
  if (input.kind === "external_draft") {
    if (state.externalDone[input.messageId] || state.externalDrafts[input.messageId] === input.text)
      return state;
    return {
      ...state,
      externalDrafts: { ...state.externalDrafts, [input.messageId]: input.text },
    };
  }
  if (input.kind === "deltas") return input.deltas.reduce(applyDelta, state);
  return input.kind === "events"
    ? mergeEvents(state, input.events)
    : applyDelta(state, input.delta);
}
