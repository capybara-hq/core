"use client";

import {
  ApprovalBlock,
  ApprovalGuard,
  type ApprovalState,
  type AvatarValue,
  QuestionBlock,
  type QuestionState,
  useApprovalPresence,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { ApiClientError } from "../lib/api";
import { answerExternalRequest } from "../lib/conversations";
import { invalidateLive } from "../lib/query/client";
import { appendEvents } from "../lib/query/conversation";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import type { ExternalRequestItem } from "../lib/timeline";
import { useErrorMessage } from "../lib/use-error-message";
import { reviewWarning, scopeOf, useExternalReview } from "./approval-card/external";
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
  if (args.item.delivery === "answer_uncertain")
    return { kind: "unconfirmed", label: args.t("review.uncertain") };
  if (args.item.delivery) return { kind: "expired" };
  if (args.item.answered !== null) {
    return {
      kind: "answered",
      pairs: [[args.item.title, args.labelOf(args.item.answered.optionId)]],
    };
  }
  if (
    args.item.readOnly &&
    !args.item.closed &&
    !args.item.options.some((o) => o.answer?.decision === "deny" || o.answer?.decision === "cancel")
  )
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

function approvalStateOf(
  state: QuestionState,
  delivery: ExternalRequestItem["delivery"],
  decision: OptionDecision | undefined,
): ApprovalState {
  if (state.kind === "pending") return state;
  return {
    kind: "decided",
    who: "",
    when: "",
    decision: delivery === "allow_declined" ? "denied" : approvalDecisionOf(state, decision),
    ...(state.kind === "cancelled" && state.label ? { reason: state.label } : {}),
  };
}

function approvalActionKind(
  item: ExternalRequestItem,
  option: ExternalRequestItem["options"][number],
): "once" | "turn" | "session" | "reject" | "other" {
  const decision = option.answer?.decision;
  if (decision === "deny" || decision === "cancel") return "reject";
  if (item.localApproval === false) {
    if (decision === "allow") return "once";
    if (decision === "allow-session") return "session";
    return "other";
  }
  const scope = scopeOf(item.review, option);
  if (scope) return scope;
  return "other";
}

function approvalResultLabel(
  item: ExternalRequestItem,
  lateAnswer: boolean,
  state: QuestionState,
  labelOf: (id: string) => string,
  t: ExternalTranslator,
): string | undefined {
  if (item.delivery === "answer_uncertain") return t("review.uncertain");
  if (item.delivery === "allow_declined") return t("review.declined");
  if (item.delivery) return t("review.expired");
  if (item.answered) return labelOf(item.answered.optionId);
  if (lateAnswer && state.kind === "answered") return t("answered");
  return undefined;
}

function approvalProps(
  item: ExternalRequestItem,
  state: QuestionState,
  lateAnswer: boolean,
  review: ReturnType<typeof useExternalReview>,
  labelOf: (id: string) => string,
  answer: (id: string, digest?: string) => Promise<void>,
  t: ExternalTranslator,
) {
  const decision = item.delivery
    ? undefined
    : item.options.find((o) => o.id === item.answered?.optionId)?.answer?.decision;
  const result = approvalResultLabel(item, lateAnswer, state, labelOf, t);
  return {
    toolKey: "",
    input: {},
    scopes: [],
    state: approvalStateOf(state, item.delivery, decision),
    ...(result
      ? {
          resultLabel: result,
          awaitingResult: (!decision && !item.delivery) || decision === "choice",
        }
      : {}),
    actions: review.options.map((o) => {
      const kind = approvalActionKind(item, o);
      return {
        id: o.id,
        label: labelOf(o.id),
        kind,
        deny: o.answer?.decision === "deny",
        disabled: review.blocked && kind !== "reject",
        onSelect: () =>
          void answer(
            o.id,
            kind === "reject" || kind === "other" ? undefined : review.data?.digest,
          ),
      };
    }),
  };
}

function optionLabels(item: ExternalRequestItem, t: ExternalTranslator, locale: "en" | "zh") {
  return (id: string) => {
    const o = item.options.find((x) => x.id === id);
    const scope = item.localApproval !== false && o && scopeOf(item.review, o);
    if (scope) return t(`review.${scope}`);
    return o === undefined ? id : o.label[locale] || o.label.en || id;
  };
}

function isPermission(item: ExternalRequestItem) {
  return (
    (item.localApproval !== false && !!item.review) ||
    item.options.some((o) => o.answer && o.answer.decision !== "choice")
  );
}

function localWarning(
  t: ExternalTranslator,
  locale: "en" | "zh",
  item: ExternalRequestItem,
  review: ReturnType<typeof useExternalReview>,
  agent: string,
) {
  const status = review.status ?? review.detailStatus;
  return status && !status.loading
    ? t("review.unavailable")
    : reviewWarning(
        t,
        locale,
        item,
        review.options.some((o) => scopeOf(item.review, o) === "once"),
        agent,
      );
}

function mixedQuestion(item: ExternalRequestItem) {
  return (
    !item.review &&
    item.options.some((o) => o.answer?.decision === "choice") &&
    !item.options.some(
      (o) => o.answer?.decision === "allow" || o.answer?.decision === "allow-session",
    )
  );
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
    <div
      data-role="external-request"
      data-conversation-id={props.conversationId}
      data-request-id={props.item.requestId}
      data-seq={props.item.seq}
    >
      <ApprovalGuard
        id={JSON.stringify([
          props.orgId,
          props.conversationId,
          props.item.seq,
          props.item.requestId,
          props.item.review?.digest,
        ])}
      >
        <ExternalRequestCardContent {...props} />
      </ApprovalGuard>
    </div>
  );
}

