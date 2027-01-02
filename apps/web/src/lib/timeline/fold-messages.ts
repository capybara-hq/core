import type { ConversationEvent, MessageToken } from "../conversations";
import { TOKEN_MARKER } from "../conversations";
import { isBudgetError } from "../model-budgets";
import { skillChipLabel } from "../skills";
import { addAgentCall } from "./fold-subagents";
import { addToolCall } from "./fold-tools";
import { AGENT_TOOL, firstLine, joinText, RUN_LIMITS, savedTokensOf, stepKey } from "./helpers";
import { fileTokenIds, inlineRetry, inlineSegments, messageFiles, userText } from "./messages";
import { RunClock } from "./run-stats";
import type { TimelineBuilderState } from "./state";
import type { MessageFile, RetryMessage, RunLimit, StepRef, TimelineEntry } from "./types";

type UserMessageEvent = Extract<ConversationEvent, { type: "user_message" }>;

export function applyRunStarted(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "run_started" }>,
): void {
  if (e.runId === null) return;
  // a new run: what an earlier run (ended without a terminal event) left stands before it
  if (e.runId !== state.current) state.placeAllHeld();
  state.current = e.runId;
  const r = state.runOf(e.runId);
  // A resumed run writes no second run_started; keep the first start.
  const at = Date.parse(e.createdAt);
  if (r.clock === null) r.clock = new RunClock(at);
  else r.clock.restart(at);
  if (r.model === null) r.model = e.payload.model;
  if (e.payload.trigger === "compact") r.compact = true;
  if (e.payload.compactOrigin === "idle") r.idle = true;
  state.models.set(e.runId, e.payload.model);
  if (e.payload.triggerAccountId !== undefined)
    state.starters.set(e.runId, e.payload.triggerAccountId);
  const fb = state.fallbacks.get(e.runId);
  const d = fb === undefined ? undefined : state.out[fb];
  if (d?.kind === "divider" && d.divider === "fallback") d.to = e.payload.model;
}

export function applyModelCall(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "model_call" }>,
): void {
  // the interjections this request took in stand before its output
  state.placeHeld(e.payload.request.absorbedUpToSeq);
  for (
    let message = state.interjections[state.nextUncovered];
    message && message.seq <= e.payload.request.absorbedUpToSeq;
    message = state.interjections[++state.nextUncovered]
  ) {
    message.interjection = "included";
  }
  state.absorbed = Math.max(state.absorbed, e.payload.request.absorbedUpToSeq);
  if (e.runId !== null) {
    const k = stepKey(e.runId, e.payload.step);
    state.models.set(k, { provider: e.payload.provider, model: e.payload.model });
    state.stepStarted.set(k, Date.parse(e.createdAt));
    state.runOf(e.runId).model = { provider: e.payload.provider, model: e.payload.model };
  }
}

export function applyModelSwitched(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "model_switched" }>,
  key: string,
): void {
  if (e.payload.reason === "user") {
    state.switched = e.payload.model;
    // A person's own switch: one notice line where it applies (the next run on),
    // omitted before any conversation content exists (initial model/effort selection).
    if (state.out.length > 0 || state.held.length > 0 || state.runs.size > 0) {
      state.out.push({
        kind: "divider",
        key,
        divider: "switched",
        model: e.payload.model,
        effort: e.payload.effort,
      });
    }
    return;
  }
  state.out.push({ kind: "divider", key, divider: "fallback", from: state.switched, to: null });
  if (e.runId !== null) state.fallbacks.set(e.runId, state.out.length - 1);
  state.switched = null;
}

function buildUserEntry(
  state: TimelineBuilderState,
  e: UserMessageEvent,
  key: string,
  text: string,
  files: MessageFile[],
): Extract<TimelineEntry, { kind: "user" }> {
  const inline = e.payload.inline ?? [];
  const skill = e.payload.skill;
  const entry: Extract<TimelineEntry, { kind: "user" }> = {
    kind: "user",
    key,
    seq: e.seq,
    text,
    files,
    // with tokens the references are in the sentence, not chips
    attachments: inline.length > 0 ? [] : (e.payload.attachments ?? []),
    ...(e.payload.clientMessageId && { clientMessageId: e.payload.clientMessageId }),
    authorAccountId: e.payload.authorAccountId,
  };
  if (inline.length > 0) {
    entry.segments = inlineSegments(text, inline, state.live.connectorIcon);
  } else {
    const projectFiles = e.payload.projectFiles ?? [];
    if (projectFiles.length > 0) entry.projectFiles = projectFiles.map((f) => f.path);
    const refs = e.payload.conversationRefs ?? [];
    if (refs.length > 0) entry.conversationRefs = refs.map((r) => ({ id: r.id, title: r.title }));
  }
  if (skill) {
    entry.skill = { label: skillChipLabel(skill.name), mode: skill.mode };
    // A fork's content[0] is the lead for the model, not the instructions: those are the
    // sub-agent's task, which its row opens.
    if (skill.mode === "inline") {
      entry.instructions = joinText(e.payload.content.slice(0, 1), "text");
    }
  } else {
    state.plainUsers.push(entry);
  }
  return entry;
}

