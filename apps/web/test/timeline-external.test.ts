import { describe, expect, it } from "vitest";
import type { ConversationEvent, ExternalConversationState } from "../src/lib/conversations";
import { groupProcess, type ProcessEntry } from "../src/lib/process";
import {
  buildExternalTimeline,
  settleExternalBlocks,
  withExternalDrafts,
} from "../src/lib/timeline-external";

let at = Date.parse("2026-12-03T10:00:00.000Z");
function ev(seq: number, type: string, payload: unknown, afterMs = 1000): ConversationEvent {
  at += afterMs;
  return {
    conversationId: "c1",
    seq,
    type,
    payload,
    runId: null,
    createdAt: new Date(at).toISOString(),
  } as ConversationEvent;
}
it("keeps one external notice in its original position across replay", () => {
  const notice = (seq: number) =>
    ev(seq, "external_notice", { noticeId: "n1", code: "mode_change_required" });
  expect(buildExternalTimeline([notice(3), msg(2, "m", "later"), notice(1)])).toMatchObject([
    { kind: "external-notice", key: "ext-notice:n1", code: "mode_change_required" },
    { kind: "prose" },
  ]);
});
const user = (seq: number, id: string, text: string) =>
  ev(seq, "external_user_message", { messageId: id, text, interrupt: false, deliverySeq: seq });
const msg = (seq: number, id: string, text: string) =>
  ev(seq, "external_message", { messageId: id, role: "assistant", text });
const act = (seq: number, id: string, title: string, status: string, detail?: string) =>
  ev(seq, "external_activity", {
    activityId: id,
    title,
    status,
    ...(detail === undefined ? {} : { detail }),
  });
const options = [
  { id: "yes", label: { zh: "允许", en: "Allow" } },
  { id: "no", label: { zh: "拒绝", en: "Deny" } },
];

