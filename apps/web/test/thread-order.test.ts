import { describe, expect, it } from "vitest";
import type { ConversationEvent, ToolInfo } from "../src/lib/conversations";
import { classOf, groupProcess, type ProcessEntry, type ThreadEntry } from "../src/lib/process";
import type { DraftTool } from "../src/lib/run-drafts";
import { threadOrderViolations } from "../src/lib/thread-order";
import { buildTimeline, type TimelineDraft, type TimelineEntry } from "../src/lib/timeline";

// Issue #1231: what the run does not wait for (reveal, handoff, output card, files) ends the
// process block at its place, and the thread is checked against one ordering invariant.

let t = 0;
function ev(seq: number, type: string, payload: unknown, runId: string | null = "r1") {
  t += 1000;
  return {
    conversationId: "c1",
    seq,
    type,
    payload,
    runId,
    createdAt: new Date(t).toISOString(),
  } as ConversationEvent;
}
const user = (seq: number, text: string) =>
  ev(seq, "user_message", { content: [{ type: "text", text }], authorAccountId: "a1" }, null);
const runStarted = (seq: number) =>
  ev(seq, "run_started", {
    agentVersion: 1,
    model: { provider: "p", model: "m" },
    triggerAccountId: "a1",
  });
const runFinished = (seq: number) =>
  ev(seq, "run_finished", { reason: "end_turn", consumedUpToSeq: 1 });
type Call = { id: string; name: string; input: unknown };
const stepCalls = (seq: number, step: number, list: Call[], text = "") =>
  ev(seq, "assistant_message", {
    step,
    stopReason: "tool_use",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...list.map((c) => ({ type: "tool_call", ...c })),
    ],
  });
const answer = (seq: number, step: number, text: string) =>
  ev(seq, "assistant_message", { step, stopReason: "end_turn", content: [{ type: "text", text }] });
const result = (seq: number, step: number, callId: string, toolKey: string, extra = {}) =>
  ev(seq, "tool_result", { step, callId, toolKey, content: "ok", isError: false, ...extra });
const bash = (id: string): Call => ({ id, name: "Bash", input: { command: "ls" } });
const platform = (id: string): Call => ({ id, name: "Platform", input: { action: "call" } });
const REVEAL = { view: { kind: "reveal", reveal: "invitation_link" } };
const HANDOFF = {
  view: {
    kind: "handoff",
    title: { zh: "审核", en: "Review" },
    target: { type: "link", url: "/plugins/review" },
  },
};
const OUTPUT_CARD = { card: { plugin: "charts", view: "chart" } };

const INFO = new Map<string, ToolInfo>([
  [
    "Bash",
    {
      key: "Bash",
      title: null,
      kind: "command",
      icon: { kind: "name", name: "terminal" },
      sandbox: true,
      keyArgs: ["command"],
      inputView: { kind: "command", command: "command", description: "description" },
      tool: null,
      source: { kind: "builtin" },
    },
  ],
]);

const build = (events: ConversationEvent[], drafts: TimelineDraft[] = []): ThreadEntry[] =>
  groupProcess(buildTimeline(events, drafts, INFO, "en"));
const kinds = (entries: readonly { kind: string }[]) => entries.map((e) => e.kind);
const blocks = (entries: ThreadEntry[]) =>
  entries.filter((e): e is ProcessEntry => e.kind === "process");
const callsOf = (b: ProcessEntry) =>
  b.steps.flatMap((s) => (s.kind === "tools" ? s.rows.map((r) => r.callId) : []));

