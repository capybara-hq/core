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
        user(1, "one", "old"),
        user(2, "two", "current"),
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
    if (display === "idle" || display === "ended") {
      expect(tool?.rows[0]?.row.status).toBe("cancelled");
      expect(settleExternalBlocks(groupProcess(rows), display).at(-1)).toMatchObject({
        state: "stopped",
        clock: null,
      });
    }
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
  "preserves the normal end but never guesses tool ownership on a delayed stop (%j)",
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
    if (end.state === "ended") {
      expect(rows).toMatchObject([
        { kind: "user", text: "Build" },
        { kind: "user", text: "Test next" },
        { key: "ext-act:build", rows: [{ row: { status: "cancelled" } }] },
        { kind: "run", status: "ok" },
        { key: "ext-act:test", rows: [{ row: { status: "running" } }] },
      ]);
    } else {
      // Neither tool carries a turn ID. The first may already be the follow-up's.
      expect(rows).toMatchObject([
        { kind: "user", text: "Build" },
        { kind: "run", status: "stopped" },
        { kind: "user", text: "Test next" },
        { key: "ext-act:build", rows: [{ row: { status: "running" } }] },
        { key: "ext-act:test", rows: [{ row: { status: "running" } }] },
      ]);
    }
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
    "moves a stop only with a turn ID (%j)",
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
      const stopped = { kind: "run", key: "ext-turn:5", status: "stopped" };
      const next = [
        { kind: "user", text: "Second" },
        { key: "ext-act:work", rows: [{ row: { status: ids.turnId ? "running" : "cancelled" } }] },
      ];
      expect(rows).toMatchObject([
        { kind: "user", text: "First" },
        ...(ids.turnId ? [stopped, ...next] : [...next, stopped]),
      ]);
      const thread = settleExternalBlocks(groupProcess(rows), "running");
      expect(thread.find((row) => row.kind === "process")).toMatchObject({
        state: ids.turnId ? "running" : "stopped",
      });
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