describe("buildExternalTimeline", () => {
  it("maps a person's message to a user entry and the target's message to prose", () => {
    const entries = buildExternalTimeline([user(1, "u1", "fix it"), msg(2, "m1", "Done")]);
    expect(entries).toEqual([
      expect.objectContaining({ kind: "user", text: "fix it", seq: 1, files: [], attachments: [] }),
      expect.objectContaining({
        kind: "prose",
        text: "Done",
        streaming: false,
        narration: false,
        key: "ext-msg:m1",
      }),
    ]);
  });

  it("makes one tools row per activity and updates it in place by activityId", () => {
    const entries = buildExternalTimeline([
      act(1, "a1", "Run tests", "running"),
      act(2, "a2", "Edit file", "running"),
      act(3, "a1", "Run tests", "done", "12 passed"),
      act(4, "a2", "Edit file", "failed", "permission denied\nsecond line"),
    ]);
    expect(entries.map((e) => e.kind)).toEqual(["tools", "tools"]);
    const [first, second] = entries.map((e) => (e.kind === "tools" ? e.rows[0] : undefined));
    expect(first?.row).toMatchObject({
      id: "a1",
      name: "Run tests",
      status: "done",
      durationMs: 2000,
      detail: { output: "12 passed" },
    });
    expect(second?.row).toMatchObject({
      status: "failed",
      error: "permission denied",
      detail: { errorText: "permission denied\nsecond line" },
    });
  });

  it.each(["failed", "done"])(
    "settles one %s row even if the running snapshot arrives late",
    (status) => {
      const start = act(1, "a", "Starting", "running", "pending");
      const end = act(2, "a", "Finished", status, "result");
      const entries = buildExternalTimeline([end, start]);
      expect(entries).toMatchObject([
        { kind: "tools", rows: [{ row: { name: "Finished", status, durationMs: 1000 } }] },
      ]);
      expect(settleExternalBlocks(groupProcess(entries), "running")).toMatchObject([
        { state: "finished", clock: null },
      ]);
    },
  );

  it("cancels an activity still running when the turn ends", () => {
    const entries = buildExternalTimeline([
      act(1, "a1", "Run tests", "running"),
      ev(2, "external_turn", { state: "ended" }),
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: "tools", rows: [{ row: { status: "cancelled" } }] });
  });

  it("maps a request with its options and fills the answer from external_request_answered", () => {
    const open = buildExternalTimeline([
      ev(1, "external_request", { requestId: "q1", title: "Run rm?", detail: "in /tmp", options }),
    ]);
    expect(open[0]).toMatchObject({
      kind: "external-request",
      item: {
        requestId: "q1",
        title: "Run rm?",
        detail: "in /tmp",
        options,
        answered: null,
        closed: null,
      },
    });
    const done = buildExternalTimeline([
      ev(1, "external_request", { requestId: "q1", title: "Run rm?", options }),
      ev(2, "external_request_answered", { requestId: "q1", optionId: "yes", byAccountId: "a1" }),
    ]);
    expect(done[0]).toMatchObject({
      kind: "external-request",
      item: { answered: { optionId: "yes", byAccountId: "a1" } },
    });
  });

  it("fills the reason from external_request_closed; the first of answer and close stands", () => {
    const closed = buildExternalTimeline([
      ev(1, "external_request", { requestId: "q1", title: "Run rm?", options }),
      ev(2, "external_request_closed", { requestId: "q1", reason: "expired" }),
      ev(3, "external_request_answered", { requestId: "q1", optionId: "yes", byAccountId: "a1" }),
    ]);
    expect(closed[0]).toMatchObject({ item: { answered: null, closed: "expired" } });
    const answered = buildExternalTimeline([
      ev(1, "external_request", { requestId: "q1", title: "Run rm?", options }),
      ev(2, "external_request_answered", { requestId: "q1", optionId: "yes", byAccountId: "a1" }),
      ev(3, "external_request_closed", { requestId: "q1", reason: "cancelled" }),
    ]);
    expect(answered[0]).toMatchObject({
      item: { answered: { optionId: "yes", byAccountId: "a1" }, closed: null },
    });
  });

  it("shows an unhandled message as a neutral stop", () => {
    expect(
      buildExternalTimeline([ev(1, "external_turn", { state: "failed", code: "stopped" })]),
    ).toMatchObject([{ kind: "run", status: "stopped", unhandled: true }]);
  });
  it("retains typed failure detail without interpreting it as the legacy stopped marker", () => {
    const diagnostic = "The agent process stopped. Please resend the message.";
    expect(
      buildExternalTimeline([
        ev(1, "external_turn", { state: "failed", code: "process_exited", diagnostic }),
      ]),
    ).toMatchObject([
      { kind: "run", status: "failed", failureCode: "process_exited", message: diagnostic },
    ]);
  });
  it("maps every terminal turn to a shared run row", () => {
    const entries = buildExternalTimeline([
      ev(1, "external_turn", { state: "failed", error: "agent crashed" }),
      ev(2, "external_turn", { state: "ended" }),
      ev(3, "external_turn", {
        state: "failed",
        error: "The agent process stopped. Please resend the message.",
      }),
    ]);
    expect(entries).toEqual([
      expect.objectContaining({ kind: "run", status: "failed", message: "agent crashed" }),
      expect.objectContaining({ kind: "run", status: "ok", tokens: null }),
      expect.objectContaining({ kind: "run", status: "stopped" }),
    ]);
  });
});

describe("withExternalDrafts", () => {
  it("adds a streaming prose under the key its stored message will have", () => {
    const base = buildExternalTimeline([user(1, "u1", "hi")]);
    expect(withExternalDrafts(base, {})).toBe(base);
    const shown = withExternalDrafts(base, { m1: "Hel" });
    expect(shown.at(-1)).toMatchObject({
      kind: "prose",
      key: "ext-msg:m1",
      text: "Hel",
      streaming: true,
    });
    expect(shown.at(-1)).not.toHaveProperty("responseSeq");
    // the stored message takes the draft's place with the same key
    const stored = buildExternalTimeline([user(1, "u1", "hi"), msg(2, "m1", "Hello")]);
    expect(stored.at(-1)).toMatchObject({
      key: shown.at(-1)?.key,
      streaming: false,
      responseSeq: 2,
    });
  });

  it("keeps the committed answer position across blank output, notices and a later failure", () => {
    const entries = buildExternalTimeline([
      user(1, "u", "check"),
      act(2, "a", "Read", "done"),
      msg(7, "m", "answer"),
      msg(8, "blank", "  \n"),
      ev(9, "external_notice", { noticeId: "n1", code: "mode_change_required" }),
      ev(10, "external_turn", { state: "failed", message: "failed" }),
    ]);
    expect(entries.filter((entry) => "responseSeq" in entry)).toMatchObject([
      { kind: "prose", text: "answer", responseSeq: 7 },
    ]);
  });
});