function buildRetryMessage(e: UserMessageEvent, text: string, files: MessageFile[]): RetryMessage {
  const inline = e.payload.inline ?? [];
  const skill = e.payload.skill;
  // Retry sends the message again as tokens: its placeholders back to markers. An older
  // message's references (no `inline`) follow its text as tokens.
  const again = inlineRetry(text, inline);
  const older: MessageToken[] =
    inline.length > 0
      ? []
      : [
          ...(e.payload.attachments ?? []).map(
            (a): MessageToken => ({ type: "resource", connectorId: a.appId, uri: a.uri }),
          ),
          ...(e.payload.projectFiles ?? []).map(
            (f): MessageToken => ({ type: "projectFile", path: f.path }),
          ),
          ...(e.payload.conversationRefs ?? []).map(
            (r): MessageToken => ({ type: "conversation", id: r.id }),
          ),
        ];
  const retryTokens = [...again.tokens, ...older];
  const separator = again.text === "" ? "" : " ";
  const retryText =
    older.length === 0
      ? again.text
      : `${again.text}${separator}${TOKEN_MARKER.repeat(older.length)}`;
  let skillName: string | undefined;
  if (skill) skillName = skill.plugin ? `${skill.plugin}:${skill.name}` : skill.name;
  return {
    seq: e.payload.retryOf ?? e.seq,
    text: retryText,
    files,
    ...(retryTokens.length > 0 ? { tokens: retryTokens } : {}),
    ...(skillName !== undefined ? { skill: skillName } : {}),
  };
}

export function applyUserMessage(
  state: TimelineBuilderState,
  e: UserMessageEvent,
  key: string,
): void {
  const dispatch = e.payload.dispatch;
  if (dispatch?.kind === "message") {
    // The parent agent's `SendMessage`: a bubble labelled with its sender.
    const name = state.live.agentName?.(dispatch.parentConversationId);
    state.out.push({
      kind: "user",
      key,
      seq: e.seq,
      text: userText(e),
      files: messageFiles(e.payload.content),
      attachments: [],
      sender: {
        id: dispatch.parentConversationId,
        ...(name !== undefined && name !== "" ? { name } : {}),
      },
    });
    return;
  }
  if (dispatch !== undefined) {
    // A sub-agent's task (its parent's prompt), not a person's message.
    state.out.push({ kind: "task", key, seq: e.seq, text: userText(e) });
    return;
  }
  const skill = e.payload.skill;
  const notice = e.payload.templateSkillNotice;
  if (skill?.template || notice !== undefined) {
    // A template sub-agent's skill the kernel wrote after the task (or its notice that the
    // skill could not be read): part of the task block, never a person's bubble.
    const name = skill?.name ?? notice?.name ?? "";
    const loaded = { label: `/${name}`, instructions: userText(e) };
    const task = state.out.findLast((x) => x.kind === "task");
    if (task?.kind === "task") task.skills = [...(task.skills ?? []), loaded];
    else state.out.push({ kind: "task", key, seq: e.seq, text: "", skills: [loaded] });
    return;
  }
  const text = skill ? skill.arguments : userText(e);
  const inline = e.payload.inline ?? [];
  // file tokens stand in the sentence; only the uploads are cards
  const tokenFiles = fileTokenIds(inline);
  const files = messageFiles(e.payload.content).filter((f) => !tokenFiles.has(f.attachmentId));
  const retryOf = e.payload.retryOf;
  const failed = retryOf === undefined ? undefined : state.failedBySeq.get(retryOf);
  const d = failed === undefined ? undefined : state.out[failed];
  if (d?.kind === "run" && d.status === "failed" && !d.retried) {
    // Folded into the failed run ("Retried"), not a second bubble.
    d.retried = true;
  } else {
    const entry = buildUserEntry(state, e, key, text, files);
    // sent while a run goes: it stands where a model call takes it in (spec D4)
    if (state.current !== null) {
      entry.interjection = "uncovered";
      state.interjections.push(entry);
      state.held.push(entry);
    } else state.out.push(entry);
  }
  if (skill?.mode === "fork") {
    state.forks.set(e.seq, { label: `/${skill.name}`, dispatched: false, reported: false });
  }
  state.lastUser = buildRetryMessage(e, text, files);
}

export function applySkillForkResult(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "skill_fork_result" }>,
  key: string,
): void {
  const f = state.forks.get(e.payload.invokedSeq);
  if (f) f.reported = true;
  state.out.push({ kind: "skill-report", key, text: e.payload.text });
}

