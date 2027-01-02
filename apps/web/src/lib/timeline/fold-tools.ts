import {
  computerRequiredText,
  type DiffData,
  isInlineImageType,
  type ToolRowData,
} from "@capybara-hq/design";
import type { ContentBlock, ConversationEvent } from "../conversations";
import { toolLabel, toolLabelOfKey } from "../tool-label";
import {
  asRecord,
  BASH_TOOL,
  callKey,
  callPreview,
  commandFields,
  firstLine,
  keyArgOf,
  knownTool,
  launchUnconfirmed,
  plainResult,
  plainTextResult,
  QUESTION_TOOL,
  questionPreview,
  STARTED_TASK,
  TASK_TOOLS,
  valueText,
} from "./helpers";
import { type CallState, pushGroupEntry, type TimelineBuilderState } from "./state";
import type { FileRef, StepRef, TimelineEntry, TimelineTool } from "./types";

type ToolCallBlock = Extract<ContentBlock, { type: "tool_call" }>;
type ToolResultEvent = Extract<ConversationEvent, { type: "tool_result" }>;

function toolDescriptionOf(
  fields: ReturnType<typeof commandFields>,
  kind: ToolRowData["kind"],
  rec: Record<string, unknown>,
): unknown {
  if (fields?.description) return rec[fields.description];
  if (kind === "command") return undefined;
  return rec.description;
}

export function addToolCall(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "assistant_message" }>,
  b: ToolCallBlock,
  at: StepRef | undefined,
): void {
  const ti = knownTool(state.info.get(b.name));
  const input = b.input;
  const rec = asRecord(input);
  const group = state.openGroup(callKey(e.runId, b.id), at);
  const question = b.name === QUESTION_TOOL;
  const keyArg = question ? questionPreview(input, ti) : keyArgOf(b.name, input, ti);
  const kind: ToolRowData["kind"] = question ? "question" : (ti?.kind ?? "tool");
  const fields = commandFields(ti);
  const command = fields && rec[fields.command];
  const description = toolDescriptionOf(fields, kind, rec);
  // Claude Code's look: "Bash", "CRM [search]"; before the info arrives, from the key
  const label = ti ? toolLabel(ti, state.locale) : toolLabelOfKey(b.name);
  // a call counts from when it was logged until its `tool_call_started` says when it
  // started: every live row shows its time, a queued sibling too (spec §1.3)
  const logged = Date.parse(e.createdAt);
  const row: ToolRowData = {
    id: callKey(e.runId, b.id),
    kind,
    name: label.name,
    status: "pending",
    ...(Number.isNaN(logged) ? {} : { startedAt: logged }),
    ...(label.tool !== undefined ? { tool: label.tool } : {}),
    ...(label.tooltip !== undefined ? { tooltip: label.tooltip } : {}),
    ...(keyArg !== undefined && keyArg !== "" ? { keyArg } : {}),
    ...(typeof description === "string" && description !== "" ? { description } : {}),
    // a question row never shows its input: its card draws the question, and once
    // answered the detail is the answers (§6.16.9)
    ...(question
      ? {}
      : {
          detail: {
            input: Object.entries(rec)
              .filter(
                ([k]) =>
                  !(
                    typeof command === "string" &&
                    (k === fields?.command || k === fields?.description)
                  ),
              )
              .map(([k, v]): [string, string] => [k, valueText(v)]),
            ...(typeof command === "string" ? { command } : {}),
          },
        }),
  };
  const tool: TimelineTool = {
    ...callPreview(ti, rec, row),
    row,
    callId: b.id,
    toolKey: b.name,
    input,
    outputId: null,
    ...(at !== undefined ? { step: at } : {}),
  };
  if (b.name === BASH_TOOL && rec.run_in_background === true) tool.background = { taskId: null };
  if (TASK_TOOLS.has(b.name) && typeof rec.task_id === "string") {
    const taskDesc = state.taskDescriptions.get(rec.task_id);
    if (taskDesc) row.keyArg = valueText(taskDesc);
  }
  group.rows.push(tool);
  state.calls.set(callKey(e.runId, b.id), {
    tool,
    runId: e.runId,
    started: null,
    done: false,
    group: group.key,
  });
}

