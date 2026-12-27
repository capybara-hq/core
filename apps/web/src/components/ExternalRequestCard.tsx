"use client";

import {
  ApprovalBlock,
  type ApprovalState,
  QuestionBlock,
  type QuestionState,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ApiClientError } from "../lib/api";
import { answerExternalRequest } from "../lib/conversations";
import { invalidateLive } from "../lib/query/client";
import { appendEvents } from "../lib/query/conversation";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import type { ExternalRequestItem } from "../lib/timeline";
import { useErrorMessage } from "../lib/use-error-message";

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
export function ExternalRequestCard({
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

  let state: QuestionState;
  if (item.answered !== null) {
    state = { kind: "answered", pairs: [[item.title, labelOf(item.answered.optionId)]] };
  } else if (item.closed !== null || lateClose) {
    switch (item.closed) {
      case "expired":
        state = { kind: "expired" };
        break;
      case "restarted":
        state = { kind: "cancelled", label: t("serviceRestarted") };
        break;
      case "stopped":
        state = { kind: "cancelled", label: t("sessionStopped") };
        break;
      case "turn_ended":
        state = { kind: "cancelled", label: t("turnEnded") };
        break;
      case "superseded":
        state = { kind: "cancelled", label: t("requestSuperseded") };
        break;
      default:
        state = { kind: "cancelled" };
    }
  } else if (lateAnswer) {
    state = { kind: "answered", pairs: [[item.title, t("answered")]] };
  } else {
    state = { kind: "pending", busy: pending };
  }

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
  if (item.options.some((o) => o.answer && o.answer.decision !== "choice")) {
    const decision = item.options.find((o) => o.id === item.answered?.optionId)?.answer?.decision;
    const result = item.answered
      ? labelOf(item.answered.optionId)
      : lateAnswer && state.kind === "answered"
        ? t("answered")
        : undefined;
    const approval: ApprovalState =
      state.kind === "pending"
        ? state
        : {
            kind: "decided",
            who: "",
            when: "",
            decision:
              state.kind === "expired"
                ? "expired"
                : decision === "allow" || decision === "allow-session"
                  ? "approved"
                  : decision === "deny"
                    ? "denied"
                    : "cancelled",
            ...(state.kind === "cancelled" && state.label ? { reason: state.label } : {}),
          };
    return (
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
        actions={item.options.map((o) => ({
          id: o.id,
          label: labelOf(o.id),
          kind:
            o.answer?.decision === "allow"
              ? "once"
              : o.answer?.decision === "allow-session"
                ? "session"
                : o.answer?.decision === "deny" || o.answer?.decision === "cancel"
                  ? "reject"
                  : "other",
          onSelect: () => void answer(o.id),
        }))}
      />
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