describe("boundaries of a late local stop", () => {
  const u = (n: number, seq = n) => user(seq, `u${n}`, `Input ${n}`);
  const stop = (seq: number, turnId = "u1") =>
    ev(seq, "external_turn", { state: "failed", code: "stopped", turnId, treeId: "old" });
  const end = (seq: number, turnId: string) =>
    ev(seq, "external_turn", { state: "ended", turnId, treeId: "tree" });
  const cancel = (seq: number, messageId: string) =>
    ev(seq, "external_send_result", { messageId, outcome: "cancelled" });
  const tool = (seq: number, id: string, status = "running") => act(seq, id, id, status);
  // Check the complete order, including terminal keys and each tool snapshot.
  function trace(events: ConversationEvent[], display: "running" | "idle" = "running") {
    return buildExternalTimeline(events, "codex", display).map((row) => {
      if (row.kind === "tools") return [row.key, row.rows[0]?.row.status];
      if (row.kind === "run") return [row.key, row.status];
      if (row.kind === "user" && row.localSend) return [row.key, row.localSend.status];
      return row.key;
    });
  }
  const first = "ext-user:u1";
  const second = "ext-user:u2";
  it("does not borrow a turn ID from an approval for the same tree", () => {
    const request = ev(2, "external_request", {
      requestId: "q1",
      treeId: "old",
      turnId: "u1",
      title: "Allow?",
      options,
    });
    expect(
      trace([
        u(1),
        request,
        u(2, 3),
        tool(4, "a2"),
        ev(5, "external_turn", { state: "failed", code: "stopped", treeId: "old" }),
      ]),
    ).toEqual([
      first,
      "ext-req:q1",
      second,
      ["ext-act:a2", "cancelled"],
      ["ext-turn:5", "stopped"],
    ]);
  });
  it.each(["idle", "ended"] as const)(
    "only stops blocks with unfinished tools when %s",
    (state) => {
      const rows = buildExternalTimeline(
        [
          u(1),
          tool(2, "a1", "done"),
          msg(3, "m1", "Progress"),
          tool(4, "a2"),
          msg(5, "m2", "More"),
          tool(6, "a3", "done"),
        ],
        "codex",
        state,
      );
      const blocks = settleExternalBlocks(groupProcess(rows), state).filter(
        (e) => e.kind === "process",
      );
      expect(blocks.map((b) => b.state)).toEqual(["finished", "stopped", "finished"]);
    },
  );
  it("does not cross a completed second turn and take the third tool", () => {
    expect(
      trace([u(1), u(2), tool(3, "a2", "done"), end(4, "u2"), u(3, 5), tool(6, "a3"), stop(7)]),
    ).toEqual([
      first,
      ["ext-turn:7", "stopped"],
      second,
      ["ext-act:a2", "done"],
      ["ext-turn:4", "ok"],
      "ext-user:u3",
      ["ext-act:a3", "running"],
    ]);
  });
  it("does not split a read and edit around another turn's approval", () => {
    const approval = ev(4, "external_request", {
      requestId: "q2",
      title: "Edit?",
      turnId: "u2",
      treeId: "new",
      options,
    });
    expect(
      trace([u(1), u(2), tool(3, "a2_read", "done"), approval, tool(5, "a2_edit"), stop(6)]),
    ).toEqual([
      first,
      ["ext-turn:6", "stopped"],
      second,
      ["ext-act:a2_read", "done"],
      "ext-req:q2",
      ["ext-act:a2_edit", "running"],
    ]);
  });
  it.each([true, false])("keeps tools beside the second reply (reply first %s)", (replyFirst) => {
    const work = replyFirst
      ? [msg(3, "m2", "Answer"), tool(4, "a2")]
      : [tool(3, "a2"), msg(4, "m2", "Answer")];
    const expected = [["ext-act:a2", "running"], "ext-msg:m2"];
    expect(trace([u(1), u(2), ...work, stop(5)])).toEqual([
      first,
      ["ext-turn:5", "stopped"],
      second,
      ...(replyFirst ? expected.toReversed() : expected),
    ]);
  });
  it.each([u(3), msg(3, "m2", "Answer"), end(3, "u2")])(
    "never takes a request across $type",
    (barrier) => {
      const approval = ev(4, "external_request", {
        requestId: "q1",
        title: "Edit?",
        turnId: "u1",
        treeId: "old",
        options,
      });
      const rows = trace([u(1), u(2), barrier, approval, stop(5)]);
      expect(rows).toHaveLength(5);
      expect(rows.slice(0, 3)).toEqual([first, ["ext-turn:5", "stopped"], second]);
      expect(rows.at(-1)).toBe("ext-req:q1");
    },
  );
  it("moves only the matching request while leaving unlabelled tools in place", () => {
    const approval = ev(3, "external_request", {
      requestId: "q1",
      title: "Edit?",
      turnId: "u1",
      treeId: "old",
      options,
    });
    expect(trace([u(1), u(2), approval, tool(4, "a2"), stop(5)])).toEqual([
      first,
      "ext-req:q1",
      ["ext-turn:5", "stopped"],
      second,
      ["ext-act:a2", "running"],
    ]);
  });
  it("keeps a running tool in place across pagination", () => {
    const page = [u(2), tool(3, "a2"), stop(4)];
    const visible = [["ext-turn:4", "stopped"], second, ["ext-act:a2", "running"]];
    expect(trace(page)).toEqual(visible);
    expect(trace([...page, u(1)])).toEqual([first, ...visible]);
  });
  it("leaves the fourth input's tool after two cancelled follow-ups", () => {
    expect(
      trace([u(1), u(2), u(3), cancel(4, "u2"), cancel(5, "u3"), u(4, 6), tool(7, "a4"), stop(8)]),
    ).toEqual([
      first,
      ["ext-turn:8", "stopped"],
      [second, "cancelled"],
      ["ext-user:u3", "cancelled"],
      "ext-user:u4",
      ["ext-act:a4", "running"],
    ]);
  });
  it("retains all three ends even when the insertion point also moves", () => {
    expect(
      trace([u(1), u(2), u(3), tool(4, "a1"), end(5, "u1"), stop(6, "u2"), tool(7, "a3"), stop(8)]),
    ).toEqual([
      first,
      second,
      ["ext-turn:6", "stopped"],
      "ext-user:u3",
      ["ext-act:a1", "cancelled"],
      ["ext-turn:5", "ok"],
      ["ext-turn:8", "stopped"],
      ["ext-act:a3", "running"],
    ]);
  });
  it.each([
    { code: "stopped", treeId: "old" },
    { code: "stopped", turnId: "u1" },
    { code: "stopped" },
    { error: "The agent process stopped. Please resend the message." },
  ])("settles a sole legacy input without a resend hint (%j)", (fields) => {
    const rows = buildExternalTimeline(
      [u(1), tool(2, "a1"), ev(3, "external_turn", { state: "failed", ...fields })],
      "codex",
      "idle",
    );
    expect(rows).toMatchObject([
      { key: first },
      { key: "ext-act:a1", rows: [{ row: { status: "cancelled" } }] },
      { key: "ext-turn:3", status: "stopped" },
    ]);
    expect(rows.at(-1)).not.toHaveProperty("unhandled");
    expect(settleExternalBlocks(groupProcess(rows), "idle")[1]).toMatchObject({
      kind: "process",
      state: "stopped",
    });
  });
  it("keeps a legacy stop on the last turn when earlier pages arrive", () => {
    const page = [
      u(2, 4),
      tool(5, "a2"),
      ev(6, "external_turn", {
        state: "failed",
        error: "The agent process stopped. Please resend the message.",
      }),
    ];
    const before = [u(1), msg(2, "m1", "Answer"), end(3, "u1")];
    const visible = [second, ["ext-act:a2", "cancelled"], ["ext-turn:6", "stopped"]];
    expect(trace(page)).toEqual(visible);
    expect(trace([...before, ...page], "idle")).toEqual([
      first,
      "ext-msg:m1",
      ["ext-turn:3", "ok"],
      ...visible,
    ]);
  });
});

