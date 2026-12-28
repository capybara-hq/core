import type { ThreadEntry } from "./process";

/**
 * The thread's ordering invariant (process blocks spec §4, issue #1231): the web thread draws the
 * conversation in log order, except that a `waits` card (the run takes no step meanwhile) stands
 * after its block and `state` entries (pinned cards) are pinned or trail. Concretely, read in
 * display order:
 *
 * - an `event` entry (files, an output card, a handoff, a reveal) comes after the call that made
 *   it (`event-before-call`), and no step of its run logged after its call's step is drawn above
 *   it (`step-above-event`);
 * - an answer or a sub-agent group (a `message` with a step) has no later step of its run drawn
 *   above it (`step-above-message`).
 *
 * A step is a model step (`<runId>:<step>`) of a thinking, a tool row or a message. Entries without
 * a step (narration rows, notices) are not checked. {@link groupProcess} runs the check on every
 * pass outside production ({@link reportThreadOrder}), so everyday use and every test that builds a
 * thread report a misplacement nobody wrote a test for.
 */
export type OrderViolation = {
  rule: "event-before-call" | "step-above-event" | "step-above-message";
  /** The entry drawn out of order and its step. */
  kind: string;
  key: string;
  at: string;
  /** The step drawn above it (`<runId>:<step>`), or its call when the call is missing. */
  above: string;
};

type Step = { runId: string; step: number };
const label = (s: Step) => `${s.runId}:${s.step}`;

type OrderState = {
  callStep: Map<string, Step>;
  groupCalls: Map<string, string[]>;
  highest: Map<string, number>;
  drawn: Set<string>;
  out: OrderViolation[];
};

function collectCallSteps(thread: readonly ThreadEntry[]): {
  callStep: Map<string, Step>;
  groupCalls: Map<string, string[]>;
} {
  const callStep = new Map<string, Step>();
  const groupCalls = new Map<string, string[]>();
  for (const e of thread) {
    if (e.kind !== "process") continue;
    for (const s of e.steps) {
      if (s.kind !== "tools") continue;
      groupCalls.set(
        s.key,
        s.rows.map((r) => r.callId),
      );
      for (const r of s.rows) {
        if (r.step !== undefined) callStep.set(r.callId, r.step);
      }
    }
  }
  return { callStep, groupCalls };
}

function seeStep(highest: Map<string, number>, s: Step | undefined): void {
  if (s === undefined) return;
  if ((highest.get(s.runId) ?? -1) < s.step) highest.set(s.runId, s.step);
}

function checkAt(
  state: OrderState,
  rule: "step-above-event" | "step-above-message",
  kind: string,
  key: string,
  at: Step,
): void {
  const top = state.highest.get(at.runId);
  if (top !== undefined && top > at.step) {
    state.out.push({ rule, kind, key, at: label(at), above: `${at.runId}:${top}` });
  }
}

function checkEvent(state: OrderState, kind: string, key: string, calls: readonly string[]): void {
  let at: Step | undefined;
  for (const c of calls) {
    if (!state.drawn.has(c)) {
      state.out.push({ rule: "event-before-call", kind, key, at: "-", above: c });
      return;
    }
    const s = state.callStep.get(c);
    if (s !== undefined && (at === undefined || s.step > at.step)) at = s;
  }
  if (at !== undefined) checkAt(state, "step-above-event", kind, key, at);
}

function recordProcessSteps(
  state: OrderState,
  entry: Extract<ThreadEntry, { kind: "process" }>,
): void {
  for (const s of entry.steps) {
    if (s.kind === "thinking") {
      seeStep(state.highest, s.step);
    } else if (s.kind === "tools") {
      for (const r of s.rows) {
        seeStep(state.highest, r.step);
        state.drawn.add(r.callId);
      }
    }
  }
}

function checkThreadEntry(state: OrderState, e: ThreadEntry): void {
  switch (e.kind) {
    case "process":
      recordProcessSteps(state, e);
      return;
    case "files": {
      // a group's files (`<group key>:files`): after the group's calls
      const calls = e.key.endsWith(":files")
        ? state.groupCalls.get(e.key.slice(0, -":files".length))
        : undefined;
      if (calls !== undefined) checkEvent(state, e.kind, e.key, calls);
      return;
    }
    case "card":
      if (e.placement === "output" && state.callStep.has(e.callId)) {
        checkEvent(state, e.kind, e.key, [e.callId]);
      }
      return;
    case "pending":
      for (const it of e.items) {
        if (state.callStep.has(it.callId)) checkEvent(state, it.kind, it.key, [it.callId]);
      }
      return;
    case "prose":
      // a run's answer drawn again from its last narration (`:answer`) sums the run up: not checked
      if (e.step !== undefined && !e.key.endsWith(":answer")) {
        checkAt(state, "step-above-message", e.kind, e.key, e.step);
        seeStep(state.highest, e.step);
      }
      return;
    case "subagents":
      if (e.step !== undefined) {
        checkAt(state, "step-above-message", e.kind, e.key, e.step);
        seeStep(state.highest, e.step);
      }
      return;
    default:
      return;
  }
}

/** The violations of the ordering invariant in a thread (empty when it holds). */
export function threadOrderViolations(thread: readonly ThreadEntry[]): OrderViolation[] {
  const { callStep, groupCalls } = collectCallSteps(thread);
  const state: OrderState = {
    callStep,
    groupCalls,
    highest: new Map<string, number>(),
    drawn: new Set<string>(),
    out: [],
  };
  for (const e of thread) checkThreadEntry(state, e);
  return state.out;
}

/**
 * Runs the invariant outside production: a test fails on a misplacement (it throws), a dev build
 * warns in the console with the entry and the steps out of order. Production skips it.
 */
export function reportThreadOrder(thread: readonly ThreadEntry[]): void {
  const env = process.env.NODE_ENV;
  if (env === "production") return;
  const found = threadOrderViolations(thread);
  if (found.length === 0) return;
  const text = found
    .map((v) => `${v.rule}: ${v.kind} ${v.key} (step ${v.at}) below ${v.above}`)
    .join("; ");
  if (env === "test") throw new Error(`thread order: ${text}`);
  console.warn(`[thread order] ${text}`);
}
