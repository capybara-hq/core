"use client";

import {
  ApprovalBlock,
  ApprovalGuard,
  type ApprovalState,
  QuestionBlock,
  type QuestionState,
  useApprovalPresence,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ApiClientError } from "../lib/api";
import { answerExternalRequest } from "../lib/conversations";
import { invalidateLive } from "../lib/query/client";
import { appendEvents, catchUpEvents } from "../lib/query/conversation";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import type { ExternalRequestItem } from "../lib/timeline";
import { useErrorMessage } from "../lib/use-error-message";
import { useApprovalResume } from "./approval-card/resume";
import { ApprovalReadStatus } from "./approval-card/review";

type ExternalTranslator = ReturnType<typeof useTranslations<"chat.external">>;
type OptionDecision = NonNullable<ExternalRequestItem["options"][number]["answer"]>["decision"];

function closedQuestionState(
  closed: ExternalRequestItem["closed"],
  t: ExternalTranslator,
): QuestionState {
  switch (closed) {
    case "expired":
      return { kind: "expired" };
    case "restarted":
      return { kind: "cancelled", label: t("serviceRestarted") };
    case "stopped":
      return { kind: "cancelled", label: t("sessionStopped") };
    case "turn_ended":
      return { kind: "cancelled", label: t("turnEnded") };
    case "superseded":
      return { kind: "cancelled", label: t("requestSuperseded") };
    default:
      return { kind: "cancelled" };
  }
}

function resolveQuestionState(args: {
  item: ExternalRequestItem;
  lateAnswer: boolean;
  lateClose: boolean;
  pending: boolean;
  labelOf(id: string): string;
  t: ExternalTranslator;
}): QuestionState {
  if (args.item.answered !== null) {
    return {
      kind: "answered",
      pairs: [[args.item.title, args.labelOf(args.item.answered.optionId)]],
    };
  }
  if (args.item.readOnly && !args.item.closed)
    return { kind: "cancelled", label: args.t("deviceUnavailable") };
  if (args.item.closed !== null || args.lateClose) {
    return closedQuestionState(args.item.closed, args.t);
  }
  if (args.lateAnswer) {
    return { kind: "answered", pairs: [[args.item.title, args.t("answered")]] };
  }
  return { kind: "pending", busy: args.pending };
}

function approvalDecisionOf(
  state: QuestionState,
  decision: OptionDecision | undefined,
): "expired" | "approved" | "denied" | "cancelled" {
  if (state.kind === "expired") return "expired";
  if (decision === "allow" || decision === "allow-session") return "approved";
  if (decision === "deny") return "denied";
  return "cancelled";
}

function approvalActionKind(
  decision: OptionDecision | undefined,
): "once" | "session" | "reject" | "other" {
  if (decision === "allow") return "once";
  if (decision === "allow-session") return "session";
  if (decision === "deny" || decision === "cancel") return "reject";
  return "other";
}

function approvalResultLabel(
  item: ExternalRequestItem,
  lateAnswer: boolean,
  state: QuestionState,
  labelOf: (id: string) => string,
  t: ExternalTranslator,
): string | undefined {
  if (item.answered) return labelOf(item.answered.optionId);
  if (lateAnswer && state.kind === "answered") return t("answered");
  return undefined;
}

/**
 * A local agent's request to the person (an `external_request` event of an external conversation):
 * explicit permissions use the shared approval card. Other choices use the question card. Pressing one answers at
 * once through the conversation's `external-requests` route; the answer reaches the log as
 * `external_request_answered`, and the card then reads which option was chosen. A request someone
 * else answered first (409 `conversation.request_answered`) reads as answered too, naming the
 * option once the log's event arrives. A request the local agent closed without an answer
 * (`external_request_closed`, or 409 `conversation.request_closed` before its event arrives) has no
 * buttons and shows the reason reported by the local agent.
 */
export function ExternalRequestCard(props: Parameters<typeof ExternalRequestCardContent>[0]) {
  return (
    <ApprovalGuard id={props.item.requestId}>
      <ExternalRequestCardContent {...props} />
    </ApprovalGuard>
  );
}