it("keeps a confirmed denial when a stale fallback loss is replayed", () => {
  const notice = (seq: number, code: string) =>
    ev(seq, "external_notice", { noticeId: "same", requestId: "r1", code });
  expect(
    buildExternalTimeline([
      notice(1, "allow_declined"),
      notice(2, "answer_uncertain"),
      notice(3, "answer_uncertain"),
    ]),
  ).toMatchObject([{ code: "allow_declined" }]);
});

it.each([
  ["allow_expired", "allow_declined", "allow_declined"],
  ["allow_declined", "allow_expired", "allow_declined"],
  ["allow_expired", "answer_uncertain", "allow_expired"],
  ["allow_declined", "answer_uncertain", "allow_declined"],
  ["answer_uncertain", "answer_uncertain", "answer_uncertain"],
])("uses one stable notice and matching request for %s followed by %s", (first, next, expected) => {
  const request = ev(1, "external_request", { requestId: "r", title: "Review", options: [] });
  const answered = ev(2, "external_request_answered", {
    requestId: "r",
    optionId: "yes",
    byAccountId: "a",
  });
  const notice = (seq: number, code: string) =>
    ev(seq, "external_notice", { noticeId: "id", requestId: "r", code });
  const events = [
    notice(5, next),
    notice(3, first),
    msg(4, "m", "later"),
    answered,
    request,
    notice(5, next),
    notice(6, first),
  ];
  expect(buildExternalTimeline(events, "codex")).toMatchObject([
    { kind: "external-request", item: { delivery: expected, answered: { optionId: "yes" } } },
    { kind: "external-notice", key: "ext-notice:id", code: expected },
    { kind: "prose" },
  ]);
});

it("matches delivery to the card even when the request arrives after its notices", () => {
  const log = [
    ev(1, "external_notice", { noticeId: "id", requestId: "r", code: "allow_expired" }),
    ev(2, "external_notice", { noticeId: "id", requestId: "r", code: "allow_declined" }),
    ev(3, "external_request", { requestId: "r", title: "Review", options: [] }),
  ];
  expect(buildExternalTimeline(log, "codex")).toMatchObject([
    { kind: "external-notice", code: "allow_declined" },
    { kind: "external-request", item: { delivery: "allow_declined" } },
  ]);
});