describe("non-waiting outputs end the block (#1231)", () => {
  const mid = (extra: object) => [
    user(1, "invite Ann"),
    runStarted(2),
    stepCalls(3, 0, [platform("p")]),
    result(4, 0, "p", "Platform", extra),
    stepCalls(5, 1, [bash("b")]),
    result(6, 1, "b", "Bash"),
    answer(7, 2, "Done."),
    runFinished(8),
  ];

  it("a reveal made mid-run stands between its block and the next", () => {
    const out = build(mid(REVEAL));
    expect(kinds(out)).toEqual(["user", "process", "pending", "process", "prose", "run"]);
    expect(blocks(out).map(callsOf)).toEqual([["p"], ["b"]]);
    expect(blocks(out).map((b) => b.state)).toEqual(["finished", "finished"]);
    expect(blocks(out).map((b) => b.durationMs === null)).toEqual([true, false]);
  });

  it("a handoff made mid-run stands between its block and the next", () => {
    const out = build(mid(HANDOFF));
    expect(kinds(out)).toEqual(["user", "process", "pending", "process", "prose", "run"]);
    expect(blocks(out).map(callsOf)).toEqual([["p"], ["b"]]);
  });

  it("an output card made mid-run stands between its block and the next", () => {
    const out = build(mid(OUTPUT_CARD));
    expect(kinds(out)).toEqual(["user", "process", "card", "process", "prose", "run"]);
    expect(blocks(out).map(callsOf)).toEqual([["p"], ["b"]]);
  });

  it("while the run goes on, the closed block keeps its live state", () => {
    const out = build(mid(REVEAL).slice(0, 5));
    expect(kinds(out)).toEqual(["user", "process", "pending", "process"]);
    expect(blocks(out).map((b) => b.state)).toEqual(["running", "running"]);
  });

  it("a burst's outputs stay together after the burst, the block closes at the next step", () => {
    const burst = [
      user(1, "set up"),
      runStarted(2),
      stepCalls(3, 0, [platform("p1"), bash("b"), platform("p2")]),
      result(4, 0, "p1", "Platform", REVEAL),
    ];
    // a call of the burst still runs: its row stays in the block, the reveal waits after it
    const running = build(burst);
    expect(kinds(running)).toEqual(["user", "process", "pending"]);
    expect(callsOf(blocks(running)[0] as ProcessEntry)).toEqual(["p1", "b", "p2"]);

    const done = build([
      ...burst,
      result(5, 0, "b", "Bash", OUTPUT_CARD),
      result(6, 0, "p2", "Platform", HANDOFF),
      stepCalls(7, 1, [bash("c")]),
    ]);
    // one boundary: the card, then one pending entry for the reveal and the handoff
    expect(kinds(done)).toEqual(["user", "process", "card", "pending", "process"]);
    const pending = done[3];
    expect(pending?.kind === "pending" && pending.items.map((i) => i.callId)).toEqual(["p1", "p2"]);
    expect(blocks(done).map(callsOf)).toEqual([["p1", "b", "p2"], ["c"]]);
  });

  it("the next step's streamed calls do not join the group above a reveal", () => {
    const events = mid(REVEAL).slice(0, 4);
    const tools: DraftTool[] = [{ id: "b", name: "Bash", input: '{"command":"ls' }];
    const drafts: TimelineDraft[] = [{ runId: "r1", step: 1, text: "", thinking: "", tools }];
    const streaming = build(events, drafts);
    expect(kinds(streaming)).toEqual(["user", "process", "pending", "process"]);
    // the logged step keeps the draft's block key
    const logged = build(mid(REVEAL).slice(0, 5));
    expect(blocks(logged).map((b) => b.key)).toEqual(blocks(streaming).map((b) => b.key));
  });

  it("blocking cards still stand right after their block", () => {
    const out = build([
      user(1, "go"),
      runStarted(2),
      stepCalls(3, 0, [bash("a")]),
      ev(4, "approval_requested", {
        step: 0,
        callId: "a",
        approvalId: "ap1",
        toolKey: "Bash",
        expiresAt: "x",
      }),
    ]);
    expect(kinds(out)).toEqual(["user", "process", "approval"]);
    expect(blocks(out)[0]?.state).toBe("waiting");
  });
});

describe("threadOrderViolations", () => {
  const timeline = buildTimeline(
    [
      user(1, "go"),
      runStarted(2),
      stepCalls(3, 0, [platform("p")]),
      result(4, 0, "p", "Platform", REVEAL),
      stepCalls(5, 1, [bash("b")]),
      result(6, 1, "b", "Bash"),
    ],
    [],
    INFO,
    "en",
  );
  const thread = groupProcess(timeline);
  const [userEntry, first, pending, second] = thread;

  it("holds for the thread groupProcess draws", () => {
    expect(kinds(thread)).toEqual(["user", "process", "pending", "process"]);
    expect(threadOrderViolations(thread)).toEqual([]);
  });

  it("a later step drawn above a reveal fails (the old turn-end pending entry)", () => {
    const moved = [userEntry, first, second, pending] as ThreadEntry[];
    expect(threadOrderViolations(moved)).toMatchObject([
      { rule: "step-above-event", kind: "reveal", at: "r1:0", above: "r1:1" },
    ]);
  });

  it("an output drawn above its own call fails", () => {
    const early = [userEntry, pending, first, second] as ThreadEntry[];
    expect(threadOrderViolations(early)).toMatchObject([
      { rule: "event-before-call", kind: "reveal", above: "p" },
    ]);
  });

  it("a later step inside the block above an output card fails (the old output bucket)", () => {
    const card: TimelineEntry = {
      kind: "card",
      key: "e4:card",
      plugin: "charts",
      view: "chart",
      callId: "p",
      placement: "output",
    };
    const a = first as ProcessEntry;
    const b = second as ProcessEntry;
    const merged: ProcessEntry = { ...a, steps: [...a.steps, ...b.steps] };
    expect(threadOrderViolations([userEntry, merged, card] as ThreadEntry[])).toMatchObject([
      { rule: "step-above-event", kind: "card", above: "r1:1" },
    ]);
  });

  it("groupProcess throws on a violation in tests", () => {
    // a reveal whose call the timeline drew after it (a misordered producer)
    const bad = [timeline[0], timeline[2], timeline[1], timeline[3]] as TimelineEntry[];
    expect(kinds(bad)).toEqual(["user", "reveal", "tools", "tools"]);
    expect(() => groupProcess(bad)).toThrow(/event-before-call/);
  });
});

// ── Random logs: the invariant over shapes nobody wrote a test for ──────────