export function applyToolCallStarted(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "tool_call_started" }>,
): void {
  const c = state.calls.get(callKey(e.runId, e.payload.callId));
  if (c && c.tool.row.status === "pending") {
    c.tool.row.status = "running";
    c.started = Date.parse(e.createdAt);
    c.tool.row.startedAt = c.started;
  }
}

function applyToolResultOutcome(
  state: TimelineBuilderState,
  c: CallState,
  e: ToolResultEvent,
): { failed: boolean; unconfirmed: string | undefined } {
  const p = e.payload;
  const row = c.tool.row;
  // the command review's line on the row: a deny is shown with its reason (the error text
  // repeats it in the detail), an allow only in the record for the trajectory
  if (p.review !== undefined) {
    c.tool.review = p.review;
    if (p.review.decision === "deny" && row.extra === undefined) row.extra = p.review.reason;
  }
  const view = p.view;
  // A non-zero exit is information, not a failure (the summary names the code); a timeout or
  // a stopped command fails. A background launch has no exit yet (`exitCode: null` in a
  // result that is no error): it started, and its task's end is a notice of its own. A
  // read-before-write refusal (`guard` view) is the guard working, and a call to a tool the
  // step's request did not carry (`not_loaded` view) is the catalog working: the model still
  // gets an error, the row a neutral outcome.
  const guard = view?.kind === "guard" ? view.reason : undefined;
  const notLoaded = view?.kind === "not_loaded";
  // A background start sent but not confirmed: the kernel reconciles it, so the row is
  // neither done nor failed until the task is confirmed or ends (the model still gets an error).
  const unconfirmed =
    view?.kind === "launch_unconfirmed" && c.tool.background ? view.taskId : undefined;
  const failed =
    (p.isError && guard === undefined && !notLoaded && unconfirmed === undefined) ||
    (view?.kind === "command" &&
      (view.timedOut || (view.exitCode === null && !(c.tool.background && !p.isError)))) ||
    row.blockedBy !== undefined;
  row.status = failed ? "failed" : "done";
  if (guard !== undefined && !failed) row.guard = guard;
  if (notLoaded && !failed) row.notice = "not_loaded";
  if (unconfirmed !== undefined && !failed) {
    row.notice = "reconciling";
    state.reconciling.set(unconfirmed, c);
  }
  // the review admitted the command outside the OS sandbox (a per-call escalation)
  if (p.review?.sandbox === "escalated") row.outsideSandbox = true;
  // Command crossings granted by Full access label the result row. Device service crossings
  // have their own permission_reviewed records.
  if (
    p.review?.decisionSource === "full-access" &&
    p.review.crossing !== undefined &&
    p.review.crossing !== "loopback-port" &&
    p.review.crossing !== "site-access"
  ) {
    row.autoGranted = p.review.crossing;
  }
  delete row.waiting;
  delete row.waitingFor;
  c.done = true;
  const end = Date.parse(e.createdAt);
  if (c.started !== null && !Number.isNaN(end)) row.durationMs = Math.max(0, end - c.started);
  return { failed, unconfirmed };
}