describe("process blocks of an external thread", () => {
  const log = [
    user(1, "u1", "go"),
    act(2, "a1", "Read", "done"),
    act(3, "a2", "Edit", "running"),
    act(4, "a2", "Edit", "done"),
    msg(5, "m1", "Edited"),
    act(6, "a3", "Test", "running"),
  ];
  const grouped = () => groupProcess(buildExternalTimeline(log));

  it("groups the activities between messages into one block each", () => {
    const blocks = grouped().filter((e): e is ProcessEntry => e.kind === "process");
    expect(blocks.map((b) => b.steps.length)).toEqual([2, 1]);
  });

  function completions(events: ConversationEvent[], state: ExternalConversationState) {
    return settleExternalBlocks(groupProcess(buildExternalTimeline(events)), state)
      .filter((e) => e.kind === "process")
      .map((block) => block.completion);
  }

  it("defers the last activity announcement until the target settles the turn", () => {
    expect(completions(log.slice(0, 4), "running")).toEqual([undefined]);
    expect(completions(log.slice(0, 5), "running")).toEqual([undefined]);
    expect(completions(log, "running")).toEqual(["silent", undefined]);
    const done = [...log, act(7, "a3", "Test", "done")];
    expect(completions(done, "running")).toEqual(["silent", undefined]);
    expect(completions(done, "waiting")).toEqual(["silent", undefined]);
    expect(completions(done, "idle")).toEqual(["silent", "announce"]);
    expect(completions(done, "ended")).toEqual(["silent", "announce"]);
  });

  it("preserves explicit turn completion while the target reports running", () => {
    const ended = [...log, ev(7, "external_turn", { state: "ended" })];
    expect(completions(ended, "running")).toEqual(["silent", "announce"]);
    const next = [...ended, user(8, "u2", "again"), act(9, "a4", "Read", "done")];
    expect(completions(next, "running")).toEqual(["silent", "announce", undefined]);
  });

  it("keeps the previous turn closed while the next turn has no activity", () => {
    const entries = groupProcess(
      buildExternalTimeline([
        ...log.slice(0, 4),
        ev(5, "external_turn", { state: "ended" }),
        user(6, "u2", "again"),
      ]),
    );
    for (const state of ["waiting", "running", "idle"] as const) {
      expect(
        settleExternalBlocks(entries, state).filter((e) => e.kind === "process"),
      ).toMatchObject([
        { state: "finished", completion: "announce", clock: null, durationMs: 2000 },
      ]);
    }
  });

  it.each([
    ["process_exited", "failed"],
    ["stopped", "stopped"],
  ])("preserves the explicit %s outcome and activity durations across blocks", (code, state) => {
    const entries = groupProcess(
      buildExternalTimeline([...log, ev(7, "external_turn", { state: "failed", code })]),
    );
    expect(settleExternalBlocks(entries, "idle").filter((e) => e.kind === "process")).toMatchObject(
      [
        { state, completion: "silent", clock: null, durationMs: 2000 },
        { state, completion: "announce", clock: null, durationMs: null },
      ],
    );
  });

  it("settles the blocks from the reported state, with the time the activities took", () => {
    const running = settleExternalBlocks(grouped(), "running");
    const [a, b] = running.filter((e): e is ProcessEntry => e.kind === "process");
    expect(a).toMatchObject({ state: "finished", clock: null });
    expect(a?.durationMs).toBe(2000);
    expect(b).toMatchObject({ state: "running", durationMs: null });
    expect(b?.clock?.resumedAt).toBeGreaterThan(0);
    const waiting = settleExternalBlocks(grouped(), "waiting");
    expect(waiting.filter((e): e is ProcessEntry => e.kind === "process").at(-1)).toMatchObject({
      state: "waiting",
      clock: null,
    });
    const idle = settleExternalBlocks(grouped(), "idle");
    expect(idle.filter((e) => e.kind === "process").map((x) => x.completion)).toEqual([
      "silent",
      "announce",
    ]);
    expect(idle.filter((e): e is ProcessEntry => e.kind === "process").map((x) => x.state)).toEqual(
      ["finished", "finished"],
    );
  });
});

