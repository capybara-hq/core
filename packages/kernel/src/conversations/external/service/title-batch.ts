import type { ExternalEvent } from "@capybara-hq/plugin-sdk";
import type { AppendEvent } from "../../event-log.js";
import type { ConversationEvent } from "../../events.js";
import { invalidatesTitle } from "../title-input.js";

export interface TitleBatch {
  conversationId: string;
  treeId: string;
  turnId: string;
  incoming: readonly ExternalEvent[];
  events: readonly ExternalEvent[];
  known: ReadonlySet<string>;
  projected: readonly { event: ExternalEvent; append: AppendEvent }[];
  appends: readonly AppendEvent[];
  limited: boolean;
  report: { events: readonly ConversationEvent[]; fresh: readonly boolean[] };
}

type Success = {
  kind: "success";
  terminalSeq: number;
  treeId: string;
  turnId: string;
  messageIds: string[];
};
type Result = Success | { kind: "invalidate" } | { kind: "continue" };

// processLocalTreeEnds preserves object identity. Only stale requests may disappear here.
// Any death of our own tree is disqualifying, even in a batch with nothing to append.
function linkedInputs({ incoming, events, known, projected, treeId }: TitleBatch): boolean {
  const dead = new Set(
    incoming.flatMap((e) => (e.type === "tree_ended" ? [e.payload.treeId] : [])),
  );
  if (dead.has(treeId) || new Set(incoming).size !== incoming.length) return false;
  let retained = 0;
  let next = 0;
  for (const event of incoming) {
    if (events[retained] !== event) {
      if (event.type === "external_request" && dead.has(event.payload.treeId)) continue;
      return false;
    }
    retained++;
    if (event.type === "tree_ended") continue;
    if (event.type === "external_request_closed" && !known.has(event.payload.requestId)) continue;
    const pair = projected[next++];
    if (pair?.event !== event || pair.append.type !== event.type) return false;
  }
  return retained === events.length && next === projected.length;
}

interface Link {
  event: ExternalEvent;
  stored: ConversationEvent;
  fresh: boolean;
}

function matchesAppend(append: AppendEvent, stored: ConversationEvent, fresh: boolean): boolean {
  // An idempotent closure can return the person's earlier answer instead.
  if (
    append.type === "external_request_closed" &&
    !fresh &&
    stored.type === "external_request_answered"
  )
    return true;
  return append.type === stored.type;
}

// Use the final append index for both arrays. Synthetic closures consume a slot but
// supply no evidence. Every projected input must have exactly one slot in order.
function linkedReport({
  appends,
  projected,
  report,
  conversationId,
}: TitleBatch): Link[] | undefined {
  if (appends.length !== report.events.length || appends.length !== report.fresh.length) return;
  if (new Set(appends).size !== appends.length) return;
  const links: Link[] = [];
  let lastFresh: number | undefined;
  for (const [i, append] of appends.entries()) {
    const stored = report.events[i];
    const fresh = report.fresh[i];
    if (
      !stored ||
      stored.conversationId !== conversationId ||
      stored.runId !== null ||
      typeof fresh !== "boolean" ||
      !Number.isSafeInteger(stored.seq) ||
      stored.seq < 1 ||
      !matchesAppend(append, stored, fresh)
    )
      return;
    if (fresh) {
      if (lastFresh !== undefined && stored.seq !== lastFresh + 1) return;
      lastFresh = stored.seq;
    }
    const pair = projected[links.length];
    if (pair?.append === append) links.push({ event: pair.event, stored, fresh });
    else if (append.type !== "external_request_closed") return;
  }
  if (links.length === projected.length) return links;
}

function acceptMessage(
  { event, stored, fresh }: Link,
  seen: Map<string, number>,
  success: Success | undefined,
): boolean {
  if (event.type !== "external_message") return true;
  const { messageId, role, text } = event.payload;
  if (
    stored.type !== "external_message" ||
    stored.payload.messageId !== messageId ||
    stored.payload.role !== role ||
    stored.payload.text !== text
  )
    return false;
  const prior = seen.get(messageId);
  if (prior !== undefined && (fresh || prior !== stored.seq)) return false;
  if (success && (fresh || stored.seq >= success.terminalSeq)) return false;
  seen.set(messageId, stored.seq);
  return true;
}

function successFor(
  batch: TitleBatch,
  event: Extract<ExternalEvent, { type: "external_turn" }>,
  stored: ConversationEvent,
): Success | undefined {
  if (stored.type !== "external_turn") return;
  const { treeId, turnId } = batch;
  const proof = event.payload.completedReply;
  const terminal = stored.payload;
  if (
    !proof ||
    event.payload.state !== "ended" ||
    event.payload.treeId !== treeId ||
    event.payload.turnId !== turnId ||
    terminal.state !== "ended" ||
    terminal.treeId !== treeId ||
    terminal.turnId !== turnId ||
    terminal.error !== undefined ||
    terminal.code !== undefined ||
    terminal.diagnostic !== undefined
  )
    return;
  return {
    kind: "success",
    terminalSeq: stored.seq,
    treeId,
    turnId,
    messageIds: [...proof.messageIds],
  };
}

/**
 * Assess the complete parsed batch before terminal cleanup, including on zero writes.
 * The caller independently verifies authority and the committed prefix through terminalSeq.
 * Keep the parsed input alongside its projection, never on the stored event itself.
 */
export function assessTitleBatch(batch: TitleBatch): Result {
  const invalid = { kind: "invalidate" } as const;
  if (batch.limited || !linkedInputs(batch)) return invalid;
  const links = linkedReport(batch);
  if (!links) return invalid;
  const seen = new Map<string, number>();
  let success: Success | undefined;
  for (const link of links) {
    if (!acceptMessage(link, seen, success)) return invalid;
    const { event, stored, fresh } = link;
    if (success && fresh && event.type === "external_request") return invalid;
    if (event.type === "external_notice" && invalidatesTitle(event.payload.code)) return invalid;
    if (event.type === "external_turn") {
      if (success || !fresh) return invalid;
      success = successFor(batch, event, stored);
      if (!success) return invalid;
    }
  }
  return success ?? { kind: "continue" };
}