export function applyAssistantMessage(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "assistant_message" }>,
  key: string,
): void {
  const text = joinText(e.payload.content, "text");
  const thinking = joinText(e.payload.content, "thinking");
  const model = state.modelOf(e.runId, e.payload.step);
  const at: StepRef | undefined =
    e.runId === null ? undefined : { runId: e.runId, step: e.payload.step };
  if (thinking !== "") {
    const started =
      e.runId === null ? undefined : state.stepStarted.get(stepKey(e.runId, e.payload.step));
    const ended = Date.parse(e.createdAt);
    state.out.push({
      kind: "thinking",
      key: `${key}:thinking`,
      text: thinking,
      // Approximate: the log has no thinking end time, so the whole step's time.
      seconds:
        started === undefined || Number.isNaN(started) || Number.isNaN(ended)
          ? null
          : Math.max(0, (ended - started) / 1000),
      live: false,
      model,
      ...(at !== undefined ? { step: at } : {}),
    });
  }
  // narration when the step also calls a tool, else the answer (process blocks spec §1.1)
  const narration = e.payload.content.some((b) => b.type === "tool_call");
  if (text !== "") {
    state.out.push({
      kind: "prose",
      key,
      text,
      streaming: false,
      narration,
      ...(!narration && text.trim() !== "" ? { responseSeq: e.seq } : {}),
      at: Date.parse(e.createdAt),
      ...(at !== undefined ? { step: at } : {}),
    });
  }
  for (const b of e.payload.content) {
    if (b.type !== "tool_call") continue;
    if (b.name === AGENT_TOOL) addAgentCall(state, e, b, at);
    else addToolCall(state, e, b, at);
  }
}

export function applyUsage(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "usage" }>,
): void {
  if (e.runId === null) return;
  const r = state.runOf(e.runId);
  const p = e.payload;
  const tk = r.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  tk.input += p.inputTokens;
  tk.output += p.outputTokens;
  tk.cacheRead += p.cacheReadTokens;
  tk.cacheWrite += p.cacheWriteTokens;
  tk.total += p.inputTokens + p.cacheReadTokens + p.cacheWriteTokens + p.outputTokens;
  r.tokens = tk;
}

export function applyCompactionSummary(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "compaction_summary" }>,
  key: string,
): void {
  // the summary event's own estimate (context compaction spec §4.9); with nothing saved
  // there is no number to show, so the divider stays plain
  state.out.push({
    kind: "divider",
    key,
    divider: "compacted",
    summary: e.payload.text,
    savedTokens: savedTokensOf(e.payload.savedTokens),
    ...(state.isIdleCompact(e) ? { idle: true as const } : {}),
  });
}

export function applyCompactionFailed(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "compaction_failed" }>,
  key: string,
): void {
  // A manual compact run's failure is its outcome (the person clicked "Compact
  // conversation"): a divider says so. An automatic compaction's failure is the step's own
  // concern (it trims instead), so it stays silent.
  if (state.isCompact(e) && !state.isIdleCompact(e)) {
    state.out.push({
      kind: "divider",
      key,
      divider: "compact-failed",
      reason: firstLine(e.payload.reason),
    });
  }
}

export function applyCompactionSkipped(state: TimelineBuilderState, key: string): void {
  // only a manual compact run writes it: its outcome when there was nothing to summarize
  state.out.push({ kind: "divider", key, divider: "compact-skipped" });
}

export function applyRunFinished(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "run_finished" }>,
  key: string,
): void {
  // a compact run draws no run row: its outcome is its divider (summary, skip or failure)
  if (state.isCompact(e)) {
    state.runData(e);
    return;
  }
  state.out.push({
    kind: "run",
    key,
    ...state.runData(e),
    status: "ok",
    ...(RUN_LIMITS.has(e.payload.reason) && { limit: e.payload.reason as RunLimit }),
  });
}

export function applyRunAborted(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "run_aborted" }>,
  key: string,
): void {
  if (state.isCompact(e)) {
    state.runData(e);
    // an idle run's stop (superseded or a person's) is silent (decision D3)
    if (!state.isIdleCompact(e))
      state.out.push({ kind: "divider", key, divider: "compact-stopped" });
    return;
  }
  state.out.push({
    kind: "run",
    key,
    ...state.runData(e),
    status: "stopped",
    byAccountId: e.payload.byAccountId,
  });
}

export function applyRunFailed(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "run_failed" }>,
  key: string,
): void {
  const { code, message } = e.payload.error;
  if (state.isCompact(e)) {
    state.runData(e);
    if (!state.isIdleCompact(e)) {
      state.out.push({
        kind: "divider",
        key,
        divider: "compact-failed",
        reason: firstLine(message),
        ...(isBudgetError(code) && { budgetError: e.payload.error }),
      });
    }
    return;
  }
  const denial =
    code === "run.hook_denied" && e.runId !== null ? state.modelDenials.get(e.runId) : undefined;
  state.out.push({
    kind: "run",
    key,
    ...state.runData(e),
    status: "failed",
    ...(e.payload.error.budget && { budget: e.payload.error.budget }),
    code,
    message,
    hook:
      code === "run.hook_denied"
        ? { plugin: denial?.plugin ?? null, reason: denial?.reason ?? null }
        : null,
    retry: state.lastUser,
    retried: false,
  });
  if (state.lastUser !== null) state.failedBySeq.set(state.lastUser.seq, state.out.length - 1);
}
