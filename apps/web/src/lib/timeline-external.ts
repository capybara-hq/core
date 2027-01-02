import type { ConversationEvent, ExternalDisplayState } from "./conversations";
import type { ProcessEntry, ThreadEntry } from "./process";
import type { ExternalRequestItem, TimelineEntry, TimelineTool } from "./timeline";

/**
 * An external conversation's thread (local agents spec Part 2, "Conversation page"): the
 * `external_*` events of the log as timeline entries, built from the same entries a Capybara
 * agent's thread uses, so `groupProcess` and the thread draw them with the existing components.
 *
 * - `external_user_message` is a `user` entry; `external_message` is `prose` (an answer).
 * - `external_activity` is one `tools` entry (one rail row) per `activityId`; a later event with the
 *   same id updates that row in place (status, detail, duration). The activities between two
 *   messages become one process block.
 * - `external_request` is an `external-request` entry; `external_request_answered` fills its
 *   answer, `external_request_closed` the reason the target closed it without one (the first of
 *   the two stands, as in the kernel). `external_turn` settles the same run and process rows as chat.
 *
 * Nothing here is model-visible and no event has a run: the entries carry no step.
 */

const LINE = /\r?\n/;
const firstLine = (text: string): string => text.split(LINE, 1)[0] ?? "";

// The kernel can close a failed start before or after the device reports the exact failure.
// Match only the first delivery, and retain the fallback when replay lacks the correlated detail.
function redundantStartFailure(events: readonly ConversationEvent[]) {
  const first = events.find((e) => e.type === "external_user_message");
  if (first?.payload.deliverySeq !== 1) return;
  let fallback: ConversationEvent | undefined;
  let specific = false;
  for (const e of events) {
    if (e.seq <= first.seq) continue;
    if (e.type !== "external_turn" || e.payload.state !== "failed") continue;
    const { code, turnId, treeId, diagnostic } = e.payload;
    if (code === "start_failed" && !turnId && !treeId && !diagnostic) {
      if (fallback && fallback.seq !== e.seq) return;
      fallback = e;
    }
    if (
      turnId === first.payload.messageId &&
      treeId &&
      code &&
      code !== "start_failed" &&
      code !== "stopped"
    )
      specific = true;
  }
  return specific ? fallback : undefined;
}

// Before launch there is no turn id on a host approval failure. Only a complete first
// delivery can prove recovery. Stop at the next turn boundary or any competing input.
function recoveredHostApproval(events: readonly ConversationEvent[]) {
  const [first, failure] = events;
  if (
    first?.type !== "external_user_message" ||
    first.seq !== 1 ||
    first.payload.deliverySeq !== 1 ||
    !first.payload.messageId?.trim() ||
    failure?.type !== "external_turn" ||
    failure.seq !== 2 ||
    failure.conversationId !== first.conversationId
  )
    return;
  const { state, code, turnId, treeId, diagnostic } = failure.payload;
  if (
    state !== "failed" ||
    code !== "host_consent_missing" ||
    turnId !== undefined ||
    treeId !== undefined ||
    diagnostic !== undefined ||
    failure.payload.error !== undefined
  )
    return;

  let answered = false;
  for (let i = 2; i < events.length; i++) {
    const e = events[i];
    if (e?.seq !== i + 1 || e.conversationId !== first.conversationId) return;
    if (
      e.type === "external_send_result" ||
      e.type === "external_notice" ||
      e.type === "external_activity"
    )
      continue;
    if (e.type === "external_message") {
      if (!e.payload.messageId?.trim() || e.payload.role !== "assistant") return;
      answered ||= e.payload.text.trim() !== "";
      continue;
    }
    if (e.type !== "external_turn" || !answered) return;
    if (
      e.payload.state === "ended" &&
      e.payload.turnId === first.payload.messageId &&
      e.payload.treeId?.trim() &&
      e.payload.code === undefined &&
      e.payload.error === undefined &&
      e.payload.diagnostic === undefined &&
      events[i + 1]?.seq !== e.seq &&
      events.findLast(
        (event) =>
          event.type === "external_turn" && event.payload.turnId === first.payload.messageId,
      ) === e
    )
      return failure;
    return;
  }
}

