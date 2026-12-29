import type { ConversationEvent } from "../../../conversations/events.js";
import { textTokens } from "./prompt.js";

/** The shortest accepted summary: 200 characters or 5% of the transcript, whichever is smaller. */
const MIN_SUMMARY_CHARS = 200;
const MIN_SUMMARY_RATIO = 0.05;

/**
 * The text to store as the compaction summary (context compaction spec §4.2.1): the `<summary>`
 * block when the model returned one, since the `<analysis>` scratchpad must never be sent in a
 * later request; otherwise the answer with any `<analysis>` block and any dangling `<summary>` tag
 * removed (a truncated response may have been cut off after the opening tag). A closed `<summary>`
 * that ends the answer also wins over an unclosed `<analysis>`. Trimmed; an empty result fails the
 * attempt.
 */
export function extractSummary(text: string): string {
  // Strip scratchpads before looking for a summary: a truncated analysis can itself contain
  // summary-shaped draft text. An unclosed analysis consumes the rest of the response.
  const answer = text.replace(/<analysis>[\s\S]*?(?:<\/analysis>|$)/gi, "");
  const block = /<summary>([\s\S]*?)<\/summary>/i.exec(answer);
  if (block) return (block[1] ?? "").trim();
  // An unclosed analysis swallowed the rest, but a closed summary that ends the answer is the
  // model's final text, not a draft: it wins. A cut-off answer (stop reason max_tokens) never
  // reaches this function (the compaction loop retries it first); the summary must also end the
  // text, and the last opening tag is used so an earlier draft summary is skipped.
  const ending = /<summary>((?:(?!<summary>)[\s\S])*?)<\/summary>\s*$/i.exec(text);
  if (ending) return (ending[1] ?? "").trim();
  return answer.replace(/<\/?summary>/gi, "").trim();
}

/**
 * What a compaction saved (context compaction spec §4.9): the estimated transcript input minus the
 * stored summary output. Floored at zero — a summary at least as long as the transcript saved no
 * tokens, and `savedTokens` is a non-negative count — so the UI can render it as "saved N".
 */
export function summarySavedTokens(transcript: string, summary: string): number {
  return Math.max(0, textTokens(transcript) - textTokens(summary));
}

/** A summary of at least min(200, 5% of the transcript) characters is accepted; shorter fails. */
export function acceptSummary(text: string, transcript: string): boolean {
  const min = Math.min(MIN_SUMMARY_CHARS, transcript.length * MIN_SUMMARY_RATIO);
  return text.trim().length >= min;
}

/**
 * Backoff after a compaction failure: returns true (skip compaction this turn) when fewer than 2^n
 * new user turns have occurred since the latest `compaction_failed` (attempt = n). Returns false
 * if a summary succeeded since then or if compaction has never failed.
 */
export function compactionBackoff(events: ConversationEvent[]): boolean {
  let failure: { seq: number; attempt: number } | null = null;
  for (const e of events) {
    if (e.type === "compaction_failed" && (!failure || e.seq > failure.seq)) {
      failure = { seq: e.seq, attempt: e.payload.attempt };
    }
  }
  if (!failure) return false;
  let turns = 0;
  for (const e of events) {
    if (e.seq <= failure.seq) continue;
    if (e.type === "compaction_summary") return false;
    if (e.type === "user_message") turns++;
  }
  return turns < 2 ** failure.attempt;
}
