import type {
  ChannelTarget,
  FormAnswer,
  InputForm,
  OutboundMessage,
} from "@capybara-hq/plugin-sdk";
import type { ConversationEvent } from "../../conversations/events.js";
import {
  approvalCard,
  cardMessage,
  connectUrl,
  conversationUrl,
  personFieldsCard,
  questionCard,
} from "../cards.js";
import { idempotencyKey } from "../jobs.js";
import { phrase } from "../phrases.js";
import type { DeliveryTransport } from "./types.js";

type SubagentWaitingPayload = Extract<ConversationEvent, { type: "subagent_waiting" }>["payload"];
type QuestionAnsweredOutcome = Extract<
  ConversationEvent,
  { type: "question_answered" }
>["payload"]["outcome"];
type ToolResultView = Extract<ConversationEvent, { type: "tool_result" }>["payload"]["view"];

/** The web link of a question card: this conversation, with the sub-agent `child` open. */
function questionUrl(conversationId: string, base: string, child?: string): string {
  const url = conversationUrl(base, conversationId);
  return child === undefined ? url : `${url}?subagent=${encodeURIComponent(child)}`;
}

/**
 * Looks up a previously sent card message; returns undefined if it was not sent by this connection
 * (or existed before the delivery target was established).
 * A row without `message_id` has no message to update. Events are delivered in order, so the
 * card's own event set `message_id` before any later update is handled; a row without one here
 * means the card was never delivered (its event was skipped after repeated failures), so the
 * update is skipped rather than applied to nothing. Only `message_id` decides: `status` is
 * informational, because a replica still on the pre-0039 code fills `message_id` without setting
 * `status`, leaving a delivered card `pending` during a rolling upgrade.
 */
async function cardMessageOf(
  ctx: DeliveryTransport,
  kind: "approval" | "question",
  id: string,
): Promise<{ messageId: string; target: ChannelTarget } | undefined> {
  const r = await ctx.d.db
    .selectFrom("channel_card_messages")
    .select(["message_id", "target"])
    .where("conversation_id", "=", ctx.conversationId)
    .where("connection_id", "=", ctx.session.row.id)
    .where("card_kind", "=", kind)
    .where("card_id", "=", id)
    .executeTakeFirst();
  if (!r) return undefined;
  if (r.message_id === null) {
    ctx.d.log.warn("channel card update skipped: the card was never delivered", {
      conversationId: ctx.conversationId,
      kind,
      id,
    });
    return undefined;
  }
  return { messageId: r.message_id, target: r.target as ChannelTarget };
}

/**
 * Updates a card's state. Channels that cannot edit sent messages (`features.edit` is false)
 * send a follow-up card carrying the new state; clicks on the old card's buttons still return
 * "already handled" from `decide` / `answer` without re-applying the action.
 */
async function replaceCard(
  ctx: DeliveryTransport,
  at: { messageId: string; target: ChannelTarget },
  message: OutboundMessage,
  key: string,
): Promise<void> {
  if (ctx.session.features.edit) {
    await ctx.session.update(at.target, at.messageId, message, key, ctx.locale);
  } else {
    await ctx.session.send(at.target, message, key, ctx.locale);
  }
}

/** Sends the approval card of `approvalId` for the event at `seq` (or the web hint). */
export async function approvalCardAt(
  ctx: DeliveryTransport,
  seq: number,
  approvalId: string,
): Promise<void> {
  if (ctx.base === undefined) {
    await ctx.send({ text: phrase("handleOnWeb", ctx.locale, ctx.product()) }, ctx.key(seq));
    return ctx.advance(seq);
  }
  // Secrets are typed on the web only (a secure input request, or a tool ask with person fields):
  // IM gets a link, never an approval card (no card is recorded, so `approval_decided` has nothing
  // to update).
  const bind = await personFieldsCard(ctx.d, approvalId, ctx.base, ctx.locale, ctx.product());
  if (bind) {
    await ctx.send(cardMessage(bind.text, bind), ctx.key(seq));
    return ctx.advance(seq);
  }
  const card = await approvalCard(ctx.d, approvalId, ctx.base, ctx.locale, ctx.session.redact);
  if (!card) return;
  await ctx.recordCard("approval", card.id);
  const { messageId } = await ctx.send(cardMessage(card.title, card), ctx.key(seq));
  return ctx.advance(seq, { card: { kind: "approval", id: card.id, messageId } });
}