type ExternalNoticeEntry = Extract<TimelineEntry, { kind: "external-notice" }>;
type ExternalTurnEvent = Extract<ConversationEvent, { type: "external_turn" }>;
type ExternalActivityEvent = Extract<ConversationEvent, { type: "external_activity" }>;

function applyExternalActivity(
  e: ExternalActivityEvent,
  activities: Map<string, TimelineTool>,
  out: TimelineEntry[],
): void {
  const p = e.payload;
  const at = Date.parse(e.createdAt);
  let tool = activities.get(p.activityId);
  if (tool === undefined) {
    tool = {
      row: { id: p.activityId, kind: "tool", name: p.title, status: "running" },
      callId: p.activityId,
      toolKey: "external_activity",
      input: null,
      outputId: null,
    };
    activities.set(p.activityId, tool);
    out.push({ kind: "tools", key: `ext-act:${p.activityId}`, rows: [tool] });
  }
  const row = tool.row;
  const startedAt = row.startedAt ?? at;
  row.name = p.title;
  row.status = p.status;
  row.startedAt = startedAt;
  if (p.status === "running") delete row.durationMs;
  else row.durationMs = Math.max(0, at - startedAt);
  delete row.detail;
  delete row.error;
  if (p.detail !== undefined && p.detail !== "") {
    row.detail = p.status === "failed" ? { errorText: p.detail } : { output: p.detail };
    if (p.status === "failed") row.error = firstLine(p.detail);
  }
}

function isStop(payload: ExternalTurnEvent["payload"]) {
  return (
    payload.state === "failed" &&
    (payload.code === "stopped" ||
      (payload.code === undefined &&
        payload.error === "The agent process stopped. Please resend the message."))
  );
}

function externalTurnOutcome(payload: ExternalTurnEvent["payload"], localAgent?: string) {
  if (payload.state === "ended") return { status: "ok" as const };
  if (isStop(payload)) {
    // A local turn can stop after side effects. Only a separate delivery
    // result can establish that the message never ran.
    return {
      status: "stopped" as const,
      byAccountId: null,
      ...(!localAgent && payload.code === "stopped" && { unhandled: true as const }),
    };
  }
  return {
    status: "failed" as const,
    code: "conversation.target_failed",
    ...(payload.code && { failureCode: payload.code }),
    ...(localAgent && { localAgent }),
    message: payload.code ? (payload.diagnostic ?? "") : (payload.error ?? ""),
    hook: null,
    retry: null,
    retried: false,
  };
}

type ExternalTimelineState = {
  out: TimelineEntry[];
  notices: Map<string, ExternalNoticeEntry>;
  deliveries: Map<string, NonNullable<ExternalRequestItem["delivery"]>>;
  inputs: Map<string, Extract<TimelineEntry, { kind: "user" }>>;
  waitStatus: "waiting" | "stopping" | "sending";
  waiting: Set<string>;
  activities: Map<string, TimelineTool>;
  requests: Map<string, ExternalRequestItem>;
  redundant: ConversationEvent | undefined;
  localAgent?: string | undefined;
};

function applyExternalNotice(
  e: Extract<ConversationEvent, { type: "external_notice" | "external_send_result" }>,
  state: ExternalTimelineState,
) {
  const { out, notices } = state;
  if (e.type === "external_send_result") {
    const { messageId: noticeId } = e.payload;
    // A durable result wins over a stale detail response. If the input is
    // outside the loaded page, keep the notice until history catches up.
    const input = state.inputs.get(noticeId);
    if (input) input.localSend = { messageId: noticeId, status: e.payload.outcome };
    else
      out.push({
        kind: "external-notice",
        key: `local-send:${noticeId}`,
        code: "local_send",
        outcome: e.payload.outcome,
      });
    return;
  }
  const { noticeId, code, requestId } = e.payload;
  const existing = notices.get(noticeId);
  if (
    requestId &&
    (code === "allow_declined" || code === "allow_expired" || code === "answer_uncertain")
  ) {
    // An expiry can gain confirmation, but replay cannot undo it or turn
    // a failed automatic denial into uncertainty about the user's answer.
    if (existing && !(existing.code === "allow_expired" && code === "allow_declined")) return;
    state.deliveries.set(requestId, code);
  }
  if (existing) existing.code = code;
  else {
    const entry: ExternalNoticeEntry = {
      kind: "external-notice",
      key: `ext-notice:${noticeId}`,
      code,
    };
    notices.set(noticeId, entry);
    out.push(entry);
  }
}

