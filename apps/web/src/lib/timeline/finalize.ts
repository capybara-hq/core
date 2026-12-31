import {
  isImageRatio,
  isInlineImageType,
  type SubagentRowData,
  subagentWaitKind,
} from "@capybara-hq/design";
import { loggedLiveView } from "../streaming-tool-view";
import { toolLabel, toolLabelOfKey, toolLabelText } from "../tool-label";
import { getLastBase } from "./drafts";
import {
  asRecord,
  GENERATE_IMAGE_TOOL,
  generatingImage,
  isActiveView,
  knownTool,
  launchUnconfirmed,
  wantedImages,
} from "./helpers";
import type { CallState, SubagentRowState, TimelineBuilderState } from "./state";
import type { FileRef, ImageSlot, TimelineEntry } from "./types";

function finalizePendingInterjections(state: TimelineBuilderState): void {
  // Not taken in yet while their run goes on: pending, at the bottom (after the drafts).
  for (const h of state.held) {
    h.pending = true;
    state.out.push(h);
  }
}

function finalizeForkWaits(state: TimelineBuilderState): void {
  // A plain message not sent to the model yet, before a fork whose sub-agent is working: the
  // fork's run took it in and answers it with the report (spec §17, batch 4 review m4).
  for (const u of state.plainUsers) {
    if (u.seq <= state.absorbed) continue;
    for (const [seq, f] of state.forks) {
      if (seq <= u.seq) continue;
      if (f.dispatched && !f.reported) u.waitsFor = f.label;
      break;
    }
  }
}

function finalizeSingleCall(state: TimelineBuilderState, c: CallState): void {
  if (c.done) return;
  if (c.runId !== null && state.closedRuns.has(c.runId)) {
    if (c.tool.row.status !== "failed") c.tool.row.status = "cancelled";
    return;
  }
  // A logged Write / Edit keeps its live diff until the result (D8, R13), from its complete
  // input (against the base its streaming row had, when this page saw one); a call with a
  // result or of an ended run computes none.
  const row = c.tool.row;
  const liveView = loggedLiveView(
    asRecord(c.tool.input),
    knownTool(state.info.get(c.tool.toolKey))?.inputView ?? null,
    getLastBase(row.id),
    c.tool.callId,
  );
  if (liveView !== undefined) {
    row.detail = { ...row.detail, ...liveView.detail };
    if (liveView.added !== undefined) row.added = liveView.added;
    if (liveView.removed !== undefined) row.removed = liveView.removed;
  }
}

function finalizeUnsettledCalls(state: TimelineBuilderState): void {
  // Calls of a run that ended without a result were never run.
  for (const c of state.calls.values()) finalizeSingleCall(state, c);
  for (const a of state.agentCalls.values()) {
    if (a.sub.row.status === "queued" && a.runId !== null && state.closedRuns.has(a.runId))
      a.sub.row.status = "aborted";
  }
  // A reconciling launch the log has not settled: the list says whether it was confirmed or ended.
  for (const taskId of [...state.reconciling.keys()]) {
    const t = state.live.backgroundTasks?.get(taskId);
    if (t === undefined || (t.status === "running" && t.starting === true)) continue;
    state.settleLaunch(taskId, !launchUnconfirmed(t));
  }
}

function maybeReopenFromLiveView(
  state: TimelineBuilderState,
  id: string,
  s: SubagentRowState,
): boolean {
  const row = s.sub.row;
  // the list's latest run started after the log's last end (a wake, a restart not logged yet)
  const v = state.live.views?.get(id);
  const started = v?.startedAt === undefined ? Number.NaN : Date.parse(v.startedAt);
  if (
    v === undefined ||
    !isActiveView(v.status) ||
    row.finishedAt === undefined ||
    !(started > row.finishedAt)
  )
    return false;
  state.reopenSubagent(s, s.childRunId, started);
  return true;
}

function applyLiveProgress(state: TimelineBuilderState, id: string, row: SubagentRowData): void {
  const p = state.live.progress?.[id];
  const progressCalls = p?.toolCalls;
  if (progressCalls !== undefined && progressCalls > row.toolCalls) row.toolCalls = progressCalls;
  // the status line names the current tool only for a background child (§9.5)
  if (p?.lastToolKey !== undefined && row.background !== false) {
    const ti = state.info.get(p.lastToolKey);
    row.current = toolLabelText(ti ? toolLabel(ti, state.locale) : toolLabelOfKey(p.lastToolKey));
  }
}

function applyLiveViewAndDeepWait(
  state: TimelineBuilderState,
  id: string,
  row: SubagentRowData,
): void {
  const v = state.live.views?.get(id);
  if (v !== undefined) {
    if (v.status === "waiting") {
      row.status = "waiting";
      row.waiting = subagentWaitKind(v);
    } else if (v.status === "running" || v.status === "queued") {
      row.status = v.status;
      delete row.waiting;
    }
  }
  // an agent below waits for a person (the list knows only the child's own state)
  const d = state.deepWaits.get(id);
  if (d !== undefined && v?.status !== "waiting") {
    const st = state.live.agentStatus?.(d.id);
    if (st === undefined || st === "waiting") {
      row.status = "waiting";
      row.waiting = d.kind;
    } else if (v === undefined) {
      // the tree says it went on: the log's mark is stale
      row.status = "running";
      delete row.waiting;
    }
  }
}

function finalizeSingleSubagentLive(
  state: TimelineBuilderState,
  id: string,
  s: SubagentRowState,
): void {
  if (s.finished && !maybeReopenFromLiveView(state, id, s)) return;
  applyLiveProgress(state, id, s.sub.row);
  applyLiveViewAndDeepWait(state, id, s.sub.row);
}