function applyToolViewFields(c: CallState, view: ToolResultEvent["payload"]["view"]): void {
  const row = c.tool.row;
  if (view?.kind === "command") {
    if (view.description) row.description = view.description;
    // the exit code goes into the detail; the row names it only when it is not zero
    if (view.exitCode !== null) row.exitCode = view.exitCode;
  } else if (view?.kind === "edit") {
    row.keyArg = view.path;
    // A Write over a binary or very large file has no diff: no "+0 −0", no empty diff block
    if (!(view.truncated && view.hunks.length === 0)) {
      row.added = view.added;
      row.removed = view.removed;
      const diff: DiffData = { hunks: view.hunks, truncated: view.truncated };
      row.detail = { ...row.detail, diff };
    }
  } else if (view?.kind === "read") {
    row.keyArg = view.path;
    if (view.fromLine !== undefined && view.toLine !== undefined)
      c.tool.lines = { from: view.fromLine, to: view.toLine };
  }
}

/** Offsets index the unnormalized event. Both interior boundaries must abut a
 * literal LF, so neither can split a UTF-16 surrogate pair. */
function commandOutput(
  state: TimelineBuilderState,
  tool: TimelineTool,
  p: ToolResultEvent["payload"],
): NonNullable<ToolRowData["detail"]>["commandOutput"] {
  const { view, content } = p;
  if (
    view?.kind !== "command" ||
    !view.preview ||
    view.timedOut !== false ||
    !Number.isSafeInteger(view.exitCode) ||
    tool.row.status !== "done" ||
    tool.row.kind !== "command" ||
    tool.background ||
    tool.toolKey !== BASH_TOOL ||
    p.toolKey !== BASH_TOOL ||
    !plainTextResult(p)
  )
    return undefined;
  const info = state.info.get(BASH_TOOL);
  if (info?.source.kind !== "builtin" || info.key !== BASH_TOOL || !info.sandbox) return undefined;

  const { start, end } = view.preview;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > content.length ||
    content.slice(end) !== `\n[exit code: ${view.exitCode}]`
  )
    return undefined;
  const body = content.slice(start, end);
  if (!body.trim()) return undefined;
  if (start === 0) return { body };
  if (start <= 2 || !content.endsWith("\n\n", start)) return undefined;
  const notice = content.slice(0, start - 2);
  return notice.trim() ? { notice, body } : undefined;
}

function applyToolResultDetails(
  state: TimelineBuilderState,
  c: CallState,
  p: ToolResultEvent["payload"],
  failed: boolean,
  unconfirmed: string | undefined,
): void {
  const row = c.tool.row;
  // An extension's display summary (`ToolResult.display`) reads as the row's extra; a
  // command's (the exit code and the command line) does not: the row is "Bash <description>",
  // the command and the exit code are in its detail
  const summary = p.display?.summary[state.locale];
  if (
    typeof summary === "string" &&
    summary !== "" &&
    p.view?.kind !== "command" &&
    row.extra === undefined &&
    c.tool.lines === undefined
  ) {
    row.extra = summary;
  }
  if (p.media !== undefined && p.media.length > 0) c.tool.images = p.media;
  if (failed && row.blockedBy === undefined) row.error = firstLine(p.content);
  // a question row's detail is its answers, never the result text (a failure keeps its error)
  if (row.kind !== "question") {
    row.detail = {
      ...row.detail,
      output: p.content,
      ...(failed ? { errorText: p.content } : {}),
    };
    const output = commandOutput(state, c.tool, p);
    if (output) row.detail.commandOutput = output;
    else delete row.detail.commandOutput;
  } else if (failed) {
    row.detail = { ...row.detail, errorText: p.content };
  }
  if (c.tool.preview === "command" && (p.toolKey !== c.tool.toolKey || !plainResult(p)))
    c.tool.preview = "manual";
  c.tool.outputId = p.outputId ?? null;
  if (c.tool.background && !failed) {
    const taskId = unconfirmed ?? STARTED_TASK.exec(p.content)?.[1];
    if (taskId !== undefined) {
      c.tool.background = { taskId };
      state.taskDescriptions.set(taskId, row.description ?? taskId);
    }
  }
}