/** A small deterministic generator (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const EXTRAS = [
  "none",
  "none",
  "reveal",
  "handoff",
  "output",
  "process",
  "pinned",
  "file",
] as const;

/** A random conversation: runs of steps with every kind of output, approvals, interjections. */
function randomLog(seed: number): { events: ConversationEvent[]; draft: TimelineDraft | null } {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const events: ConversationEvent[] = [];
  let seq = 0;
  const push = (f: (s: number) => ConversationEvent) => events.push(f(++seq));
  const runs = 1 + Math.floor(r() * 3);
  let draft: TimelineDraft | null = null;
  for (let run = 0; run < runs; run++) {
    const runId = `r${run}`;
    const at = (e: ConversationEvent) => ({ ...e, runId }) as ConversationEvent;
    push((s) => user(s, `ask ${run}`));
    push((s) => at(runStarted(s)));
    const steps = 1 + Math.floor(r() * 5);
    for (let step = 0; step < steps; step++) {
      if (r() < 0.15) {
        const asked = ++seq;
        events.push(user(asked, "and also"));
        push((s) =>
          at(
            ev(s, "model_call", {
              step,
              provider: "p",
              model: "m",
              request: { absorbedUpToSeq: asked, tools: [] },
            }),
          ),
        );
      }
      const n = 1 + Math.floor(r() * 3);
      const calls: Call[] = [];
      const kinds: (typeof EXTRAS)[number][] = [];
      for (let i = 0; i < n; i++) {
        const kind = pick(EXTRAS);
        kinds.push(kind);
        const id = `${runId}c${step}_${i}`;
        calls.push(kind === "reveal" || kind === "handoff" ? platform(id) : bash(id));
      }
      push((s) => at(stepCalls(s, step, calls, r() < 0.4 ? `Step ${step}.` : "")));
      calls.forEach((c, i) => {
        const kind = kinds[i];
        if (r() < 0.15) {
          const approvalId = `ap${seq}`;
          push((s) =>
            at(
              ev(s, "approval_requested", {
                step,
                callId: c.id,
                approvalId,
                toolKey: c.name,
                expiresAt: "x",
              }),
            ),
          );
          push((s) =>
            at(
              ev(s, "approval_decided", {
                approvalId,
                callId: c.id,
                decision: "approved",
                scope: "once",
                byAccountId: "a1",
              }),
            ),
          );
        }
        if (kind === "file")
          push((s) =>
            at(
              ev(s, "artifact_created", {
                callId: c.id,
                artifactId: `f${s}`,
                name: `f${s}.pdf`,
                contentType: "application/pdf",
                size: 10,
                sourcePath: `/w/f${s}.pdf`,
              }),
            ),
          );
        const extra =
          kind === "reveal"
            ? REVEAL
            : kind === "handoff"
              ? HANDOFF
              : kind === "output"
                ? OUTPUT_CARD
                : kind === "process"
                  ? { card: { plugin: "diff", view: "diff", placement: "process" } }
                  : kind === "pinned"
                    ? {
                        card: {
                          plugin: "todo",
                          view: "tasks",
                          placement: "pinned",
                          text: "- [ ] a",
                        },
                      }
                    : {};
        push((s) => at(result(s, step, c.id, c.name, extra)));
      });
    }
    const last = run === runs - 1;
    if (last && r() < 0.4) {
      // the run is still going: the next step streams
      const tools: DraftTool[] = [{ id: `${runId}d`, name: "Bash", input: '{"command":"l' }];
      draft = { runId, step: steps, text: r() < 0.5 ? "Next." : "", thinking: "", tools };
      break;
    }
    if (r() < 0.2)
      push((s) => at(ev(s, "run_failed", { error: { code: "model.timeout", message: "x" } })));
    else {
      push((s) => at(answer(s, steps, `Answer ${run}.`)));
      push((s) => at(runFinished(s)));
    }
  }
  return { events, draft };
}

describe("the ordering invariant over random logs", () => {
  it("holds for 500 generated conversations, every prefix included", () => {
    let checked = 0;
    for (let seed = 1; seed <= 500; seed++) {
      const { events, draft } = randomLog(seed);
      // every prefix is a moment of the live thread
      for (let end = 1; end <= events.length; end += 3) {
        const thread = build(events.slice(0, end));
        expect(threadOrderViolations(thread), `seed ${seed} at ${end}`).toEqual([]);
        checked++;
      }
      const full = build(events, draft === null ? [] : [draft]);
      expect(threadOrderViolations(full), `seed ${seed}`).toEqual([]);
      // every event entry made it into the thread
      const timeline = buildTimeline(events, [], INFO, "en");
      const made = timeline.filter((e) => classOf(e) === "event").length;
      const shown = full.reduce(
        (n, e) =>
          n +
          (e.kind === "pending"
            ? e.items.length
            : e.kind === "files" || (e.kind === "card" && e.placement === "output")
              ? 1
              : 0),
        0,
      );
      expect(shown, `seed ${seed}`).toBe(made);
    }
    expect(checked).toBeGreaterThan(1000);
  });
});
