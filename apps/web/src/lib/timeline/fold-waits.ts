import type { ConversationEvent } from "../conversations";
import { approverField, approverOf, callKey, commandAskRowOf, questionAnswers } from "./helpers";
import type { TimelineBuilderState } from "./state";

export function applyApprovalRequested(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "approval_requested" }>,
  key: string,
): void {
  state.waitOn(e.runId, e.payload.callId, "approval", e.payload.approvalId, approverOf(e.payload));
  state.approvals.set(e.payload.approvalId, state.out.length);
  // a command ask's row says what it asks, worded by the thread from its facts (the
  // card shows the rest); the kernel's reason is model-facing English, never shown here
  const asked = state.calls.get(callKey(e.runId, e.payload.callId));
  const command = e.payload.command;
  if (asked && command !== undefined && asked.tool.row.extra === undefined) {
    asked.tool.preview = "manual";
    asked.tool.ask = commandAskRowOf(command);
  }
  state.out.push({
    kind: "approval",
    key,
    item: {
      approvalId: e.payload.approvalId,
      callId: e.payload.callId,
      toolKey: e.payload.toolKey,
      input:
        e.payload.site === undefined
          ? state.calls.get(callKey(e.runId, e.payload.callId))?.tool.input
          : undefined,
      expiresAt: e.payload.expiresAt,
      ...(e.payload.policy !== undefined ? { policy: e.payload.policy } : {}),
      ...(e.payload.network !== undefined
        ? {
            network: {
              hosts: [...e.payload.network.hosts],
              ...(e.payload.network.class === "private" ? { class: "private" as const } : {}),
            },
          }
        : {}),
      ...(e.payload.loopback !== undefined ? { loopback: { ...e.payload.loopback } } : {}),
      ...(e.payload.site !== undefined ? { site: { ...e.payload.site } } : {}),
      ...(e.payload.command !== undefined ? { command: e.payload.command } : {}),
      ...(e.payload.secureInput !== undefined
        ? {
            secureInput: {
              target: e.payload.secureInput.target,
              fields: [...e.payload.secureInput.fields],
            },
          }
        : {}),
      ...approverField(e.payload),
      decided: null,
      decidedAt: null,
    },
  });
}

export function applyApprovalDecided(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "approval_decided" }>,
): void {
  state.waitEnded(e.payload.approvalId, "approval");
  const i = state.approvals.get(e.payload.approvalId);
  const prev = i === undefined ? undefined : state.out[i];
  if (i !== undefined && prev?.kind === "approval")
    state.out[i] = { ...prev, item: { ...prev.item, decided: e.payload, decidedAt: e.createdAt } };
}

export function applyQuestionAsked(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "question_asked" }>,
  key: string,
): void {
  // A loop decision is a standalone question, even if a tool used the same call id.
  if (!e.payload.loopConfirmation) {
    if (e.payload.watch === true)
      state.waitOn(e.runId, e.payload.callId, "watch", e.payload.questionId);
    else
      state.waitOn(
        e.runId,
        e.payload.callId,
        "input",
        e.payload.questionId,
        state.starterOf(e.runId),
      );
    state.questionCalls.set(e.payload.questionId, callKey(e.runId, e.payload.callId));
  }
  state.questions.set(e.payload.questionId, state.out.length);
  state.out.push({
    kind: "question",
    key,
    item: {
      questionId: e.payload.questionId,
      callId: e.payload.callId,
      form: e.payload.form,
      expiresAt: e.payload.expiresAt,
      ...(e.payload.open !== undefined ? { open: e.payload.open } : {}),
      ...(e.payload.watch === true ? { watch: true as const } : {}),
      answered: null,
    },
  });
}

export function applyQuestionAnswered(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "question_answered" }>,
): void {
  state.waitEnded(e.payload.questionId, "input", "watch");
  const i = state.questions.get(e.payload.questionId);
  const prev = i === undefined ? undefined : state.out[i];
  if (i !== undefined && prev?.kind === "question") {
    state.out[i] = { ...prev, item: { ...prev.item, answered: e.payload } };
    // the question row reads the answers in plain text (§6.16.9)
    const c = state.calls.get(state.questionCalls.get(e.payload.questionId) ?? "");
    if (c && c.tool.row.kind === "question")
      c.tool.row.detail = {
        ...c.tool.row.detail,
        answers: questionAnswers(prev.item.form, e.payload, state.locale),
      };
  }
}

export function applyConnectionRequired(
  state: TimelineBuilderState,
  e: Extract<ConversationEvent, { type: "connection_required" }>,
  key: string,
): void {
  // The tool row clears its indicator on the error result. The connection action lives on.
  state.waitOn(e.runId, e.payload.callId, "connect", undefined, state.starterOf(e.runId));
  if (!state.connectionForViewer(e.runId)) return;
  state.out.push({
    kind: "connect",
    key,
    item: {
      callId: e.payload.callId,
      connectorId: e.payload.appId,
      connectorName: e.payload.appName,
      ...(e.payload.reconnect && { reconnect: true as const }),
      requestId: `${e.conversationId}/${e.seq}`,
    },
  });
}
