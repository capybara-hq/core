import { type ConversationEvent, isAbsorbable } from "../../../conversations/events.js";
import type { SummaryEvent } from "./types.js";

/**
 * The user messages a summary re-renders after its text (context compaction spec §4.2, revision
 * 2026-11-15): exactly the ones its `openingSeqs` names, in seq order, decided when the summary was
 * written. A summary without the field (every older log) re-renders nothing. `events` sorted by seq.
 */
export function summaryOpeners(
  events: readonly ConversationEvent[],
  summary: SummaryEvent | null,
): (ConversationEvent & { type: "user_message" })[] {
  const seqs = new Set(summary?.payload.openingSeqs ?? []);
  if (seqs.size === 0) return [];
  return events.filter(
    (e): e is ConversationEvent & { type: "user_message" } =>
      e.type === "user_message" && seqs.has(e.seq),
  );
}

/** Latest `compaction_summary` event by seq, or null if none exists. */
export function latestSummary(events: ConversationEvent[]): SummaryEvent | null {
  let found: SummaryEvent | null = null;
  for (const e of events) {
    if (e.type === "compaction_summary" && (!found || e.seq > found.seq)) found = e;
  }
  return found;
}

/**
 * Whether messages from before the summary was written stay verbatim after it (context compaction
 * spec §4.2.2): a user, assistant or absorbed message logged after the summary's boundary and
 * before the summary itself (the kept tail, or a message logged while the summary call ran). Read
 * only from events older than the summary, so the answer never changes once it is written and the
 * summary's message stays the same from one request to the next. `events` sorted by seq.
 */
export function summaryKeepsTail(
  events: readonly ConversationEvent[],
  summary: SummaryEvent,
): boolean {
  const after = summary.payload.coversUpToSeq;
  return events.some(
    (e) =>
      e.seq > after &&
      e.seq < summary.seq &&
      (isAbsorbable(e) ||
        e.type === "reminder" ||
        e.type === "skill_fork_result" ||
        (e.type === "assistant_message" && e.payload.content.length > 0)),
  );
}

/**
 * The text of the summary's user message (context compaction spec §4.2.2): the summary, then a
 * plain statement that the earlier conversation was compacted into it (maintainer decision
 * 2026-11-28), then what follows it. `openers` is the number of covered opening messages re-rendered
 * right after this text ({@link summaryOpeners}); `keptTail` says whether newer messages kept
 * verbatim follow ({@link summaryKeepsTail}); `method` is the summary's `compaction_summary.method`
 * (idle compaction spec §9.4): an in-context summary was written from the whole conversation up to
 * its boundary, so its tail sentence says only that it covers what came before the kept messages; a
 * transcript one (or one without the field) says it was written without seeing them. With boundary
 * mode `all` an in-context summary normally keeps no tail (only messages logged while it was written
 * follow it). Model-facing English, derived from the log alone.
 */
export function summaryText(
  summary: string,
  framing: { openers: number; keptTail: boolean; method?: "transcript" | "in_context" },
): string {
  const parts: string[] = [
    "The earlier part of this conversation was compacted into the summary above and is no longer shown verbatim.",
  ];
  if (framing.openers > 0) {
    parts.push(
      framing.openers === 1
        ? "The message that opened the current turn follows, shown again verbatim; the summary covers it."
        : "The messages that opened the current turn follow, shown again verbatim; the summary covers them.",
    );
  }
  if (framing.keptTail) {
    const anchor = framing.openers === 0 ? "this summary" : "those";
    parts.push(
      framing.method === "in_context"
        ? `The messages after ${anchor} are the most recent ones in the conversation, kept verbatim. The summary covers what came before them; something it says is still pending may already have happened in them.`
        : `The messages after ${anchor} are the most recent ones in the conversation, kept verbatim. The summary was written without seeing them, so something it says is still pending may already have happened in them.`,
    );
  }
  parts.push("Continue the work from where it left off.");
  return `<conversation_summary>\n${summary}\n</conversation_summary>\n\n${parts.join(" ")}`;
}
