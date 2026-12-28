import type { KernelDb } from "../../../infra/database/kernel-db.js";
import { estimateTokens } from "../../../runtime/context/tokens.js";
import {
  classifierMessage,
  REVIEW_MAX_OUTPUT_TOKENS,
  REVIEW_TRUNCATED_MARKER,
  type ReviewClassifierInput,
  SITE_ACCESS_DETAIL_CHARS,
  SITE_ACCESS_TRUNCATED_MARKER,
} from "./prompts.js";

/* ---------------------------------------------------------------------------------------------- *
 * Bounding the person's messages
 * ---------------------------------------------------------------------------------------------- */

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/** Estimated tokens of `text`, counted as the kernel's `estimateTokens` does. */
function cost(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 4 + (text.length - ascii));
}

/** The longest end of `text` within `budget` estimated tokens, never splitting a surrogate pair. */
function tailToTokens(text: string, budget: number): string {
  const limit = Math.max(0, budget) * 4;
  let quarters = 0;
  let i = text.length;
  for (; i > 0; i--) {
    const c = text.charCodeAt(i - 1);
    const q = c < 128 ? 1 : 4;
    if (quarters + q > limit) break;
    quarters += q;
  }
  // a cut between a surrogate pair drops the lone low surrogate
  if (i > 0 && i < text.length && isHighSurrogate(text.charCodeAt(i - 1))) i++;
  return text.slice(i);
}

/**
 * The newest messages that fit `budget` estimated tokens, in chronological order: whole messages
 * while they fit, then the end of the earliest message that still has room. The classifier's
 * bounded part of its input (spec §5.3: 1,500 tokens by default).
 */
export function boundMessages(texts: readonly string[], budget: number): string {
  if (budget <= 0) return "";
  const kept: string[] = [];
  let left = budget;
  for (let i = texts.length - 1; i >= 0; i--) {
    const text = texts[i]?.trim() ?? "";
    if (text === "") continue;
    const c = cost(text);
    if (c <= left) {
      kept.push(text);
      left -= c;
      continue;
    }
    const tail = tailToTokens(text, left).trim();
    if (tail !== "") kept.push(tail);
    break;
  }
  return kept.reverse().join("\n\n");
}

/** The longest start of `text` within `budget` estimated tokens, never splitting a surrogate pair. */
function headToTokens(text: string, budget: number): string {
  const limit = Math.max(0, budget) * 4;
  let quarters = 0;
  let i = 0;
  for (; i < text.length; i++) {
    const q = text.charCodeAt(i) < 128 ? 1 : 4;
    if (quarters + q > limit) break;
    quarters += q;
  }
  // a cut between a surrogate pair drops the lone high surrogate
  if (i > 0 && i < text.length && isHighSurrogate(text.charCodeAt(i - 1))) i--;
  return text.slice(0, i);
}

/** Tokens kept free of the context window beyond the answer: the estimate is only approximate. */
const headroomTokens = (contextWindow: number): number =>
  Math.max(1024, Math.ceil(contextWindow / 10));

/**
 * The input fitted to the review model's context (the `WebFetch` extraction's approach): the system
 * prompt, the message's fixed parts and the rule hits are always kept; the command (or path) — the
 * one unbounded part — is cut to the rest of the budget, its beginning kept and
 * {@link REVIEW_TRUNCATED_MARKER} appended, so a huge heredoc or base64 blob cannot overflow a
 * small-context model and turn a decidable command into an ask. The person's messages were already
 * bounded by `sandbox.review.messageTokens`; they are cut only if that alone overflows the model.
 */
export function fitReviewInput(
  input: ReviewClassifierInput,
  system: string,
  limits: { contextWindow: number; maxOutputTokens: number },
): ReviewClassifierInput {
  const siteAccess = input.kind === "site-access";
  const marker = siteAccess ? SITE_ACCESS_TRUNCATED_MARKER : REVIEW_TRUNCATED_MARKER;
  let text = input.text;
  if (siteAccess && text.length > SITE_ACCESS_DETAIL_CHARS) {
    const characters = [...text];
    if (characters.length > SITE_ACCESS_DETAIL_CHARS)
      text = characters.slice(0, SITE_ACCESS_DETAIL_CHARS).join("") + marker;
  }
  const fitted = fitReviewText(
    (t, personMessages) => classifierMessage({ ...input, text: t, personMessages }),
    { text, personMessages: input.personMessages },
    system,
    limits,
    marker,
  );
  if (fitted.text === input.text && fitted.personMessages === input.personMessages) return input;
  return { ...input, ...fitted };
}

/**
 * Fits one review message to the review model's context: `build` renders the message from its one
 * unbounded part (`text`) and the person's messages; everything else in it is always kept. When
 * the whole does not fit, `text` keeps its beginning and ends with `marker`; the person's messages
 * are cut (newest end kept) only if they alone overflow the model. Shared by the command review
 * and the tool review.
 */