describe("local launch failure details", () => {
  const start = user(1, "first", "hello");
  const fallback = (seq: number) =>
    ev(seq, "external_turn", { state: "failed", code: "start_failed" });
  const detail = (seq: number, turnId = "first") =>
    ev(seq, "external_turn", { state: "failed", code: "mode_rejected", turnId, treeId: "tree" });
  it.each([true, false])("shows the matching device failure once, fallback first: %s", (first) => {
    const events = [
      start,
      ev(2, "external_notice", { noticeId: "warn", code: "version_unverified" }),
      fallback(first ? 3 : 4),
      detail(first ? 4 : 3),
    ];
    expect(buildExternalTimeline(events.toReversed(), "copilot")).toMatchObject([
      { kind: "user" },
      { kind: "external-notice" },
      { kind: "run", status: "failed", failureCode: "mode_rejected" },
    ]);
    expect(events).toHaveLength(4);
  });
  it("correlates a failed first delivery even with a second message queued", () => {
    const events = [start, user(2, "second", "queued"), fallback(3), detail(4)];
    expect(buildExternalTimeline(events, "copilot")).toMatchObject([
      { kind: "user" },
      { kind: "user" },
      { kind: "run", failureCode: "mode_rejected" },
    ]);
  });
  it("keeps unconfirmed, unrelated and nonlocal failures", () => {
    const rows = (events: ConversationEvent[], agent?: string) =>
      buildExternalTimeline(events, agent).filter((e) => e.kind === "run");
    expect(rows([start, fallback(2)], "copilot")).toMatchObject([{ failureCode: "start_failed" }]);
    expect(rows([start, fallback(2), detail(3, "other")], "copilot")).toHaveLength(2);
    expect(rows([start, fallback(2), detail(3)])).toHaveLength(2);
    expect(
      rows([start, fallback(2), user(3, "next", "later"), detail(4, "next")], "copilot"),
    ).toHaveLength(2);
    expect(rows([fallback(2), detail(3)], "copilot")).toHaveLength(2);
  });
});

describe("local host approval recovery", () => {
  const first = user(1, "first", "hello");
  const missing = (extra = {}) =>
    ev(2, "external_turn", { state: "failed", code: "host_consent_missing", ...extra });
  const notice = ev(3, "external_notice", { noticeId: "version", code: "version_unverified" });
  const reply = msg(4, "answer", "Hello");
  const end = (extra = {}) =>
    ev(5, "external_turn", { state: "ended", turnId: "first", treeId: "tree", ...extra });
  const pending = [first, missing(), notice, reply];
  const approval = { kind: "run", status: "failed", failureCode: "host_consent_missing" };

  it("keeps the device link until the first delivery succeeds, even on replay", () => {
    expect(buildExternalTimeline(pending, "codex")[1]).toMatchObject({
      ...approval,
      localAgent: "codex",
    });
    const events = [
      ...pending,
      end(),
      user(6, "next", "again"),
      ev(7, "external_turn", { state: "failed", code: "host_consent_missing" }),
    ].toReversed();
    const original = structuredClone(events);
    expect(buildExternalTimeline(events, "codex")).toMatchObject([
      { kind: "user" },
      { kind: "external-notice", code: "version_unverified" },
      { kind: "prose", text: "Hello", responseSeq: 4 },
      { kind: "run", status: "ok" },
      { kind: "user" },
      { ...approval, key: "ext-turn:7", localAgent: "codex" },
    ]);
    expect(events).toEqual(original);
    expect(buildExternalTimeline(events)[1]).toMatchObject(approval);
  });

  it.each([
    ["partial history", pending.slice(1)],
    ["gap", [first, missing(), reply]],
    ["no reply", [first, missing(), notice, msg(4, "answer", " ")]],
    ["competing input", [first, missing(), user(3, "next", "queued"), reply]],
    ["duplicate failure", [first, missing(), { ...missing(), seq: 3 }, reply]],
    ["duplicate completion", [...pending, end()]],
    ["conflicting completion", [...pending, { ...end({ treeId: "other" }), seq: 6 }]],
    ["other conversation", [first, missing(), notice, { ...reply, conversationId: "other" }]],
    ["missing reply identity", [first, missing(), notice, msg(4, "", "Hello")]],
    ["wrong delivery", [{ ...user(2, "first", "hello"), seq: 1 }, missing(), notice, reply]],
    [
      "another failure",
      [first, missing(), ev(3, "external_turn", { state: "failed", code: "policy" }), reply],
    ],
    ["empty message id", [user(1, "", "hello"), missing(), notice, reply]],
    ["bound failure", [first, missing({ turnId: "first" }), notice, reply]],
    ["identified tree", [first, missing({ treeId: "tree" }), notice, reply]],
    ["diagnostic", [first, missing({ diagnostic: "denied" }), notice, reply]],
  ] as const)("keeps the approval failure with %s", (_, events) => {
    expect(buildExternalTimeline([...events, end()], "codex")).toContainEqual(
      expect.objectContaining({ ...approval, key: "ext-turn:2" }),
    );
  });

  it.each([
    { turnId: "other" },
    { turnId: undefined },
    { treeId: undefined },
    { treeId: " " },
    { code: "policy" },
    { state: "failed", code: "policy" },
  ])("requires an exact successful turn (%j)", (extra) => {
    expect(buildExternalTimeline([...pending, end(extra)], "codex")[1]).toMatchObject(approval);
  });

  it("preserves other launch failures after success", () => {
    expect(
      buildExternalTimeline([first, missing({ code: "policy" }), notice, reply, end()], "codex")[1],
    ).toMatchObject({ ...approval, failureCode: "policy" });
  });
});