function ExternalRequestCardContent({
  orgId,
  conversationId,
  item,
  agentName,
  avatar,
  place,
  targetKey,
  projectPath,
}: {
  agentName?: string | undefined;
  avatar?: AvatarValue | undefined;
  place?: string | undefined;
  targetKey?: string | undefined;
  projectPath?: string | undefined;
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
    fn: ({ optionId, digest }: { optionId: string; digest: string | undefined }) =>
      answerExternalRequest(orgId, conversationId, item.requestId, optionId, digest),
    invalidates: () => [],
    // the log has it now; the stream delivers the same event again and is deduplicated by seq
    onSuccess: ({ event }) => appendEvents(qc, orgId, conversationId, [event]),
  });
  const labelOf = optionLabels(item, t, locale);
  const state = resolveQuestionState({ item, lateAnswer, lateClose, pending, labelOf, t });

  async function answer(optionId: string, digest?: string) {
    setPending(true);
    try {
      const { held } = await post({ optionId, digest });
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
      else {
        if (e instanceof ApiClientError && e.code === "conversation.allow_unavailable")
          review.refresh();
        toast.error(errorMessage(e));
      }
    } finally {
      setPending(false);
    }
  }

  // The decision selects the presentation only. The target owns every opaque answer ID.
  const permission = isPermission(item);
  useApprovalPresence(permission && state.kind === "pending");
  const review = useExternalReview(
    orgId,
    conversationId,
    item,
    permission && state.kind === "pending",
  );
  const expansion = useReviewExpansion(
    orgId,
    conversationId,
    item,
    permission && state.kind === "pending",
  );
  if (permission) {
    const shared = approvalProps(item, state, lateAnswer, review, labelOf, answer, t);
    if (item.localApproval === false || mixedQuestion(item)) {
      return (
        <>
          {review.status && <ApprovalReadStatus {...review.status} />}
          <ApprovalBlock
            {...shared}
            tool={item.title}
            {...(item.detail ? { summary: item.detail } : {})}
          />
        </>
      );
    }
    const agent = agentName || t("review.agent");
    const status = review.status ?? review.detailStatus;
    const warning = localWarning(t, locale, item, review, agent);
    return (
      <ApprovalBlock
        {...shared}
        tool={agent}
        local={{
          avatar,
          place,
          targetKey,
          projectPath,
          missing: !status ? item.review?.missing : undefined,
          title: item.title,
          status: status && <ApprovalReadStatus {...status} />,
          ...expansion,
        }}
        {...(warning && !status?.loading ? { summary: warning } : {})}
        {...(review.data
          ? { externalReview: { id: review.data.digest, text: review.data.text } }
          : {})}
      />
    );
  }
  return (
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
  );
}

// Only remember the disclosure state. The keyed guard resets local state on replacement,
// and the exact event must be read and verified again even after a page reload.
function useReviewExpansion(
  org: string,
  conversation: string,
  item: ExternalRequestItem,
  pending: boolean,
) {
  const key = `capybara.reviewOpen.${JSON.stringify([org, conversation, item.seq, item.requestId])}`;
  const digest = item.review?.digest;
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!digest) return;
    try {
      const previous = window.sessionStorage.getItem(key);
      if (pending && previous === digest) setExpanded(true);
      else if (previous) window.sessionStorage.removeItem(key);
    } catch {
      // Storage can be disabled in an embedded browser.
    }
  }, [digest, key, pending]);
  function onExpand() {
    setExpanded(true);
    try {
      if (digest) window.sessionStorage.setItem(key, digest);
    } catch {
      // Keep the disclosure in mounted state.
    }
  }
  return { expanded, onExpand };
}
