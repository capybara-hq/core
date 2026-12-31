import {
  type SubagentFinishStatus,
  type SubagentWaitKind,
  subagentStatusOfFinish,
} from "@capybara-hq/design";
import type { ContentBlock, ConversationEvent } from "../conversations";
import { approverField, asRecord, callKey } from "./helpers";
import type { TimelineBuilderState } from "./state";
import type { DeliveryStatus, StepRef, TimelineEntry, TimelineSubagent } from "./types";

type ToolCallBlock = Extract<ContentBlock, { type: "tool_call" }>;

export function addAgentCall(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "assistant_message" }>,
  b: ToolCallBlock,
  at: StepRef | undefined,
): void {
  const rec = asRecord(b.input);
  const sub: TimelineSubagent = {
    row: {
      id: callKey(e.runId, b.id),
      agentType: typeof rec.subagent_type === "string" ? rec.subagent_type : "general-purpose",
      description: typeof rec.description === "string" ? rec.description : "",
      ...(typeof rec.prompt === "string" ? { prompt: rec.prompt } : {}),
      status: "queued",
      toolCalls: 0,
      // no child yet: the id is the call key until `subagent_dispatched`
      openable: false,
    },
    callId: b.id,
    input: b.input,
  };
  state.openSubagents(at).rows.push(sub);
  state.agentCalls.set(callKey(e.runId, b.id), { sub, runId: e.runId });
}

export function applySubagentDispatched(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "subagent_dispatched" }>,
): void {
  const invokedSeq = e.payload.invokedSeq;
  if (invokedSeq !== undefined) {
    // its run took the invocation in: the bubble (and what came before it) stands above
    state.placeHeld(invokedSeq);
    // a person's fork invocation: no `agent` call, the row stands at the dispatch
    const f = state.forks.get(invokedSeq);
    if (f) f.dispatched = true;
    const at = Date.parse(e.createdAt);
    const sub: TimelineSubagent = {
      row: {
        id: e.payload.subagentId,
        agentType: e.payload.agentType,
        description: e.payload.description,
        status: "running",
        toolCalls: 0,
        // a person's fork invocation waits for its child: foreground
        background: false,
        ...(Number.isNaN(at) ? {} : { startedAt: at }),
      },
      callId: e.payload.callId,
      input: undefined,
    };
    state.openSubagents().rows.push(sub);
    state.subagentRows.set(e.payload.subagentId, {
      sub,
      childRunId: e.payload.childRunId,
      finished: false,
    });
    return;
  }
  const a = state.agentCalls.get(callKey(e.runId, e.payload.callId));
  if (!a) {
    // a restart (`SendMessage` to an ended child): its id is the message call's, the row
    // stays the child's own `Agent` call's
    const s = state.subagentRows.get(e.payload.subagentId);
    if (s) state.reopenSubagent(s, e.payload.childRunId, Date.parse(e.createdAt));
    return;
  }
  const row = a.sub.row;
  row.id = e.payload.subagentId;
  delete row.openable;
  row.agentType = e.payload.agentType;
  if (e.payload.description !== "") row.description = e.payload.description;
  row.status = "running";
  const at = Date.parse(e.createdAt);
  if (!Number.isNaN(at)) row.startedAt = at;
  state.subagentRows.set(e.payload.subagentId, {
    sub: a.sub,
    childRunId: e.payload.childRunId,
    finished: false,
  });
}

function recordReportedEndDelivery(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "subagent_finished" }>,
  key: string,
): void {
  // a run that handed back logs no finished delivery when it completes (acceptance
  // 2026-11-07): its end entry comes from here, once (an older log's delivery follows)
  const name = state.reported.get(e.payload.childRunId);
  if (name === undefined || state.endShown.has(e.payload.childRunId)) return;
  state.endShown.add(e.payload.childRunId);
  // completed right after its own report with nothing drawn between: one line for both
  const last = state.out.at(-1);
  if (
    e.payload.status === "completed" &&
    last?.kind === "delivery" &&
    last.delivery === "report" &&
    last === state.reportEntries.get(e.payload.childRunId)
  ) {
    last.delivery = "report-finished";
    last.status = "completed";
    return;
  }
  state.out.push({
    kind: "delivery",
    key,
    subagentId: e.payload.subagentId,
    name,
    delivery: "finished",
    status: subagentStatusOfFinish(e.payload.status as SubagentFinishStatus) as DeliveryStatus,
    text: "",
  });
}