it.each(["running", "waiting", "idle", "ended", "unknown", "stopped", "failed"] as const)(
  "keeps a delayed turn end off the next activity during %s",
  (display) => {
    const rows = buildExternalTimeline(
      [
        ev(1, "external_user_message", { messageId: "one", text: "old" }),
        ev(2, "external_user_message", { messageId: "two", text: "current" }),
        ev(3, "external_activity", { activityId: "two", title: "Build", status: "running" }),
        ev(4, "external_turn", { turnId: "one", treeId: "old", state: "failed", code: "stopped" }),
      ],
      "claude",
      display,
    );
    expect(rows.map((r) => r.kind)).toEqual(["user", "run", "user", "tools"]);
    const tool = rows.find((r) => r.kind === "tools");
    if (display === "waiting" || display === "running")
      expect(tool?.rows[0]?.row.status).toBe("running");
  },
);

it.each(["running", "waiting", "unknown"] as const)(
  "keeps a refused tree end from settling the current activity during %s",
  (display) => {
    const rows = buildExternalTimeline(
      [
        ev(1, "external_user_message", { messageId: "current", text: "Build" }),
        ev(2, "external_activity", { activityId: "build", title: "Build", status: "running" }),
        ev(3, "external_turn", {
          turnId: "current",
          treeId: "superseded",
          state: "failed",
          code: "stopped",
        }),
      ],
      "claude",
      display,
    );
    expect(rows.find((r) => r.kind === "tools")?.rows[0]?.row.status).toBe(
      display === "unknown" ? "unknown" : "running",
    );
    expect(rows.at(-1)?.kind).toBe("tools");
  },
);

it.each([{ state: "ended" }, { state: "failed", code: "stopped" }])(
  "settles the first tool when a follow-up queued before any activity (%j)",
  (end) => {
    const rows = buildExternalTimeline(
      [
        user(1, "first", "Build"),
        user(2, "second", "Test next"),
        act(3, "build", "Build", "running"),
        ev(4, "external_turn", { turnId: "first", treeId: "tree", ...end }),
        act(5, "test", "Test", "running"),
      ],
      "claude",
      "running",
    );
    expect(rows).toMatchObject([
      { kind: "user", text: "Build" },
      ...(end.state === "ended" ? [{ kind: "user", text: "Test next" }] : []),
      { kind: "tools", rows: [{ row: { status: "cancelled" } }] },
      { kind: "run", status: end.state === "ended" ? "ok" : "stopped" },
      ...(end.state === "failed" ? [{ kind: "user", text: "Test next" }] : []),
      { kind: "tools", rows: [{ row: { status: "running" } }] },
    ]);
  },
);