function settleActivities(activities: Map<string, TimelineTool>, status: "unknown" | "cancelled") {
  for (const { row } of activities.values()) {
    if (row.status === "running") row.status = status;
  }
}

function applyExternalEvent(e: ConversationEvent, state: ExternalTimelineState): void {
  const { out, activities, requests, redundant, localAgent } = state;
  switch (e.type) {
    case "external_user_message": {
      const { messageId } = e.payload;
      const input: Extract<TimelineEntry, { kind: "user" }> = {
        kind: "user",
        key: `ext-user:${e.payload.messageId}`,
        seq: e.seq,
        text: e.payload.text,
        files: [],
        attachments: [],
      };
      if (state.waiting.has(messageId)) input.localSend = { messageId, status: state.waitStatus };
      state.inputs.set(messageId, input);
      out.push(input);
      return;
    }
    case "external_message":
      out.push({
        kind: "prose",
        // the key a streaming draft of the same message has: the bubble keeps its place
        key: `ext-msg:${e.payload.messageId}`,
        text: e.payload.text,
        streaming: false,
        narration: false,
        ...(e.payload.text.trim() !== "" ? { responseSeq: e.seq } : {}),
        at: Date.parse(e.createdAt),
      });
      return;
    case "external_send_result":
    case "external_notice":
      applyExternalNotice(e, state);
      return;
    case "external_activity":
      applyExternalActivity(e, activities, out);
      return;
    case "external_request": {
      const item: ExternalRequestItem = {
        seq: e.seq,
        localApproval: e.payload.localApproval ?? localAgent !== undefined,
        ...(e.payload.review && { review: e.payload.review }),
        requestId: e.payload.requestId,
        title: e.payload.title,
        ...(e.payload.detail !== undefined ? { detail: e.payload.detail } : {}),
        options: e.payload.options,
        answered: null,
        closed: null,
      };
      requests.set(item.requestId, item);
      out.push({ kind: "external-request", key: `ext-req:${item.requestId}`, item });
      return;
    }
    case "external_request_answered": {
      const item = requests.get(e.payload.requestId);
      if (item !== undefined && item.answered === null && item.closed === null) {
        item.answered = { optionId: e.payload.optionId, byAccountId: e.payload.byAccountId };
      }
      return;
    }
    case "external_request_closed": {
      const item = requests.get(e.payload.requestId);
      if (item !== undefined && item.answered === null && item.closed === null) {
        item.closed = e.payload.reason;
      }
      return;
    }
    case "external_turn":
      settleActivities(activities, "cancelled");
      if (e.seq === redundant?.seq) return;
      out.push({
        kind: "run",
        key: `ext-turn:${e.seq}`,
        origin: "target",
        runId: null,
        at: e.createdAt,
        model: null,
        tokens: null,
        durationMs: null,
        ...externalTurnOutcome(e.payload, localAgent),
      });
      return;
    default:
      return;
  }
}

// A superseded tree may even reuse the current message. Only the owner
// projection can settle its live activity. Preserve earlier inputs and
// launch diagnostics without activity in the historical replay.
function currentTurnEvents(events: ConversationEvent[], display?: ExternalDisplayState) {
  if (display !== "running" && display !== "waiting" && display !== "unknown") return events;
  const latest = events.findLastIndex((event) => event.type === "external_user_message");
  const input = events[latest];
  if (input?.type !== "external_user_message") return events;
  const work = events.findIndex(
    (event, index) =>
      index > latest && (event.type === "external_activity" || event.type === "external_request"),
  );
  if (work < 0) return events;
  return events.filter(
    (event, index) =>
      !(
        index > work &&
        event.type === "external_turn" &&
        event.payload.treeId &&
        event.payload.turnId === input.payload.messageId
      ),
  );
}