export function applySubagentFinished(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "subagent_finished" }>,
  key: string,
): void {
  recordReportedEndDelivery(state, e, key);
  const s = state.subagentRows.get(e.payload.subagentId);
  if (!s) return;
  // a late end of an earlier run while a newer one (a restart) is going
  if (!s.finished && s.childRunId !== e.payload.childRunId) return;
  // after an end, another run's end is the child's latest (a wake run writes no dispatch)
  s.childRunId = e.payload.childRunId;
  s.finished = true;
  state.deepWaits.delete(e.payload.subagentId);
  const row = s.sub.row;
  // A background call's result is logged at dispatch; a child that finished before its
  // call's result was a foreground one (a log written before background sub-agents).
  if (s.sub.input !== undefined && !state.agentResults.has(s.sub)) row.background = false;
  row.status = subagentStatusOfFinish(e.payload.status as SubagentFinishStatus);
  delete row.waiting;
  row.toolCalls = e.payload.toolCalls;
  row.durationMs = e.payload.durationMs;
  // the run's tokens, summed as the agent tree sums them
  const u = e.payload.usage;
  if (u) row.tokens = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  const at = Date.parse(e.createdAt);
  if (!Number.isNaN(at)) row.finishedAt = at;
}

export function applySubagentWaiting(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "subagent_waiting" }>,
  key: string,
): void {
  // the root's child on the waiting agent's path (the agent itself for a child of the root)
  const path = e.payload.path ?? [e.payload.subagentId];
  const top = path[0] ?? e.payload.subagentId;
  const deep = top !== e.payload.subagentId;
  const s = state.subagentRows.get(top);
  const row = s?.sub.row;
  // the child's own wait in a run after its last end (a wake): that run is going
  if (s && !deep && s.finished && s.childRunId !== e.payload.childRunId)
    state.reopenSubagent(s, e.payload.childRunId, Number.NaN);
  if (
    e.payload.kind !== "connect" &&
    s &&
    row &&
    !s.finished &&
    (deep || s.childRunId === e.payload.childRunId)
  ) {
    row.status = "waiting";
    const waitKind: SubagentWaitKind =
      e.payload.kind === "input" && e.payload.watch === true ? "watch" : e.payload.kind;
    row.waiting = waitKind;
    if (deep) state.deepWaits.set(top, { id: e.payload.subagentId, kind: waitKind });
    else state.deepWaits.delete(top);
  }
  if (e.payload.kind === "connect" && !state.connectionForViewer(e.runId)) return;
  const branch = row?.description || row?.agentType || e.payload.subagentId;
  const wait: Extract<TimelineEntry, { kind: "subagent-wait" }> = {
    kind: "subagent-wait",
    key,
    subagent: {
      id: e.payload.subagentId,
      // a deeper agent's name comes from the tree; until then its branch names it
      name: state.live.agentName?.(e.payload.subagentId) || branch,
    },
    ...(deep ? { deep: true as const } : {}),
    wait: e.payload.kind,
    toolKey: e.payload.toolKey,
    ...(e.payload.approvalId !== undefined ? { approvalId: e.payload.approvalId } : {}),
    ...(e.payload.questionId !== undefined ? { questionId: e.payload.questionId } : {}),
    ...approverField(e.payload),
    ...(e.payload.expiresAt !== undefined ? { expiresAt: e.payload.expiresAt } : {}),
    ...(e.payload.watch === true ? { watch: true as const } : {}),
  };
  state.out.push(wait);
  // A connection never blocks the child or supersedes an outstanding approval.
  if (wait.wait === "connect") return;
  const list = state.subagentWaits.get(top) ?? [];
  list.push(wait);
  state.subagentWaits.set(top, list);
}

export function applySubagentDelivery(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "subagent_delivery" }>,
  key: string,
): void {
  const p = e.payload;
  if (p.kind === "report") state.reported.set(p.childRunId, p.description);
  if (p.kind === "finished" && p.handedBack === true) {
    // shown from `subagent_finished`, which the same transaction wrote just before
    if (state.endShown.has(p.childRunId)) return;
    state.endShown.add(p.childRunId);
  }
  const entry: Extract<TimelineEntry, { kind: "delivery" }> = {
    kind: "delivery",
    key,
    subagentId: p.subagentId,
    name: p.description,
    delivery: p.kind,
    ...(p.status !== undefined
      ? { status: subagentStatusOfFinish(p.status) as DeliveryStatus }
      : {}),
    text: p.text,
  };
  state.out.push(entry);
  if (p.kind === "report") state.reportEntries.set(p.childRunId, entry);
}