/**
 * Sends the (pending) question card of `questionId` for the event at `seq` (or the web hint). A
 * sub-agent's question (`child` = its conversation) links to the parent with the child open, as
 * its approvals' `conversationPath` does.
 */
export async function questionCardAt(
  ctx: DeliveryTransport,
  seq: number,
  questionId: string,
  form: InputForm,
  child?: string,
): Promise<void> {
  if (ctx.base === undefined) {
    await ctx.send({ text: phrase("handleOnWeb", ctx.locale, ctx.product()) }, ctx.key(seq));
    return ctx.advance(seq);
  }
  // The person can skip the conversation's own question by replying; a sub-agent's question stays
  // answerable on its card only (reply-while-question spec §4.3).
  let textReply: "plain" | "mention" | undefined;
  if (child === undefined) {
    textReply = ctx.target.chatType === "dm" ? "plain" : "mention";
  }
  const card = questionCard(
    questionId,
    form,
    "pending",
    questionUrl(ctx.conversationId, ctx.base, child),
    null,
    textReply,
  );
  await ctx.recordCard("question", card.id);
  const { messageId } = await ctx.send(
    cardMessage(phrase("questionTitle", ctx.locale), card),
    ctx.key(seq),
  );
  return ctx.advance(seq, { card: { kind: "question", id: card.id, messageId } });
}

/**
 * Updates the cards this connection sent in this conversation for a finished sub-agent's
 * approvals and questions to their final state, with the idempotency keys the parent's own
 * `approval_decided` / `question_answered` updates use. Returns whether any card was updated.
 */
export async function refreshChildCards(
  ctx: DeliveryTransport,
  childRunId: string,
): Promise<boolean> {
  if (ctx.base === undefined) return false;
  const [approvals, questions] = await Promise.all([
    ctx.d.db
      .selectFrom("channel_card_messages as m")
      .innerJoin("approvals as a", "a.id", "m.card_id")
      .select("a.id")
      .where("m.conversation_id", "=", ctx.conversationId)
      .where("m.connection_id", "=", ctx.session.row.id)
      .where("m.card_kind", "=", "approval")
      .where("a.run_id", "=", childRunId)
      .where("a.status", "!=", "pending")
      .execute(),
    ctx.d.db
      .selectFrom("channel_card_messages as m")
      .innerJoin("questions as q", "q.id", "m.card_id")
      .select(["q.id", "q.call_id", "q.conversation_id"])
      .where("m.conversation_id", "=", ctx.conversationId)
      .where("m.connection_id", "=", ctx.session.row.id)
      .where("m.card_kind", "=", "question")
      .where("q.run_id", "=", childRunId)
      .where("q.status", "!=", "pending")
      .execute(),
  ]);
  let updated = false;
  for (const a of approvals) {
    const at = await cardMessageOf(ctx, "approval", a.id);
    if (!at) continue;
    const card = await approvalCard(ctx.d, a.id, ctx.base, ctx.locale, ctx.session.redact);
    if (!card) continue;
    await replaceCard(
      ctx,
      at,
      cardMessage(card.title, card),
      idempotencyKey(`${ctx.conversationId}-approval-${card.id}-${card.state}`),
    );
    updated = true;
  }
  for (const row of questions) {
    const at = await cardMessageOf(ctx, "question", row.id);
    if (!at) continue;
    const q = (await ctx.d.questions.forCall(childRunId, row.call_id)).find((x) => x.id === row.id);
    if (!q || q.status === "pending") continue;
    const card = questionCard(
      q.id,
      q.form,
      q.status,
      questionUrl(ctx.conversationId, ctx.base, row.conversation_id),
      q.answer,
    );
    await replaceCard(
      ctx,
      at,
      cardMessage(phrase("questionTitle", ctx.locale), card),
      idempotencyKey(`${ctx.conversationId}-question-${card.id}-${card.state}`),
    );
    updated = true;
  }
  return updated;
}

