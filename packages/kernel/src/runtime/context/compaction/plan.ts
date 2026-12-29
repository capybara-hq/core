import type { ConversationEvent, EventPayload } from "../../../conversations/events.js";
import type { CompactionSettings } from "../../../identity/settings.js";
import { latestSummary } from "../build.js";
import { planningBounds } from "../fit.js";
import { UNKNOWN_RESULT_TEXT } from "../pairing.js";
import { runOutcomeNotes } from "../run-outcome.js";
import { estimateTokens } from "../tokens.js";
import { transcriptLine } from "./transcript.js";

/**
 * Compaction trigger (context compaction spec §4.1): the calibrated estimate reaches the lower of
 * `threshold × window` and the input target `W - O_p - R_p` (the planning bounds,
 * {@link planningBounds}), or it reaches the hard line `estimate + O_p > window`, which fires even
 * when proactive early compaction is turned off (`enabled: false`). `settings.maxOutputTokens` here
 * carries `O`, the request's output cap (§4.1), not the summary cap (§4.8).
 */
export function shouldCompact(
  estimate: number,
  window: number,
  settings: CompactionSettings,
): boolean {
  const { output, target } = planningBounds(
    window,
    settings.maxOutputTokens,
    settings.reserveTokens,
  );
  if (estimate + output > window) return true;
  if (!settings.enabled) return false;
  return estimate >= Math.min(settings.threshold * window, target);
}

/** The user turns since the latest summary (all of them without one): `events` in any order. */
export function turnsSinceSummary(events: readonly ConversationEvent[]): number {
  const floor = latestSummary([...events])?.payload.coversUpToSeq ?? Number.NEGATIVE_INFINITY;
  return events.filter((e) => e.type === "user_message" && e.seq > floor).length;
}

/**
 * The share of the model's context window a manual compaction keeps verbatim at most (context
 * compaction spec §4.7, maintainer decision 2026-11-28).
 */
export const MANUAL_TAIL_SHARE = 0.2;

/**
 * The kept tail's budget of a manual compaction (spec §4.7, maintainer decision 2026-11-28): about
 * {@link MANUAL_TAIL_SHARE} of the model's context window, never more than the tail budget every
 * compaction has (`tailBudget`, the planning target minus the system prompt and tool definitions).
 */
export function manualTailBudget(contextWindow: number, tailBudget: number): number {
  return Math.min(tailBudget, Math.floor(contextWindow * MANUAL_TAIL_SHARE));
}

function chooseBoundary(
  candidate: ConversationEvent[],
  userIdx: number[],
  atPair: boolean[],
  tail: number[],
  settings: CompactionSettings,
  budget: number,
  manual: boolean,
): number {
  if (manual) {
    // every turn before the latest user turn is summarized; without a user message since the
    // last summary the whole range is the (continuing) latest turn
    const boundary = keepToolPairs(atPair, userIdx, userIdx.at(-1) ?? 0);
    if (boundary < candidate.length && (tail[boundary] as number) > budget) {
      return cutInsideTurn(candidate, atPair, tail, boundary, budget);
    }
    return boundary;
  }

  const keep = settings.keepRecentTurns;
  let initial: number;
  if (keep <= 0) initial = candidate.length;
  else if (userIdx.length < keep) initial = 0;
  else initial = userIdx[userIdx.length - keep] as number;
  let boundary = keepToolPairs(atPair, userIdx, initial);

  if (boundary >= candidate.length || (tail[boundary] as number) <= budget) {
    return boundary;
  }

  // size-aware tail: drop earlier kept turns until the rest fits the budget
  for (const start of userIdx) {
    if (start <= boundary) continue;
    boundary = keepToolPairs(atPair, userIdx, start);
    if ((tail[boundary] as number) <= budget) break;
  }
  // the latest user turn alone is over the budget: cut inside it (spec §4.2, revision
  // 2026-11-15)
  if ((tail[boundary] as number) > budget) {
    return cutInsideTurn(candidate, atPair, tail, boundary, budget);
  }
  return boundary;
}

function renderCoveredLines(
  covered: ConversationEvent[],
  notes: ReadonlyMap<number, string>,
): string[] {
  // a covered call has its result in the covered range or none at all (the boundary is a tool-pair
  // boundary): one without a result is shown with the pairing guard's text, as requests showed it
  const answered = new Set<string>();
  for (const e of covered) {
    if (e.type === "tool_result") answered.add(`${e.runId ?? ""}\u0000${e.payload.callId}`);
  }
  const lines: string[] = [];
  for (const e of covered) {
    const line = transcriptLine(e, notes);
    if (line) lines.push(line);
    if (e.type !== "assistant_message") continue;
    for (const b of e.payload.content) {
      if (b.type === "tool_call" && !answered.has(`${e.runId ?? ""}\u0000${b.id}`)) {
        lines.push(`Tool result ${b.name}: ${UNKNOWN_RESULT_TEXT}`);
      }
    }
  }
  return lines;
}

