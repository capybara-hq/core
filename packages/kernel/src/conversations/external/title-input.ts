import { EXTERNAL_EVENT_ID_RE, EXTERNAL_EVENT_LIMITS } from "@capybara-hq/plugin-sdk";
import type { ConversationEvent, EventPayload } from "../events.js";

/** Independent evidence of successful completion and the exact first visible reply. */
interface LocalTitleSuccess {
  treeId: string;
  turnId: string;
  messageIds: readonly string[];
}

function validId(id: string): boolean {
  return typeof id === "string" && EXTERNAL_EVENT_ID_RE.test(id);
}

export function validLocalTitleSuccess({ treeId, turnId, messageIds }: LocalTitleSuccess): boolean {
  if (!validId(treeId) || !validId(turnId) || !Array.isArray(messageIds)) return false;
  if (messageIds.length < 1 || messageIds.length > EXTERNAL_EVENT_LIMITS.events) return false;
  const ids = new Set(messageIds);
  return ids.size === messageIds.length && [...ids].every(validId);
}

function excerpt(parts: readonly string[]): string | undefined {
  let result = "";
  let remaining = 256;
  for (const part of parts) {
    for (const point of part) {
      if (!remaining) break;
      result += point;
      remaining--;
    }
  }
  return result.trim() ? result : undefined;
}

function firstPrompt(
  events: readonly ConversationEvent[],
  success: LocalTitleSuccess,
): string | undefined {
  const first = events[0];
  const last = events.at(-1);
  if (
    !first?.conversationId ||
    first.type !== "external_user_message" ||
    last?.type !== "external_turn"
  )
    return undefined;
  const { deliverySeq, interrupt, messageId, localAuthority } = first.payload;
  if (
    deliverySeq !== 1 ||
    interrupt !== false ||
    messageId !== success.turnId ||
    !localAuthority ||
    !("modeId" in localAuthority) ||
    !localAuthority.modeId
  )
    return undefined;
  const { state, treeId, turnId, error, code, diagnostic } = last.payload;
  if (
    state !== "ended" ||
    treeId !== success.treeId ||
    turnId !== success.turnId ||
    error !== undefined ||
    code !== undefined ||
    diagnostic !== undefined
  )
    return undefined;
  if (
    !events.every(
      (event, i) =>
        event.seq === i + 1 &&
        event.conversationId === first.conversationId &&
        event.runId === null,
    )
  )
    return undefined;
  return excerpt([first.payload.text]);
}

type Requests = Map<string, EventPayload<"external_request">["options"]>;

export function invalidatesTitle(code: string): boolean {
  return code === "output_limit" || code === "mode_changed" || code === "settings_not_applied";
}

function acceptsMetadata(
  event: ConversationEvent,
  success: LocalTitleSuccess,
  open: Requests,
  seenRequests: Set<string>,
): boolean {
  switch (event.type) {
    case "external_notice": {
      const { code } = event.payload;
      return !invalidatesTitle(code);
    }
    case "external_activity":
      // The mirror inserts this marker when the daily budget dropped events.
      return !event.payload.activityId.startsWith("mirror-paused-");
    case "external_request": {
      const { treeId, turnId, requestId, options } = event.payload;
      if (treeId !== success.treeId || turnId !== success.turnId || seenRequests.has(requestId))
        return false;
      seenRequests.add(requestId);
      open.set(requestId, options);
      return true;
    }
    case "external_request_answered": {
      const { requestId, optionId } = event.payload;
      const option = open.get(requestId)?.find((o) => o.id === optionId);
      return !!option && option.answer?.decision !== "cancel" && open.delete(requestId);
    }
    case "external_request_closed":
      return event.payload.reason === "turn_ended" && open.delete(event.payload.requestId);
    default:
      // Includes a second input, a competing terminal or an unrelated run.
      return false;
  }
}

function firstReply(
  events: readonly ConversationEvent[],
  success: LocalTitleSuccess,
): string | undefined {
  const parts: string[] = [];
  const seen = new Set<string>();
  const open: Requests = new Map();
  const seenRequests = new Set<string>();
  for (let i = 1; i < events.length - 1; i++) {
    const event = events[i];
    if (!event) return undefined;
    if (event.type !== "external_message") {
      if (parts.length && parts.length < success.messageIds.length) return undefined;
      if (!acceptsMetadata(event, success, open, seenRequests)) return undefined;
      continue;
    }
    const { messageId, text, role } = event.payload;
    if (role !== "assistant" || seen.has(messageId)) return undefined;
    seen.add(messageId);
    // Check the complete group even after the prefix fills. A blank row could be the first
    // fragment, and an id ending in "-1" could be an independent reply.
    if (parts.length === success.messageIds.length) continue;
    if (success.messageIds[parts.length] !== messageId) return undefined;
    parts.push(text);
  }
  if (open.size || parts.length !== success.messageIds.length) return undefined;
  return excerpt(parts);
}

/**
 * Supply the complete committed interval from seq 1 through its terminal. The caller verifies
 * eligibility, ownership, admitted tree and success evidence separately. An ended event alone
 * can represent interruption. No current driver supplies this proof.
 */
export function selectLocalTitleInput(
  events: readonly ConversationEvent[],
  success?: LocalTitleSuccess,
): { prompt: string; reply: string } | undefined {
  if (!success || !validLocalTitleSuccess(success)) return undefined;
  const prompt = firstPrompt(events, success);
  if (!prompt) return undefined;
  const reply = firstReply(events, success);
  if (!reply) return undefined;
  return { prompt, reply };
}
