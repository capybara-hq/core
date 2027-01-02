import { type ConversationEvent, type ExternalReview, listEvents } from "../conversations";
import { sha256Text } from "../sha256";
import type { ExternalRequestItem } from "../timeline";
import { defineQuery } from "./define";
import { keys } from "./keys";

function sameEvidence(summary: ExternalReview, full: ExternalReview) {
  return (
    full.complete === true &&
    full.reason === null &&
    summary.digest === full.digest &&
    Array.isArray(full.missing) &&
    JSON.stringify(summary.missing) === JSON.stringify(full.missing) &&
    Object.keys(full.scopes).length === Object.keys(summary.scopes).length &&
    Object.entries(full.scopes).every(
      ([id, scope]) => Object.hasOwn(summary.scopes, id) && summary.scopes[id] === scope,
    )
  );
}

function verifiedReview(
  events: ConversationEvent[],
  conversationId: string,
  item: ExternalRequestItem,
) {
  const [event] = events;
  if (
    events.length !== 1 ||
    event?.type !== "external_request" ||
    event.conversationId !== conversationId ||
    event.seq !== item.seq ||
    event.payload.requestId !== item.requestId
  )
    return;
  const { review, options } = event.payload;
  if (
    !item.review ||
    !review ||
    !sameEvidence(item.review, review) ||
    typeof review.text !== "string" ||
    !/[^\s\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(review.text) ||
    sha256Text(review.text) !== review.digest
  )
    return;
  return { text: review.text, digest: review.digest, options };
}

/** Never append this response to the conversation log or its paged history. */
export function externalReviewQuery(
  orgId: string,
  conversationId: string,
  item: ExternalRequestItem,
  enabled: boolean,
) {
  // Drop the observer of the private read as soon as the request settles.
  const seq = enabled ? (item.seq ?? 0) : 0;
  return defineQuery({
    key: keys
      .org(orgId)
      .conversation(conversationId)
      .externalReview(seq, item.requestId, item.review?.digest ?? null),
    freshness: "unclassified",
    fn: async ({ signal }) => {
      const { events } = await listEvents(orgId, conversationId, seq - 1, 1, signal);
      const data = verifiedReview(events, conversationId, item);
      if (!data) throw new Error("External approval unavailable");
      return data;
    },
  });
}