function applyToolResultExtras(
  state: TimelineBuilderState,
  c: CallState,
  e: ToolResultEvent,
  key: string,
): void {
  const p = e.payload;
  const view = p.view;
  if (p.card) {
    pushGroupEntry(state.groupCards, c.group, {
      kind: "card",
      key: `${key}:card`,
      plugin: p.card.plugin,
      view: p.card.view,
      callId: p.callId,
      ...(p.card.key !== undefined ? { cardKey: p.card.key } : {}),
      placement: p.card.placement ?? "output",
      ...(p.card.badge !== undefined ? { badge: p.card.badge } : {}),
      ...(p.card.text !== undefined ? { text: p.card.text } : {}),
    });
  }
  if (view?.kind === "handoff" && !p.isError) {
    pushGroupEntry(state.groupActions, c.group, {
      kind: "handoff",
      key: `${key}:handoff`,
      callId: p.callId,
      title: view.title[state.locale],
      target: view.target,
    });
  }
  if (view?.kind === "reveal" && !p.isError && e.runId !== null) {
    const starter = state.starters.get(e.runId);
    pushGroupEntry(state.groupActions, c.group, {
      kind: "reveal",
      key: `${key}:reveal`,
      callId: p.callId,
      runId: e.runId,
      reveal: view.reveal,
      ...(starter !== undefined ? { starterAccountId: starter } : {}),
    });
  }
}

export function applyToolResult(
  state: TimelineBuilderState,
  event: ToolResultEvent,
  key: string,
): void {
  // Localize only the structured refusal in the display projection. Keep the
  // log, commands, arbitrary tool output and the model's own words intact.
  const e =
    event.payload.deviceRefusal?.reason === "device_policy_none"
      ? { ...event, payload: { ...event.payload, content: computerRequiredText(state.locale) } }
      : event;
  const a = state.agentCalls.get(callKey(e.runId, e.payload.callId));
  if (a) {
    const row = a.sub.row;
    state.agentResults.add(a.sub);
    // Refused before any dispatch (unknown type, limits): nothing ran; keep the reason.
    if (row.status === "queued") {
      row.status = e.payload.isError ? "failed" : "completed";
      if (e.payload.isError && e.payload.content !== "") row.refusal = e.payload.content;
    }
    return;
  }
  const c = state.calls.get(callKey(e.runId, e.payload.callId));
  if (!c) return;
  if (e.payload.deviceRefusal?.reason === "device_policy_none") c.tool.needsComputer = true;
  const { failed, unconfirmed } = applyToolResultOutcome(state, c, e);
  applyToolViewFields(c, e.payload.view);
  applyToolResultDetails(state, c, e.payload, failed, unconfirmed);
  applyToolResultExtras(state, c, e, key);
}

export function applyPermissionReviewed(
  state: TimelineBuilderState,
  e: Pick<ConversationEvent, "runId" | "payload">,
): void {
  // a loopback port Full access or the review model granted without asking the person: the
  // call's row names the port (the re-run's result carries no review of its own)
  const p = e.payload as {
    scopeKind?: unknown;
    outcome?: unknown;
    decisionSource?: unknown;
    binding?: { callId?: unknown };
    loopback?: { port?: unknown };
  };
  const port = p.loopback?.port;
  if (
    p.scopeKind !== "loopback-port" ||
    p.outcome !== "allow" ||
    typeof port !== "number" ||
    typeof p.binding?.callId !== "string"
  )
    return;
  if (
    p.decisionSource !== "full-access" &&
    p.decisionSource !== "review-model" &&
    p.decisionSource !== "rule"
  )
    return;
  const c = state.calls.get(callKey(e.runId, p.binding.callId));
  if (!c) return;
  c.tool.row.autoGranted = "loopback-port";
  c.tool.row.autoGrantedPort = port;
  if (p.decisionSource === "review-model") c.tool.row.approvedBy = "review-model";
}