/** Handles `subagent_waiting`: refreshes prior child cards and posts the child's approval/question. */
export async function handleSubagentWaiting(
  ctx: DeliveryTransport,
  seq: number,
  p: SubagentWaitingPayload,
): Promise<void> {
  // A sub-agent's approval or question (sub-agents spec §9): the same card as the parent's own,
  // by id, so a conversation started from IM gets its sub-agents' requests in the thread. A connect
  // card stays on the web (the child got the connect text as its result).
  // The child's earlier requests may be decided by now: bring their cards up to date first (the
  // decisions are in the child's log, see subagent_finished).
  if (p.kind !== "connect") await refreshChildCards(ctx, p.childRunId);
  if (p.kind === "approval" && p.approvalId !== undefined) {
    return approvalCardAt(ctx, seq, p.approvalId);
  }
  if (p.kind === "input" && p.questionId !== undefined) {
    const q = await ctx.d.db
      .selectFrom("questions")
      .select("spec")
      .where("id", "=", p.questionId)
      .where("org_id", "=", ctx.session.row.orgId)
      .executeTakeFirst();
    const form = (q?.spec as { form?: InputForm } | undefined)?.form;
    if (!form) return;
    return questionCardAt(ctx, seq, p.questionId, form, p.subagentId);
  }
}

/** Handles `subagent_finished`: brings any child cards in this thread up to their final state. */
export async function handleSubagentFinished(
  ctx: DeliveryTransport,
  seq: number,
  childRunId: string,
): Promise<void> {
  // The child's decisions were logged in the child's log, which this delivery does not read:
  // its cards in this thread are brought up to date once it is done.
  if (await refreshChildCards(ctx, childRunId)) return ctx.advance(seq);
}

/** Handles `connection_required`: posts a connect card (or the web hint when publicUrl is unset). */
export async function handleConnectionRequired(
  ctx: DeliveryTransport,
  seq: number,
  appId: string,
  appName: string,
): Promise<void> {
  const text = phrase("connectTitle", ctx.locale);
  await ctx.send(
    ctx.base === undefined
      ? { text: phrase("handleOnWeb", ctx.locale, ctx.product()) }
      : cardMessage(text, {
          kind: "connect",
          appName,
          url: connectUrl(ctx.base, appId),
        }),
    ctx.key(seq),
  );
  return ctx.advance(seq);
}

/**
 * Handles `tool_result` handoff views (platform web parity spec §6): sends a link card to the web
 * page where the person decides; an OAuth connect opens the conversation, whose card starts it.
 */
export async function handleHandoffToolResult(
  ctx: DeliveryTransport,
  seq: number,
  view: ToolResultView,
): Promise<void> {
  if (view?.kind !== "handoff") return;
  await ctx.send(
    ctx.base === undefined
      ? { text: phrase("handleOnWeb", ctx.locale, ctx.product()) }
      : cardMessage(view.title[ctx.locale], {
          kind: "bind",
          purpose: "open",
          text: view.title[ctx.locale],
          url:
            view.target.type === "link"
              ? `${ctx.base}${view.target.url}`
              : conversationUrl(ctx.base, ctx.conversationId),
        }),
    ctx.key(seq),
  );
  return ctx.advance(seq);
}

/** Handles `approval_decided`: updates the sent approval card to its decided state. */
export async function handleApprovalDecided(
  ctx: DeliveryTransport,
  seq: number,
  approvalId: string,
): Promise<void> {
  const at = await cardMessageOf(ctx, "approval", approvalId);
  if (!at || ctx.base === undefined) return;
  const card = await approvalCard(ctx.d, approvalId, ctx.base, ctx.locale, ctx.session.redact);
  if (!card) return;
  await replaceCard(
    ctx,
    at,
    cardMessage(card.title, card),
    idempotencyKey(`${ctx.conversationId}-approval-${card.id}-${card.state}`),
  );
  return ctx.advance(seq);
}

/** Handles `question_answered`: updates the sent question card to its answered state. */
export async function handleQuestionAnswered(
  ctx: DeliveryTransport,
  seq: number,
  runId: string | null,
  callId: string,
  questionId: string,
  outcome: QuestionAnsweredOutcome,
  answer: unknown,
): Promise<void> {
  const at = await cardMessageOf(ctx, "question", questionId);
  if (!at || ctx.base === undefined || runId === null) return;
  const q = (await ctx.d.questions.forCall(runId, callId)).find((x) => x.id === questionId);
  if (!q) return;
  const card = questionCard(
    q.id,
    q.form,
    outcome,
    conversationUrl(ctx.base, ctx.conversationId),
    answer as FormAnswer | null,
  );
  await replaceCard(
    ctx,
    at,
    cardMessage(phrase("questionTitle", ctx.locale), card),
    idempotencyKey(`${ctx.conversationId}-question-${card.id}-${card.state}`),
  );
  return ctx.advance(seq);
}