export function fitReviewText(
  build: (text: string, personMessages: string) => string,
  parts: { text: string; personMessages: string },
  system: string,
  limits: { contextWindow: number; maxOutputTokens: number },
  marker: string,
): { text: string; personMessages: string } {
  const estimate = (text: string, personMessages: string): number =>
    estimateTokens(
      [{ role: "user", content: [{ type: "text", text: build(text, personMessages) }] }],
      [{ text: system, cache: false }],
      [],
    );
  const budget =
    limits.contextWindow -
    Math.min(REVIEW_MAX_OUTPUT_TOKENS, limits.maxOutputTokens) -
    headroomTokens(limits.contextWindow);
  if (estimate(parts.text, parts.personMessages) <= budget) return parts;
  // the fixed part of the message and the person's messages; the unbounded text gets the rest
  let personMessages = parts.personMessages;
  let available = budget - estimate("", personMessages);
  if (available < 0) {
    // a misconfigured message budget alone overflows the model: keep the newest end, half the room
    const fixed = estimate("", "");
    personMessages = tailToTokens(
      parts.personMessages,
      Math.max(0, Math.floor((budget - fixed) / 2)),
    );
    available = budget - estimate("", personMessages);
  }
  const room = Math.max(0, available - cost(marker));
  const text = cost(parts.text) > room ? `${headToTokens(parts.text, room)}${marker}` : parts.text;
  return { text, personMessages };
}

/* ---------------------------------------------------------------------------------------------- *
 * Reading the person's messages
 * ---------------------------------------------------------------------------------------------- */

/** How many of the root conversation's latest person messages are read before bounding the text. */
export const PERSON_MESSAGES_READ = 20;

/**
 * The person's own words of a `user_message` payload: `content[0]` when it is a text block (the
 * typed text, or the rendered skill of an invocation) and the kernel-written lines naming the
 * referenced project files (`payload.projectFiles`, blocks `1 + attachments.length + i`: the
 * person's intent, worded by the kernel). The `@` resources' bodies (`payload.attachments`,
 * blocks `1 .. attachments.length`) are content read from a connector, not the person's
 * instructions, so they are skipped, like images, documents and uploaded files. So are the
 * referenced conversations' blocks (`payload.conversationRefs`, after the project file lines):
 * quoted material, not the person's intent. A message with inline tokens (composer inline tokens
 * spec §3.3) keeps that layout: its placeholders stand in `content[0]`, and its connector mention
 * blocks and `[file: …]` lines come after the referenced conversations, so they are skipped too.
 * An upload-only message has no typed text: its `content[0]` is the first file's `[file: <name>]`
 * line, which is read as its words (a file name, harmless to the verdict).
 */
function textOfUserMessage(payload: unknown): string {
  const p = payload as { content?: unknown; attachments?: unknown; projectFiles?: unknown } | null;
  const content = p?.content;
  if (!Array.isArray(content)) return "";
  const textAt = (i: number): string[] => {
    const b = content[i] as { type?: unknown; text?: unknown } | null | undefined;
    return b !== null && typeof b === "object" && b.type === "text" && typeof b.text === "string"
      ? [b.text]
      : [];
  };
  const resources = Array.isArray(p?.attachments) ? p.attachments.length : 0;
  const projectFiles = Array.isArray(p?.projectFiles) ? p.projectFiles.length : 0;
  const first = 1 + resources;
  return [...textAt(0), ...Array.from({ length: projectFiles }, (_, i) => textAt(first + i)).flat()]
    .join("\n")
    .trim();
}

/**
 * The bounded text of the root conversation's last person messages: each `user_message`'s own
 * words ({@link textOfUserMessage}), never an assistant message or a tool result, newest {@link PERSON_MESSAGES_READ} read and
 * bounded to `budget` estimated tokens (`sandbox.review.messageTokens`). The command review and the
 * tool review read the same messages.
 */
// org-filter: rootConversationId was resolved in its org by the review caller
export async function readPersonMessages(
  db: KernelDb["db"],
  rootConversationId: string,
  budget: number,
): Promise<string> {
  const rows = await db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", rootConversationId)
    .where("type", "=", "user_message")
    .orderBy("seq", "desc")
    .limit(PERSON_MESSAGES_READ)
    .execute();
  return personMessagesText(
    rows.map((r) => r.payload),
    budget,
  );
}

/**
 * The bounded text of person messages read newest first (as {@link readPersonMessages} queries
 * them): put back in conversation order, oldest first, before {@link boundMessages}, which keeps
 * the newest within the budget and which the review prompts present as "oldest first".
 */
export function personMessagesText(
  payloadsNewestFirst: readonly unknown[],
  budget: number,
): string {
  const texts = payloadsNewestFirst
    .map((p) => textOfUserMessage(p))
    .filter((t) => t !== "")
    .reverse();
  return boundMessages(texts, budget);
}