it("does not settle new work after the previous input already produced activity", () => {
  const rows = buildExternalTimeline(
    [
      user(1, "first", "Build"),
      act(2, "build", "Build", "done"),
      user(3, "second", "Test"),
      act(4, "test", "Test", "running"),
      ev(5, "external_turn", { turnId: "first", treeId: "old", state: "ended" }),
    ],
    "claude",
    "running",
  );
  expect(rows.at(-1)).toMatchObject({ kind: "tools", rows: [{ row: { status: "running" } }] });
});

it("keeps a repeated first end off the follow-up after a queued start", () => {
  const first = { turnId: "first", treeId: "tree", state: "ended" };
  const rows = buildExternalTimeline(
    [
      user(1, "first", "Build"),
      user(2, "second", "Test"),
      act(3, "build", "Build", "running"),
      ev(4, "external_turn", first),
      act(5, "test", "Test", "running"),
      ev(6, "external_turn", first),
    ],
    "claude",
    "running",
  );
  expect(rows.at(-1)).toMatchObject({ kind: "tools", rows: [{ row: { status: "running" } }] });
});

describe("local stop attribution", () => {
  const first = user(1, "a", "First");
  const second = user(3, "b", "Second");
  const stop = ev(7, "external_turn", {
    state: "failed",
    code: "stopped",
    treeId: "tree",
    turnId: "a",
  });
  it("keeps cancellation, non-delivery and uncertainty with their own queued inputs", () => {
    const rows = buildExternalTimeline(
      [
        first,
        act(2, "build", "Build", "running"),
        second,
        user(4, "c", "Third"),
        user(5, "d", "Fourth"),
        ev(6, "external_send_result", { messageId: "c", outcome: "cancelled" }),
        stop,
        ev(8, "external_send_result", { messageId: "b", outcome: "expired" }),
        ev(9, "external_send_result", { messageId: "d", outcome: "uncertain" }),
      ],
      "codex",
      "idle",
      false,
      ["b", "c", "d"],
    );
    expect(rows).toMatchObject([
      { kind: "user" },
      { kind: "tools" },
      { kind: "run", status: "stopped" },
      { kind: "user", localSend: { messageId: "b", status: "expired" } },
      { kind: "user", localSend: { messageId: "c", status: "cancelled" } },
      { kind: "user", localSend: { messageId: "d", status: "uncertain" } },
    ]);
    expect(rows[2]).not.toHaveProperty("unhandled");
  });

  it("keeps the stop above the next input before and after loading the older page", () => {
    const page = [second, stop];
    for (const events of [page, [...page, first]]) {
      const rows = buildExternalTimeline(events, "claude", "running", false, ["b"]);
      expect(rows.slice(-2)).toMatchObject([
        { kind: "run", status: "stopped" },
        { kind: "user", text: "Second", localSend: { status: "waiting" } },
      ]);
    }
  });

  it.each([{ turnId: "a" }, { treeId: "tree" }, {}])(
    "never applies an incomplete stop to subsequent work (%j)",
    (ids) => {
      const rows = buildExternalTimeline(
        [
          first,
          second,
          act(4, "work", "Work", "running"),
          ev(5, "external_turn", { state: "failed", code: "stopped", ...ids }),
        ],
        "codex",
        "running",
      );
      expect(rows[ids.turnId ? 1 : 0]).toMatchObject({
        kind: "external-notice",
        outcome: "uncertain",
      });
      expect(rows.slice(-2)).toMatchObject([
        { kind: "user", text: "Second" },
        { kind: "tools", rows: [{ row: { status: "running" } }] },
      ]);
    },
  );
});

it("leaves an approval for the next turn with that input when a stop arrives late", () => {
  const rows = buildExternalTimeline(
    [
      user(1, "first", "Build"),
      user(2, "next", "Test"),
      ev(3, "external_request", {
        requestId: "q1",
        treeId: "new",
        turnId: "next",
        title: "Run tests?",
        options: [],
      }),
      act(4, "test", "Test", "running"),
      ev(5, "external_turn", { state: "failed", code: "stopped", treeId: "old", turnId: "first" }),
    ],
    "codex",
    "waiting",
  );
  expect(rows).toMatchObject([
    { kind: "user" },
    { kind: "run", status: "stopped" },
    { kind: "user", text: "Test" },
    { kind: "external-request" },
    { kind: "tools", rows: [{ row: { status: "running" } }] },
  ]);
});