/**
 * The compaction plan: keep the most recent `settings.keepRecentTurns` turns verbatim (a maximum,
 * not a rule) and transcribe everything older that the previous summary does not cover yet (that
 * summary goes first, for the new summary to merge).
 *
 * The kept tail shrinks turn by turn, down to the latest user turn, until its estimated tokens fit
 * `budget` — the input room left after the output cap, the reserve, the system prompt and the tool
 * definitions. When the latest user turn alone does not fit (context compaction spec §4.2, revision
 * 2026-11-15), the boundary moves inside it, to tool-pair boundaries oldest first, until the tail
 * fits or only the latest tool pair (the latest assistant message with tool calls, and what follows
 * it) is left; the summary then covers the turn's user message, which request building shows again
 * right after the summary (build.ts). A latest turn without a tool pair is kept whole (the hard fit
 * guard handles the rest). `coversUpToSeq` is the largest seq before the first kept event. Returns
 * null when there is nothing to summarize.
 *
 * `opts.manual` (a manual compact run, spec §4.7, maintainer decision 2026-11-28) ignores
 * `keepRecentTurns`: the kept tail starts at the latest user turn, and inside it the same cut at
 * tool-pair boundaries keeps only what fits `budget` (the caller passes {@link manualTailBudget}),
 * never less than the latest tool pair.
 */
export function compactionPlan(
  events: ConversationEvent[],
  settings: CompactionSettings,
  budget: number,
  opts: { manual?: boolean } = {},
): { coversUpToSeq: number; transcript: string } | null {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const prev = latestSummary(sorted);
  const floor = prev ? prev.payload.coversUpToSeq : Number.NEGATIVE_INFINITY;
  const candidate = sorted.filter((e) => e.seq > floor && e.type !== "compaction_summary");

  const userIdx: number[] = [];
  candidate.forEach((e, i) => {
    if (e.type === "user_message") userIdx.push(i);
  });
  const atPair = pairBoundaries(candidate);
  // run outcome notes (../run-outcome.ts), read from the whole log: a run's start may be older
  const notes = runOutcomeNotes(sorted);
  const tail = tailTokens(candidate, notes);
  const boundary = chooseBoundary(
    candidate,
    userIdx,
    atPair,
    tail,
    settings,
    budget,
    opts.manual === true,
  );

  const lines = renderCoveredLines(candidate.slice(0, boundary), notes);
  if (lines.length === 0) return null;

  const boundarySeq = candidate[boundary]?.seq ?? Number.POSITIVE_INFINITY;
  let coversUpToSeq = floor;
  for (const e of sorted) if (e.seq < boundarySeq && e.seq > coversUpToSeq) coversUpToSeq = e.seq;

  const parts = prev ? [`[Earlier summary]\n${prev.payload.text}`, ...lines] : lines;
  return { coversUpToSeq, transcript: parts.join("\n\n") };
}

/** Whether a `run_started.trigger` belongs to a run opened by a user/automation message. */
function isMessageRunTrigger(trigger: EventPayload<"run_started">["trigger"]): boolean {
  return (
    trigger === undefined ||
    trigger === "message" ||
    trigger === "schedule" ||
    trigger === "automation_event"
  );
}

/**
 * The user messages that started run `runId`, among those a summary covering up to
 * `coversUpToSeq` covers (context compaction spec §4.2, revision 2026-11-15): recorded in the
 * summary as `openingSeqs` when it is written, so request building re-renders exactly these after
 * the summary text and a request never depends on later events. The opening messages are the user
 * messages the run's first model call absorbed (`absorbedUpToSeq` of that call, or of the request
 * about to be built when the run has made none yet) that no earlier turn answered or absorbed:
 * after the latest assistant message and model call before the run's `run_started`.
 * Several when the person sent several before the first call. None for a run that no message
 * started (a finished background task or a sub-agent's delivery woke it, a manual compact run),
 * and a covered interjection (after the first call) is never one. Sorted by seq.
 */
export function openingSeqs(
  events: readonly ConversationEvent[],
  runId: string,
  coversUpToSeq: number,
  absorbedUpToSeq: number = Number.POSITIVE_INFINITY,
): number[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const start = sorted.findLast((e) => e.type === "run_started" && e.runId === runId);
  if (start?.type !== "run_started") return [];
  if (!isMessageRunTrigger(start.payload.trigger)) return [];
  const first = sorted.find(
    (e) => e.type === "model_call" && e.runId === runId && e.seq > start.seq,
  );
  const upTo =
    first?.type === "model_call"
      ? Math.min(first.payload.request.absorbedUpToSeq, first.seq)
      : absorbedUpToSeq;
  let floor = Number.NEGATIVE_INFINITY;
  for (const e of sorted) {
    if (e.seq >= start.seq) break;
    if (e.type === "assistant_message") floor = Math.max(floor, e.seq);
    else if (e.type === "model_call") {
      floor = Math.max(floor, e.payload.request.absorbedUpToSeq);
    }
  }
  return sorted
    .filter(
      (e) => e.type === "user_message" && e.seq > floor && e.seq <= upTo && e.seq <= coversUpToSeq,
    )
    .map((e) => e.seq);
}