function finalizeSubagentWaits(state: TimelineBuilderState): void {
  // A sub-agent's wait is over once a later wait of the same root-level child replaced it, or its
  // row (after the live pass above) no longer waits; a connection only once the child ended (its
  // call goes on without waiting, so the row runs while the line still offers to open it). A
  // child the log never dispatched stays open.
  for (const [top, waits] of state.subagentWaits) {
    const s = state.subagentRows.get(top);
    waits.forEach((w, i) => {
      const over =
        s !== undefined && (w.wait === "connect" ? s.finished : s.sub.row.status !== "waiting");
      if (i < waits.length - 1 || over) w.ended = true;
    });
  }
}

function dedupeConnectCards(out: readonly TimelineEntry[]): TimelineEntry[] {
  // One connect card per connector: each tool that hits a missing connection asks again, so only
  // the latest card of a connector stays (it is the live one; the earlier ones are its repeats).
  const lastConnect = new Map<string, string>();
  for (const entry of out) {
    if (entry.kind === "connect") lastConnect.set(entry.item.connectorId, entry.key);
  }
  return out.filter(
    (entry) => entry.kind !== "connect" || lastConnect.get(entry.item.connectorId) === entry.key,
  );
}

function buildGroupImages(
  entry: Extract<TimelineEntry, { kind: "tools" }>,
  delivered: readonly { callKey: string; file: FileRef }[],
): ImageSlot[] {
  const images: ImageSlot[] = [];
  for (const t of entry.rows) {
    const isGen = t.toolKey === GENERATE_IMAGE_TOOL;
    const requested = asRecord(t.input).aspect_ratio;
    const ratio = isGen && isImageRatio(requested) ? requested : null;
    let have = 0;
    for (const d of delivered) {
      if (d.callKey !== t.row.id || !isInlineImageType(d.file.contentType)) continue;
      images.push({ kind: "image", file: d.file, ratio });
      have++;
    }
    if (!generatingImage(t)) continue;
    const want = wantedImages(t.input);
    for (let index = have; index < want; index++) {
      images.push({
        kind: "generating",
        key: `${t.row.id}:${index}`,
        callId: t.callId,
        ratio,
        index,
        count: want,
      });
    }
  }
  return images;
}

function pushGroupExtras(
  state: TimelineBuilderState,
  entry: Extract<TimelineEntry, { kind: "tools" }>,
  withExtras: TimelineEntry[],
): void {
  const delivered = state.groupFiles.get(entry.key) ?? [];
  const images = buildGroupImages(entry, delivered);
  const others = delivered.filter((d) => !isInlineImageType(d.file.contentType)).map((d) => d.file);
  const cards = state.groupCards.get(entry.key) ?? [];
  // The group's rail and waiting entries first; then what the run does not wait for (files,
  // output cards, handoffs, reveals), which ends the process block (spec §4): one boundary.
  for (const card of cards) if (card.placement !== "output") withExtras.push(card);
  for (const fact of state.groupFacts.get(entry.key) ?? []) withExtras.push(fact);
  for (const device of state.groupDeviceCodes.get(entry.key) ?? []) withExtras.push(device);
  if (images.length > 0 || others.length > 0)
    withExtras.push({ kind: "files", key: `${entry.key}:files`, images, others });
  for (const card of cards) if (card.placement === "output") withExtras.push(card);
  for (const action of state.groupActions.get(entry.key) ?? []) withExtras.push(action);
}

function attachGroupExtras(state: TimelineBuilderState, shown: TimelineEntry[]): TimelineEntry[] {
  // After the pass above: a call of an ended run is cancelled, so it draws no placeholder.
  if (
    state.groupFiles.size === 0 &&
    state.groupCards.size === 0 &&
    state.groupFacts.size === 0 &&
    state.groupDeviceCodes.size === 0 &&
    state.groupActions.size === 0 &&
    !shown.some((entry) => entry.kind === "tools" && entry.rows.some(generatingImage))
  )
    return shown;
  const withExtras: TimelineEntry[] = [];
  for (const entry of shown) {
    withExtras.push(entry);
    if (entry.kind === "tools") pushGroupExtras(state, entry, withExtras);
  }
  return withExtras;
}

/** Keep the newest prompt for each login task. A read can succeed while login is pending. */
function settleDeviceCodes(state: TimelineBuilderState, entries: TimelineEntry[]): TimelineEntry[] {
  if (state.groupDeviceCodes.size === 0) return entries;
  const latest = new Map<string, string>();
  const ended = new Set<string>();
  for (const e of entries) {
    if (e.kind === "background" && e.status !== "end_unknown") ended.add(e.taskId);
    if (e.kind === "device-code" && e.taskId !== undefined) latest.set(e.taskId, e.key);
  }
  return entries.filter((e) => {
    if (e.kind !== "device-code" || e.taskId === undefined) return true;
    if (latest.get(e.taskId) !== e.key) return false;
    const task = state.live.backgroundTasks?.get(e.taskId);
    if (
      ended.has(e.taskId) ||
      (task && task.status !== "running" && task.lostReason !== "stop_unconfirmed")
    )
      e.taskEnded = true;
    return true;
  });
}

export function finalizeTimeline(state: TimelineBuilderState): TimelineEntry[] {
  finalizePendingInterjections(state);
  finalizeForkWaits(state);
  finalizeUnsettledCalls(state);
  // What the log does not say yet: live calls, and a child waiting or queued again.
  for (const [id, s] of state.subagentRows) finalizeSingleSubagentLive(state, id, s);
  finalizeSubagentWaits(state);
  const shown = dedupeConnectCards(state.out);
  return settleDeviceCodes(state, attachGroupExtras(state, shown));
}
