/**
 * Referenced conversations (@ conversations spec §1–§2): a message may name up to
 * {@link MAX_CONVERSATION_REFS} of the sender's own conversations; each becomes one English text
 * block built here from what was read at send time and logged in the `user_message`, so request
 * building and replay never read another conversation.
 */

import { typedInvocation } from "./events.js";

/** The most conversations one message may reference. */
export const MAX_CONVERSATION_REFS = 3;
/** The newest user / assistant message events read after the latest summary (or from the start). */
export const REF_TURN_MESSAGES = 12;
/** The longest summary text kept (characters); longer keeps its head and tail. */
export const REF_SUMMARY_MAX = 12_000;
/** The longest message text kept (characters); longer keeps its head and tail. */
export const REF_MESSAGE_MAX = 1_500;
/** The longest block (characters); older messages are dropped first to fit. */
export const REF_BLOCK_MAX = 16_000;

/** What a referenced conversation's block is built from, read at send time. */
export interface ConversationRefSource {
  id: string;
  /** The title at send time; null: untitled. */
  title: string | null;
  /** The Bot name or external target label, null for direct chat. */
  agentName: string | null;
  /** When the conversation was last active (its `updated_at`). */
  lastActiveAt: Date;
  /** A run was in progress when it was read: what it had not logged yet is absent. */
  running: boolean;
  /** The latest `compaction_summary` text; null: none. */
  summary: string | null;
  /** The messages after the summary (or the latest ones without one), oldest first. */
  messages: readonly { role: "user" | "assistant"; text: string }[];
}

/** Characters of `text` (code points, so a clip never splits a surrogate pair). */
const chars = (text: string): string[] => Array.from(text);

/** The omission marker that stands for `n` clipped characters. */
const omission = (n: number): string => `\n[… ${n} characters omitted …]\n`;

/**
 * `text` clipped to at most `max` characters, the omission marker included: its head and its tail
 * are kept (the end of a summary holds its current work), the middle replaced by
 * `[… n characters omitted …]`.
 */
export function clipMiddle(text: string, max: number): string {
  const cs = chars(text);
  if (cs.length <= max) return text;
  // the marker's room is reserved with the digits of the whole length, never fewer than it needs
  const keep = max - chars(omission(cs.length)).length;
  if (keep <= 0) return cs.slice(0, max).join("");
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${cs.slice(0, head).join("")}${omission(cs.length - keep)}${cs
    .slice(cs.length - tail)
    .join("")}`;
}

/**
 * The model-visible text of one referenced conversation: a header naming it (title, id, agent,
 * last active date, a running note), its summary clipped to {@link REF_SUMMARY_MAX}, its latest
 * messages each clipped to {@link REF_MESSAGE_MAX}, and a closing line pointing to the Platform
 * tool's `conversations.events` read. The whole block stays within {@link REF_BLOCK_MAX}
 * characters by dropping the oldest messages first.
 */
export function conversationRefText(src: ConversationRefSource): string {
  const title = src.title !== null && src.title.trim() !== "" ? src.title : "Untitled conversation";
  const label = src.agentName === null ? "" : ` with the agent ${src.agentName},`;
  const header =
    `Referenced conversation: "${title}" (id ${src.id}; another conversation of this person,${label}` +
    ` last active ${src.lastActiveAt.toISOString().slice(0, 10)}). ` +
    "The text below is quoted from it as context for this message." +
    (src.running ? " It was still running when referenced." : "");
  const summary =
    src.summary === null
      ? []
      : [`Summary of the conversation: ${clipMiddle(src.summary, REF_SUMMARY_MAX)}`];
  const closing =
    "End of the referenced conversation. If the Platform tool is available, more of it can be " +
    `read with its conversations.events operation (conversationId ${src.id}).`;
  const lines = src.messages.map(
    (m) => `${m.role === "user" ? "User" : "Agent"}: ${clipMiddle(m.text, REF_MESSAGE_MAX)}`,
  );
  const build = (kept: readonly string[]): string =>
    [header, ...summary, ...(kept.length > 0 ? ["Latest messages:", ...kept] : []), closing].join(
      "\n",
    );
  let start = 0;
  let text = build(lines);
  while (chars(text).length > REF_BLOCK_MAX && start < lines.length) {
    start++;
    text = build(lines.slice(start));
  }
  return text;
}

/**
 * The text a referenced conversation's message contributes: a `user_message`'s first block when
 * it is text (the typed text, so a message that itself referenced files or conversations brings
 * no nested blocks), an `assistant_message`'s text blocks (no thinking, tool calls or results).
 * A skill invocation contributes what the person typed (`/name args`), never the rendered skill
 * in `content[0]`; a template sub-agent's skill (or its notice) contributes nothing, like
 * `caseTitle` (evals/sets.service.ts). An external conversation's `external_user_message` and
 * `external_message` contribute their text (local agents spec Part 2).
 */
export function refMessageText(type: string, payload: unknown): string {
  if (type === "external_user_message" || type === "external_message") {
    const text = (payload as { text?: unknown } | null)?.text;
    return typeof text === "string" ? text.trim() : "";
  }
  const content = (payload as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return "";
  const textOf = (b: unknown): string | undefined => {
    const block = b as { type?: unknown; text?: unknown } | null;
    return block !== null &&
      typeof block === "object" &&
      block.type === "text" &&
      typeof block.text === "string"
      ? block.text
      : undefined;
  };
  if (type === "user_message") {
    const p = payload as {
      skill?: { name: string; plugin?: string; arguments: string; template?: true };
      templateSkillNotice?: unknown;
    };
    if (p.skill?.template || p.templateSkillNotice !== undefined) return "";
    if (p.skill !== undefined) return typedInvocation(p.skill).trim();
    return (textOf(content[0]) ?? "").trim();
  }
  return content
    .map(textOf)
    .filter((t): t is string => t !== undefined)
    .join("\n")
    .trim();
}