/**
 * The opening messages a manual compaction's summary re-renders (context compaction spec §4.7,
 * maintainer decision 2026-11-28): a compact run is started by no message, so its own run has none;
 * the turn it cuts into is the one the latest run a message started (trigger `message`,
 * `schedule` or `automation_event`) opened, and {@link openingSeqs} of that run decides which of
 * its opening messages the summary covers. None when no such run is in the log.
 */
export function manualOpeningSeqs(
  events: readonly ConversationEvent[],
  coversUpToSeq: number,
  absorbedUpToSeq: number,
): number[] {
  const start = events
    .filter((e) => e.type === "run_started" && isMessageRunTrigger(e.payload.trigger))
    .reduce<ConversationEvent | null>((a, e) => (a === null || e.seq > a.seq ? e : a), null);
  if (start?.runId == null) return [];
  return openingSeqs(events, start.runId, coversUpToSeq, absorbedUpToSeq);
}

/**
 * Estimated input tokens of the kept tail from each index (`out[i]` for the events from `i` on,
 * `out[length]` = 0): the events rendered as the transcript renders them, then estimated with the
 * request estimator.
 */
function tailTokens(candidate: ConversationEvent[], notes: ReadonlyMap<number, string>): number[] {
  const out = new Array<number>(candidate.length + 1).fill(0);
  for (let i = candidate.length - 1; i >= 0; i--) {
    const line = transcriptLine(candidate[i] as ConversationEvent, notes);
    const own = line
      ? estimateTokens([{ role: "user", content: [{ type: "text", text: line }] }], [])
      : 0;
    out[i] = (out[i + 1] as number) + own;
  }
  return out;
}

/**
 * The tool-pair boundaries (`out[j]` for a cut before index `j`, `out[length]` = true): no tool
 * call before `j` has its result at or after `j`. A tool that ran during an interjection
 * (user_message) has the message between its call and its result, so that message is no
 * boundary: cutting there would leave the result without its call, and request building drops such
 * a result. Calls whose result was never written do not count (the pairing guard pads them).
 */
function pairBoundaries(candidate: ConversationEvent[]): boolean[] {
  const key = (runId: string | null, callId: string) => `${runId ?? ""}\u0000${callId}`;
  const resultAt = new Map<string, number>();
  candidate.forEach((e, i) => {
    if (e.type !== "tool_result") return;
    const k = key(e.runId, e.payload.callId);
    if (!resultAt.has(k)) resultAt.set(k, i);
  });
  // open[j] > 0: some call before j has its result at or after j (a difference array)
  const open = new Array<number>(candidate.length + 2).fill(0);
  candidate.forEach((e, i) => {
    if (e.type !== "assistant_message") return;
    for (const b of e.payload.content) {
      if (b.type !== "tool_call") continue;
      const at = resultAt.get(key(e.runId, b.id));
      if (at === undefined || at <= i) continue;
      open[i + 1] = (open[i + 1] as number) + 1;
      open[at + 1] = (open[at + 1] as number) - 1;
    }
  });
  const out: boolean[] = [];
  let depth = 0;
  for (let j = 0; j <= candidate.length; j++) {
    depth += open[j] as number;
    out.push(depth === 0);
  }
  return out;
}

/**
 * A turn boundary that would split a tool call from its result moves back to the latest
 * user_message before it that is a tool-pair boundary (none: 0, nothing of this part is
 * summarised).
 */
function keepToolPairs(atPair: boolean[], userIdx: number[], boundary: number): number {
  if (atPair[boundary]) return boundary;
  for (let k = userIdx.length - 1; k >= 0; k--) {
    const u = userIdx[k] as number;
    if (u < boundary && atPair[u]) return u;
  }
  return 0;
}

/**
 * The cut inside the latest user turn (context compaction spec §4.2, revision 2026-11-15): from
 * `boundary`, the first tool-pair boundary, oldest first, whose tail fits `budget`, never past the
 * latest tool pair (the latest assistant message with tool calls). A turn without a tool pair after
 * `boundary` keeps `boundary`.
 */
function cutInsideTurn(
  candidate: ConversationEvent[],
  atPair: boolean[],
  tail: number[],
  boundary: number,
  budget: number,
): number {
  let limit = -1;
  for (let i = candidate.length - 1; i > boundary && limit < 0; i--) {
    const e = candidate[i] as ConversationEvent;
    if (e.type === "assistant_message" && e.payload.content.some((b) => b.type === "tool_call"))
      limit = i;
  }
  let chosen = boundary;
  for (let j = boundary + 1; j <= limit; j++) {
    if (!atPair[j]) continue;
    chosen = j;
    if ((tail[j] as number) <= budget) break;
  }
  return chosen;
}