function ExternalRequestCardContent({
  orgId,
  conversationId,
  item,
}: {
  orgId: string;
  conversationId: string;
  item: ExternalRequestItem;
}) {
  const t = useTranslations("chat.external");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const [lateAnswer, setLateAnswer] = useState(false);
  const [lateClose, setLateClose] = useState(false);
  const [pending, setPending] = useState(false);
  const { mutateAsync: post } = useAppMutation({
    fn: (optionId: string) =>
      answerExternalRequest(orgId, conversationId, item.requestId, optionId),
    invalidates: () => [],
    // the log has it now; the stream delivers the same event again and is deduplicated by seq
    onSuccess: ({ event }) => appendEvents(qc, orgId, conversationId, [event]),
  });
  const labelOf = (id: string) => {
    const o = item.options.find((x) => x.id === id);
    return o === undefined ? id : o.label[locale] || o.label.en || id;
  };
  const state = resolveQuestionState({ item, lateAnswer, lateClose, pending, labelOf, t });

  async function answer(optionId: string) {
    setPending(true);
    try {
      const { held } = await post(optionId);
      toast.success(held ? t("answerQueued") : t("answered"));
    } catch (e) {
      // A success appends the answer to the log, which already refreshes the sidebar.
      // A failed POST may have lost to a decision elsewhere without a local event.
      invalidateLive(qc, keys.org(orgId).conversationGroupsAll());
      // someone else answered first: the card says answered, the log names the option
      if (e instanceof ApiClientError && e.code === "conversation.request_answered")
        setLateAnswer(true);
      // the local agent closed it first: the card says closed, the log names the reason
      else if (e instanceof ApiClientError && e.code === "conversation.request_closed")
        setLateClose(true);
      else toast.error(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

  // The decision selects the presentation only. The target owns every opaque answer ID.
  const permission = item.options.some((o) => o.answer && o.answer.decision !== "choice");
  useApprovalPresence(permission && state.kind === "pending");
  const resume = useApprovalResume(
    permission && state.kind === "pending" ? item.requestId : undefined,
    () => catchUpEvents(qc, orgId, conversationId),
  );
  if (permission) {
    const decision = item.options.find((o) => o.id === item.answered?.optionId)?.answer?.decision;
    const result = approvalResultLabel(item, lateAnswer, state, labelOf, t);
    const approval: ApprovalState =
      state.kind === "pending"
        ? state
        : {
            kind: "decided",
            who: "",
            when: "",
            decision: approvalDecisionOf(state, decision),
            ...(state.kind === "cancelled" && state.label ? { reason: state.label } : {}),
          };
    return (
      <>
        {resume.blocked && <ApprovalReadStatus loading={resume.checking} retry={resume.check} />}
        <ApprovalBlock
          tool={item.title}
          toolKey=""
          input={{}}
          scopes={[]}
          state={approval}
          {...(item.detail ? { summary: item.detail } : {})}
          {...(result
            ? { resultLabel: result, awaitingResult: !decision || decision === "choice" }
            : {})}
          actions={item.options.map((o) => {
            const kind = approvalActionKind(o.answer?.decision);
            return {
              id: o.id,
              label: labelOf(o.id),
              kind,
              disabled: resume.blocked && kind !== "reject",
              onSelect: () => void answer(o.id),
            };
          })}
        />
      </>
    );
  }
  return (
    <div data-role="external-request" data-request-id={item.requestId}>
      <QuestionBlock
        title={item.title}
        {...(item.detail !== undefined && item.detail !== "" ? { body: item.detail } : {})}
        fields={[
          {
            key: "option",
            label: item.title,
            kind: "enum",
            required: true,
            options: item.options.map((o) => o.id),
            choices: item.options.map((o) => ({ value: o.id, label: labelOf(o.id) })),
          },
        ]}
        state={state}
        onAnswer={(a) => {
          const id = a.option;
          if (typeof id === "string") void answer(id);
        }}
      />
    </div>
  );
}
