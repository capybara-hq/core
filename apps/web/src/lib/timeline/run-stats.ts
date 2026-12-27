import type { ConversationEvent, ModelRef } from "../conversations";
import { PersonWaits } from "../person-waits";
import { TERMINAL } from "./helpers";
import type { TimelineDraft } from "./types";

/** Events of a run that are its output (what replaces the working line, spec §2.2). */
const OUTPUT = new Set<ConversationEvent["type"]>([
  "assistant_message",
  "tool_call_started",
  "approval_requested",
  "question_asked",
  "connection_required",
  "subagent_dispatched",
  "subagent_started",
]);

/** How long a message this tab sent waits for its run before the page stops expecting one. */
export const AWAIT_RUN_MS = 60_000;

/** Whether `runId` is a compact run the idle job started (its `run_started.compactOrigin`). */
export function isIdleCompactRun(events: readonly ConversationEvent[], runId: string | undefined) {
  if (runId === undefined) return false;
  return events.some(
    (e) => e.runId === runId && e.type === "run_started" && e.payload.compactOrigin === "idle",
  );
}

/**
 * The newest user message this tab sent (`sentHere`: its `clientMessageId`s and this tab's send
 * times) that no run took up yet: no run started after it, no run failed or stopped after it, and
 * no finished run consumed it. Null when there is none: the conversation is idle (or the kernel
 * could not deliver it).
 */
export function awaitedMessage(
  events: readonly ConversationEvent[],
  sentHere: ReadonlyMap<string, number>,
): ConversationEvent | null {
  let u: ConversationEvent | null = null;
  for (const e of events) {
    if (e.type === "user_message") {
      const id = e.payload.clientMessageId;
      u = id !== undefined && sentHere.has(id) ? e : null;
    } else if (u !== null) {
      if (e.type === "run_started" || e.type === "run_failed" || e.type === "run_aborted") u = null;
      else if (e.type === "run_finished" && e.payload.consumedUpToSeq >= u.seq) u = null;
    }
  }
  return u;
}

/**
 * A message this tab sent waits for its run ({@link awaitedMessage}), unless no run is coming:
 * {@link AWAIT_RUN_MS} passed since this tab sent it without a `run_started` (a backstop: the page
 * then follows the log alone). Both times are this tab's clock (`now` and the send time in
 * `sentHere`).
 */
export function awaitingRun(
  events: readonly ConversationEvent[],
  sentHere: ReadonlyMap<string, number>,
  now: number,
): boolean {
  const u = awaitedMessage(events, sentHere);
  if (u?.type !== "user_message" || u.payload.clientMessageId === undefined) return false;
  const sentAt = sentHere.get(u.payload.clientMessageId);
  return sentAt !== undefined && now - sentAt <= AWAIT_RUN_MS;
}

/** The run in progress per the log (started, not ended), or null. */
function activeRun(events: readonly ConversationEvent[]): { runId: string; seq: number } | null {
  let run: { runId: string; seq: number } | null = null;
  for (const e of events) {
    if (e.type === "run_started" && e.runId !== null) run = { runId: e.runId, seq: e.seq };
    else if (run !== null && TERMINAL.has(e.type) && e.runId === run.runId) run = null;
  }
  return run;
}

/**
 * The composer's hint while the run in progress waits for a person (reply while a question is
 * pending, spec §11.1): `"skip"` when a question of this conversation's run is pending and
 * `viewerId` started the run (`run_started.triggerAccountId`), so a message skips it; `"hold"` when
 * it waits otherwise (approvals only, or the viewer did not start it), so a message is taken in once
 * the wait ends; null when no run waits. A sub-agent's question (`subagent_waiting`) is not this
 * run's: a root message never skips it, so it never makes this `"skip"`.
 */
export function composerWait(
  events: readonly ConversationEvent[],
  viewerId: string,
): "skip" | "hold" | null {
  let run: string | null = null;
  let starter: string | undefined;
  const waits = new PersonWaits();
  const questions = new Set<string>();
  for (const e of events) {
    if (e.type === "run_started" && e.runId !== null) {
      run = e.runId;
      starter = e.payload.triggerAccountId;
      waits.clear();
      questions.clear();
      continue;
    }
    if (run === null || e.runId !== run) continue;
    if (TERMINAL.has(e.type)) {
      run = null;
      waits.clear();
      questions.clear();
      continue;
    }
    waits.apply(e);
    if (e.type === "question_asked") questions.add(e.payload.questionId);
    else if (e.type === "question_answered") questions.delete(e.payload.questionId);
  }
  if (run === null || !waits.waiting) return null;
  return questions.size > 0 && starter !== undefined && starter === viewerId ? "skip" : "hold";
}

/**
 * Whether the working line shows (conversation send spec §2.2, review fix 1): never while the run
 * waits for a person (the card is the output); else when this view has a pending send, when the
 * run in progress has no output since it started or since its last settled tool result (and no
 * call the run logged is still without its result: pending, waiting or running), or when a message
 * this tab sent waits for its run ({@link awaitingRun}). An idle conversation, one whose message
 * the kernel could not deliver, and a child conversation that is not running show none.
 */