export function applyToolAskDecided(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "tool_ask_decided" }>,
): void {
  // the profile approved the call without asking: the row says so, neutrally
  const c = state.calls.get(callKey(e.runId, e.payload.callId));
  if (c && e.payload.outcome === "allow")
    c.tool.row.approvedBy = e.payload.decisionSource === "full-access" ? "auto" : "review-model";
}

export function applyNetworkBlocked(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "network_blocked" }>,
  key: string,
): void {
  // device-layer hosts are the ask's (an approval); unknown ones are explained by the output
  const hosts = e.payload.hosts.flatMap((h) =>
    h.layer === "org" || h.layer === "address" ? [{ host: h.host, layer: h.layer }] : [],
  );
  if (hosts.length === 0) return;
  const fact: Extract<TimelineEntry, { kind: "network-facts" }> = {
    kind: "network-facts",
    key: `${key}:network`,
    callId: e.payload.callId,
    hosts,
  };
  const c = state.calls.get(callKey(e.runId, e.payload.callId));
  if (c) pushGroupEntry(state.groupFacts, c.group, fact);
  else state.out.push(fact);
}

export function applyDeviceCode(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "device_code" }>,
  key: string,
): void {
  if (!state.connectionForViewer(e.runId)) return;
  const entry: Extract<TimelineEntry, { kind: "device-code" }> = {
    kind: "device-code",
    key: `${key}:device-code`,
    callId: e.payload.callId,
    url: e.payload.url,
    code: e.payload.code,
  };
  const c = state.calls.get(callKey(e.runId, e.payload.callId));
  if (c) {
    c.tool.preview = "manual";
    if (c.tool.toolKey === "TaskOutput") {
      const taskId = asRecord(c.tool.input).task_id;
      if (typeof taskId === "string") entry.taskId = taskId;
    }
    pushGroupEntry(state.groupDeviceCodes, c.group, entry);
  } else state.out.push(entry);
}

export function applyHookDenied(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "hook_denied" }>,
): void {
  if (e.payload.mount === "tool.preExecute" && e.payload.callId !== undefined) {
    const c = state.calls.get(callKey(e.runId, e.payload.callId));
    if (c) {
      c.tool.row.blockedBy = e.payload.plugin;
      c.tool.row.status = "failed";
      c.tool.row.detail = { ...c.tool.row.detail, errorText: e.payload.reason };
    }
  } else if (e.payload.mount === "model.request" && e.runId !== null) {
    state.modelDenials.set(e.runId, { plugin: e.payload.plugin, reason: e.payload.reason });
  }
}

export function applyArtifactCreated(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "artifact_created" }>,
  key: string,
): void {
  const c = state.calls.get(callKey(e.runId, e.payload.callId));
  const f: FileRef = {
    id: e.payload.artifactId,
    name: e.payload.name,
    contentType: e.payload.contentType,
    size: e.payload.size,
    callId: e.payload.callId,
    sourcePath: e.payload.sourcePath,
  };
  if (c) {
    pushGroupEntry(state.groupFiles, c.group, {
      callKey: callKey(e.runId, e.payload.callId),
      file: f,
    });
  } else {
    const inline = isInlineImageType(f.contentType);
    state.out.push({
      kind: "files",
      key,
      images: inline ? [{ kind: "image", file: f, ratio: null }] : [],
      others: inline ? [] : [f],
    });
  }
}

export function applyBackgroundTaskFinished(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "background_task_finished" }>,
  key: string,
): void {
  const p = e.payload;
  if (!state.taskDescriptions.has(p.taskId)) state.taskDescriptions.set(p.taskId, p.description);
  state.settleLaunch(p.taskId, !launchUnconfirmed(p));
  const current = state.live.backgroundTasks?.get(p.taskId);
  const endUnknown = (current ?? p).lostReason === "stop_unconfirmed";
  state.out.push({
    kind: "background",
    key,
    taskId: p.taskId,
    description: p.description,
    status: endUnknown ? "end_unknown" : p.status,
    exitCode: p.exitCode,
  });
}