// A non-interrupting follow-up before work starts is queued. Notices
// between the two inputs do not establish an activity boundary.
function queuedBeforeWork(events: ConversationEvent[], index: number) {
  const input = events[index];
  if (input?.type !== "external_user_message" || input.payload.interrupt !== false) return false;
  let previous = index - 1;
  while (
    events[previous]?.type === "external_notice" ||
    events[previous]?.type === "external_send_result"
  )
    previous--;
  return events[previous]?.type === "external_user_message";
}

// Only requests have an explicit owner. A tool appearing after a queued
// input could already belong to that input, even before its first approval.
function queuedRequests(
  events: ConversationEvent[],
  before: number,
  end: number,
  owner: ExternalTurnEvent["payload"],
) {
  const requests: ConversationEvent[] = [];
  for (let i = before + 1; i <= end; i++) {
    const event = events[i];
    if (event?.type === "external_user_message" || event?.type === "external_message") break;
    if (event?.type !== "external_request") continue;
    const { turnId, treeId } = event.payload;
    if (turnId !== owner.turnId || (owner.treeId && treeId !== owner.treeId)) break;
    requests.push(event);
  }
  return requests;
}

function orderTurnEnds(events: ConversationEvent[]) {
  const inputs = new Map<string, number>();
  const ends = new Map<number, ConversationEvent[]>();
  let last: string | undefined;
  let first: number | undefined;
  let lastWork = -1;
  let workStart = 0;

  function placeEnd(event: ExternalTurnEvent, index: number) {
    const turnId = event.payload.turnId?.trim();
    if (!turnId || turnId === last) return;
    const stop = isStop(event.payload);
    // The earlier input may be outside the loaded page.
    const before = inputs.get(turnId) ?? first;
    if (before === undefined) return;
    const queued = queuedBeforeWork(events, before);
    if (!stop && queued) {
      inputs.set(turnId, index + 1);
      return;
    }
    // Preserve launch diagnostics when no later work could be settled.
    if (!stop && lastWork < before) return;
    const batch = ends.get(before) ?? [];
    if (queued && stop && !batch.length && workStart <= before) {
      batch.push(...queuedRequests(events, before, lastWork, event.payload));
    }
    batch.push(event);
    ends.set(before, batch);
  }

  for (const [index, event] of events.entries()) {
    if (event.type === "external_user_message") {
      first ??= index;
      if (last) inputs.set(last, index);
      last = event.payload.messageId;
    }
    if (event.type === "external_activity" || event.type === "external_request") lastWork = index;
    if (event.type === "external_turn") {
      placeEnd(event, index);
      workStart = index + 1;
    }
  }
  if (!ends.size) return events;
  const moved = new Set([...ends.values()].flat());
  return events.flatMap((event, index) => [
    ...(ends.get(index) ?? []),
    ...(moved.has(event) ? [] : [event]),
  ]);
}