export function workingLineVisible(
  events: readonly ConversationEvent[],
  drafts: readonly TimelineDraft[],
  s: {
    waiting: boolean;
    pending: number;
    sentHere: ReadonlyMap<string, number>;
    now: number;
  },
): boolean {
  if (s.waiting) return false;
  if (s.pending > 0) return true;
  const run = activeRun(events);
  if (run === null) return awaitingRun(events, s.sentHere, s.now);
  if (
    drafts.some(
      (d) => d.runId === run.runId && (d.text !== "" || d.thinking !== "" || d.tools.length > 0),
    )
  )
    return false;
  const open = new Set<string>();
  let output = false;
  for (const e of events) {
    if (e.seq <= run.seq || e.runId !== run.runId) continue;
    if (e.type === "tool_result") {
      open.delete(e.payload.callId);
      output = false;
    } else if (OUTPUT.has(e.type)) {
      output = true;
      if (e.type === "tool_call_started") open.add(e.payload.callId);
      // A call is live from the step that logs it until its result, not only once it starts:
      // a parallel sibling still queued behind an approval or the command review has no
      // `tool_call_started` yet, and an earlier sibling's result must not end the step.
      else if (e.type === "assistant_message")
        for (const b of e.payload.content) if (b.type === "tool_call") open.add(b.id);
    }
  }
  return open.size === 0 && !output;
}

/** Turns, elapsed time and the running state for the properties panel's Turns row. */
export interface RunStats {
  /** `run_started` count. */
  turns: number;
  /** The run going now (between its `run_started` and its terminal event), else null. */
  runId: string | null;
  /** Start of the current or last run (ms), or null. */
  startedAt: number | null;
  /** End of the last run (ms); null while one is active. */
  endedAt: number | null;
  /** How the last run ended (null while active or before any run). */
  last: "finished" | "failed" | "aborted" | null;
  /**
   * The current or last run's working time up to {@link resumedAt} (ms): its span without the
   * time it waited for a person (an approval, a question), which is not working.
   */
  workedMs: number;
  /**
   * When the current run last started working (ms): its start, or the end of its last wait. Null
   * while it waits for a person, after it ended and before any run, so nothing ticks then.
   */
  resumedAt: number | null;
  /** What the current run waits for while it waits for a person, else null. */
  waitingFor: "approval" | "input" | null;
}

/** The running time the Turns row shows: worked time, plus the open working stretch. */
export function workedMsAt(s: RunStats, now: number): number | null {
  if (s.startedAt === null) return null;
  return s.workedMs + (s.resumedAt === null ? 0 : now - s.resumedAt);
}

/**
 * One run's working time: from its start to its end without its waits for a person (an approval,
 * a question; {@link PersonWaits}). The Turns row's elapsed time and the run row's duration both
 * read it, so the two agree.
 */
export class RunClock {
  /** Working time before {@link resumedAt}. */
  workedMs = 0;
  /** When the run last started working; null while it waits and after it ended. */
  resumedAt: number | null;
  private readonly waits = new PersonWaits();

  /** What it waits for while it waits for a person, else null. */
  get waitingFor(): "approval" | "input" | null {
    return this.waits.kind;
  }

  constructor(at: number) {
    this.resumedAt = at;
  }

  /** A repeated `run_started` of the same run (a resumed run writes none, but be safe). */
  restart(at: number): void {
    if (!this.waits.waiting) this.resumedAt ??= at;
  }

  /** An event of the run: a wait starts or its last open wait ends. */
  apply(e: ConversationEvent, at: number): void {
    const change = this.waits.apply(e);
    if (change === "start") {
      if (this.resumedAt !== null) this.workedMs += at - this.resumedAt;
      this.resumedAt = null;
    } else if (change === "end") {
      this.resumedAt = at;
    }
  }

  /** The run's terminal event. */
  end(at: number): void {
    if (this.resumedAt !== null) this.workedMs += at - this.resumedAt;
    this.resumedAt = null;
    this.waits.clear();
  }
}

function terminalStatus(type: ConversationEvent["type"]): NonNullable<RunStats["last"]> {
  if (type === "run_finished") return "finished";
  if (type === "run_failed") return "failed";
  return "aborted";
}

export function runStats(events: readonly ConversationEvent[]): RunStats {
  let turns = 0;
  let startedAt: number | null = null;
  let endedAt: number | null = null;
  let last: RunStats["last"] = null;
  let active: string | null = null;
  let clock: RunClock | null = null;
  for (const e of events) {
    const at = Date.parse(e.createdAt);
    if (e.type === "run_started") {
      // A resumed run writes no second run_started; a new runId is a new turn.
      if (e.runId !== active || clock === null) {
        turns += 1;
        clock = new RunClock(at);
      } else clock.restart(at);
      active = e.runId;
      startedAt = at;
      endedAt = null;
      last = null;
    } else if (e.runId === null || e.runId !== active) {
    } else if (TERMINAL.has(e.type)) {
      clock?.end(at);
      endedAt = at;
      last = terminalStatus(e.type);
      active = null;
    } else {
      clock?.apply(e, at);
    }
  }
  return {
    turns,
    runId: active,
    startedAt,
    endedAt,
    last,
    workedMs: Math.max(0, clock?.workedMs ?? 0),
    resumedAt: clock?.resumedAt ?? null,
    waitingFor: active === null ? null : (clock?.waitingFor ?? null),
  };
}

/** The latest model the conversation used: the last model_call, else the last run_started. */
export function latestModel(events: readonly ConversationEvent[]): ModelRef | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as ConversationEvent;
    if (e.type === "model_call") return { provider: e.payload.provider, model: e.payload.model };
    if (e.type === "run_started") return e.payload.model;
  }
  return null;
}

type Usage = Extract<ConversationEvent, { type: "usage" }>["payload"];

/**
 * The context the agent works with: the latest step call's usage (no purpose). Compaction measures
 * the old history, a title call a short excerpt and a `web_fetch` call one fetched page, so none
 * counts.
 */
export function latestUsage(events: readonly ConversationEvent[]): Usage | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as ConversationEvent;
    if (e.type === "usage" && e.payload.purpose === undefined) return e.payload;
  }
  return null;
}

/** Tokens in the context of a usage: input (cached or not) plus output. */
export const usedTokens = (u: Usage): number =>
  u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens;
