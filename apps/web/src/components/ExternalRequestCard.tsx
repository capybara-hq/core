"use client";

import { QuestionBlock, type QuestionState, useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ApiClientError } from "../lib/api";
import { answerExternalRequest } from "../lib/conversations";
import { appendEvents } from "../lib/query/conversation";
import { useAppMutation } from "../lib/query/mutation";
import type { ExternalRequestItem } from "../lib/timeline";
import { useErrorMessage } from "../lib/use-error-message";
import { useSigningRetry } from "./SigningCard";

/**
 * A local agent's request to the person (an `external_request` event of an external conversation):
 * one button per option, in the page's language, the first the primary. Pressing one answers at
 * once through the conversation's `external-requests` route; the answer reaches the log as
 * `external_request_answered`, and the card then reads which option was chosen. A request someone
 * else answered first (409 `conversation.request_answered`) reads as answered too, naming the
 * option once the log's event arrives. A request the local agent closed without an answer
 * (`external_request_closed`, or 409 `conversation.request_closed` before its event arrives) has no
 * buttons and reads as expired when the agent says so, cancelled otherwise (cancelled, superseded).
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
  const signing = useSigningRetry(orgId, undefined, conversationId);
  const { mutateAsync: post } = useAppMutation({
    fn: (optionId: string) =>
      signing.retry((proof) =>
        answerExternalRequest(
          orgId,
          conversationId,
          item.requestId,
          optionId,
          proof?.signingRequestId,
        ),
      ),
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
    state = item.closed === "expired" ? { kind: "expired" } : { kind: "cancelled" };
  } else if (lateAnswer) {
    state = { kind: "answered", pairs: [[item.title, t("answered")]] };
  } else {
    state = { kind: "pending", busy: pending };
  }

  async function answer(optionId: string) {
    setPending(true);
    try {
      await post(optionId);
    } catch (e) {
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

  return (
    <div data-role="external-request" data-request-id={item.requestId}>
      {signing.dialog}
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