/** The timeline of an external conversation's log (no drafts, see {@link withExternalDrafts}). */
export function buildExternalTimeline(
  events: readonly ConversationEvent[],
  localAgent?: string,
  display?: ExternalDisplayState,
  readOnly = false,
  waits?: readonly string[],
  waitStatus: "waiting" | "stopping" | "sending" = "waiting",
): TimelineEntry[] {
  // Replay and live delivery may overlap. Apply snapshots in log order, including turn boundaries.
  const ordered = events.toSorted((a, b) => a.seq - b.seq);
  const redundant = localAgent
    ? (recoveredHostApproval(ordered) ?? redundantStartFailure(ordered))
    : undefined;
  const state = {
    out: [] as TimelineEntry[],
    notices: new Map<string, ExternalNoticeEntry>(),
    deliveries: new Map<string, NonNullable<ExternalRequestItem["delivery"]>>(),
    inputs: new Map<string, Extract<TimelineEntry, { kind: "user" }>>(),
    waitStatus,
    waiting: new Set(localAgent && !readOnly ? waits : undefined),
    activities: new Map<string, TimelineTool>(),
    requests: new Map<string, ExternalRequestItem>(),
    redundant,
    localAgent,
  };
  // An attributed end replayed after a new input cannot settle the new
  // activity. Keep it in history with its original input when both are loaded.
  for (const e of localAgent ? orderTurnEnds(currentTurnEvents(ordered, display)) : ordered)
    applyExternalEvent(e, state);
  if (display && display !== "running" && display !== "waiting")
    settleActivities(state.activities, display === "unknown" ? "unknown" : "cancelled");
  // The matching request may be in a later page of the replay.
  for (const [id, delivery] of state.deliveries) {
    const item = state.requests.get(id);
    if (item) item.delivery = delivery;
  }
  if (readOnly) for (const item of state.requests.values()) item.readOnly = true;
  return state.out;
}

/**
 * The messages being written (`event: external_draft`) after the log's entries, each as streaming
 * prose under the key its stored message will have. A draft whose message is stored is not here
 * (the reducer drops it); the entries are returned as they are when there is none.
 */
export function withExternalDrafts(
  entries: TimelineEntry[],
  drafts: Readonly<Record<string, string>>,
): TimelineEntry[] {
  const live = Object.entries(drafts).filter(([, text]) => text !== "");
  if (live.length === 0) return entries;
  return [
    ...entries,
    ...live.map(
      ([messageId, text]): TimelineEntry => ({
        kind: "prose",
        key: `ext-msg:${messageId}`,
        text,
        streaming: true,
        narration: false,
      }),
    ),
  ];
}

/**
 * Preserves explicit turn outcomes from `groupProcess`. Otherwise the target state applies: a block
 * the target is still working on (the last one, while `running`) counts up from its first
 * activity, one it waits in (`waiting`) stops the clock, every other block is finished with the
 * time its activities took (the first start to the last end), none while an activity has no end.
 */
export function settleExternalBlocks(
  entries: readonly ThreadEntry[],
  state: ExternalDisplayState,
): ThreadEntry[] {
  const lastAt = entries.findLastIndex((e) => e.kind === "process");
  return entries.map((e, i): ThreadEntry => {
    if (e.kind !== "process") return e;
    const rows = e.steps.flatMap((s) => (s.kind === "tools" ? s.rows : []));
    const first = Math.min(...rows.map((r) => r.row.startedAt ?? Number.POSITIVE_INFINITY));
    const ended = rows.every((r) => r.row.durationMs !== undefined);
    const end = Math.max(...rows.map((r) => (r.row.startedAt ?? 0) + (r.row.durationMs ?? 0)));
    const durationMs = ended && Number.isFinite(first) ? Math.max(0, end - first) : null;
    // A turn event fixes the outcome even when the next turn waits before its first activity.
    if (e.completion !== undefined) return { ...e, durationMs, clock: null };
    const live = i === lastAt && (state === "running" || state === "waiting");
    const block: ProcessEntry = { ...e, state: "finished", durationMs, clock: null };
    // Without a turn event, the last activity can finish before the target settles the turn.
    if (!live) block.completion = i === lastAt && state !== "unknown" ? "announce" : "silent";
    if (i === lastAt && (state === "stopped" || state === "unknown" || state === "failed"))
      block.state = state;
    // Idle can arrive before the final snapshot. Replaying it replaces the provisional cancellation.
    if ((state === "idle" || state === "ended") && rows.some((r) => r.row.status === "cancelled"))
      block.state = "stopped";
    // The conversation state can lag the final activity event.
    if (live && (state === "waiting" || rows.some((r) => r.row.status === "running"))) {
      block.state = state === "waiting" ? "waiting" : "running";
      block.durationMs = null;
      block.clock =
        state === "running" && Number.isFinite(first) ? { workedMs: 0, resumedAt: first } : null;
    }
    return block;
  });
}
