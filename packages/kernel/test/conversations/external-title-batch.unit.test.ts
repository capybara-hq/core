import { parseExternalEvents } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import type { AppendEvent } from "../../src/conversations/event-log.js";
import { type ConversationEvent, ConversationEventSchema } from "../../src/conversations/events.js";
import { assessTitleBatch } from "../../src/conversations/external/service/title-batch.js";

const target = { conversationId: "chat", turnId: "input", treeId: "tree" };
const ended = { treeId: target.treeId, turnId: target.turnId, state: "ended" };
const success = {
  type: "external_turn",
  payload: { ...ended, completedReply: { messageIds: ["a", "b"] } },
};
const reply = (messageId = "a", text = "exact "): AppendEvent => ({
  type: "external_message",
  payload: { role: "assistant", messageId, text },
});
const death = (treeId: string) => ({
  type: "tree_ended",
  payload: { treeId, service: "local-agents.agents", placementId: "p", reason: "exited" },
});
const closure: AppendEvent = {
  type: "external_request_closed",
  payload: { requestId: "unknown", reason: "turn_ended" },
};
const invalid = { kind: "invalidate" };

function stored(body: AppendEvent, seq: number): ConversationEvent {
  return {
    ...ConversationEventSchema.parse(body),
    seq,
    conversationId: target.conversationId,
    createdAt: new Date(0),
    runId: null,
  };
}

function batch(...raw: unknown[]) {
  const incoming = parseExternalEvents(raw);
  const events = incoming.filter((e) => e.type !== "external_request");
  const known = new Set<string>();
  const projected = events
    .filter((e) => e.type !== "tree_ended" && e.type !== "external_request_closed")
    .map((event) => {
      const append: AppendEvent = { ...event, payload: { ...event.payload } };
      if (event.type === "external_turn") {
        const { completedReply: _private, ...display } = event.payload;
        append.payload = display;
      }
      return { event, append };
    });
  const appends = projected.map((p) => p.append);
  const report = {
    events: appends.map((a, i) => stored(a, 3 + i)),
    fresh: appends.map(() => true),
  };
  return { ...target, incoming, events, known, projected, appends, report, limited: false };
}

it("uses final append indexes across a dead tree, filtered closure, old fragment and synthetic closure", () => {
  const request = {
    type: "external_request",
    payload: {
      treeId: "other",
      turnId: "old",
      requestId: "q",
      title: "private",
      options: [{ id: "y", label: { zh: "yes", en: "yes" } }],
    },
  };
  const b = batch(request, death("other"), closure, reply(), reply("b"), success);
  b.appends.splice(2, 0, closure);
  b.report.events = [
    stored(reply(), 2),
    stored(reply("b"), 3),
    stored(closure, 4),
    stored({ type: "external_turn", payload: ended }, 5),
  ];
  b.report.fresh = [false, true, true, true];
  expect(assessTitleBatch(b)).toStrictEqual({
    kind: "success",
    treeId: "tree",
    turnId: "input",
    terminalSeq: 5,
    messageIds: ["a", "b"],
  });
  expect(JSON.stringify(b.appends)).not.toContain("completedReply");
  b.report.fresh[3] = false;
  expect(assessTitleBatch(b)).toEqual(invalid);
});

it("checks even a replay with zero writes against the exact committed text, role and ID", () => {
  const b = batch(reply());
  b.report.fresh = [false];
  expect(assessTitleBatch(b)).toEqual({ kind: "continue" });
  for (const change of [{ text: "exact" }, { role: "user" }, { messageId: "b" }]) {
    b.report.events = [stored(reply(), 3)];
    Object.assign(b.report.events[0]?.payload ?? {}, change);
    expect(assessTitleBatch(b)).toEqual(invalid);
  }
});

it("checks the whole batch for conflicts even after success and counts identical replays once", () => {
  for (const text of ["exact ", "different"]) {
    const b = batch(reply(), reply("b"), success, reply("a", text));
    b.report.events[3] = stored(reply(), 3);
    b.report.fresh[3] = false;
    expect(assessTitleBatch(b).kind).toBe(text === "exact " ? "success" : "invalidate");
    b.report.events[3] = stored(reply("a", text), 6);
    b.report.fresh[3] = true;
    expect(assessTitleBatch(b)).toEqual(invalid);
  }
});

it("rejects competing, failed, unbound, replayed and unasserted terminals", () => {
  const legacy = { type: "external_turn", payload: ended };
  const failed = { type: "external_turn", payload: { ...ended, state: "failed", code: "stopped" } };
  for (const b of [
    batch(success, success),
    batch(legacy),
    batch(failed, success),
    batch(success, failed),
    batch({ type: "external_turn", payload: { state: "ended" } }),
    { ...batch(success), turnId: "different" },
    { ...batch(success), treeId: "different" },
  ]) {
    expect(assessTitleBatch(b)).toEqual(invalid);
  }
});

it("rejects candidate tree death even if there is no append", () => {
  for (const b of [
    batch(death("tree")),
    batch(death("tree"), success),
    batch(success, death("tree")),
  ]) {
    expect(assessTitleBatch(b)).toEqual(invalid);
  }
});

it("invalidates a paused batch with or without a fresh budget marker", () => {
  const b = batch(reply(), success);
  b.limited = true;
  b.appends = [];
  b.report = { events: [], fresh: [] };
  expect(assessTitleBatch(b)).toEqual(invalid);
  const marker: AppendEvent = {
    type: "external_activity",
    payload: { activityId: "mirror-paused-3", title: "paused", status: "failed" },
  };
  b.appends.push(marker);
  b.report = { events: [stored(marker, 3)], fresh: [true] };
  expect(assessTitleBatch(b)).toEqual(invalid);
});

it("fails closed on missing, cloned, reordered or mismatched associations", () => {
  const b = batch(reply(), reply("b"), success);
  for (const variant of [
    { events: b.events.slice(1) },
    { events: structuredClone(b.events) },
    { projected: b.projected.slice(1) },
    { appends: structuredClone(b.appends) },
    { appends: [...b.appends].reverse() },
    { report: { ...b.report, fresh: [true, true] } },
    { report: { ...b.report, events: b.report.events.slice(1) } },
    { conversationId: "wrong" },
  ])
    expect(assessTitleBatch({ ...b, ...variant })).toEqual(invalid);
  b.report.events[2] = stored({ type: "external_turn", payload: { ...ended, turnId: "wrong" } }, 5);
  expect(assessTitleBatch(b)).toEqual(invalid);
});

it("accepts an identical duplicate before the terminal only at its original sequence", () => {
  const b = batch(reply(), reply(), reply("b"), success);
  b.report.events = [
    stored(reply(), 3),
    stored(reply(), 3),
    stored(reply("b"), 4),
    stored({ type: "external_turn", payload: ended }, 5),
  ];
  b.report.fresh = [true, false, true, true];
  expect(assessTitleBatch(b)).toMatchObject({ kind: "success", terminalSeq: 5 });
  b.report.events[1] = stored(reply(), 2);
  expect(assessTitleBatch(b)).toEqual(invalid);
  b.report.events[1] = stored(reply(), 3);
  b.report.events[3] = stored({ type: "external_turn", payload: ended }, 6);
  expect(assessTitleBatch(b)).toEqual(invalid);
});

it("keeps a filtered closure distinct from a missing known closure", () => {
  const b = batch(closure);
  expect(assessTitleBatch(b)).toEqual({ kind: "continue" });
  b.known.add("unknown");
  expect(assessTitleBatch(b)).toEqual(invalid);
});

it.each(["output_limit", "mode_changed", "settings_not_applied"])(
  "invalidates %s on either side of the terminal in the same batch",
  (code) => {
    const notice = { type: "external_notice", payload: { noticeId: "n", code } };
    expect(assessTitleBatch(batch(reply(), reply("b"), success, notice))).toEqual(invalid);
    expect(assessTitleBatch(batch(reply(), reply("b"), notice, success))).toEqual(invalid);
  },
);

it("keeps approval_unavailable neutral for pending and completed title batches", () => {
  const notice = {
    type: "external_notice",
    payload: { noticeId: "n", code: "approval_unavailable" },
  };
  expect(assessTitleBatch(batch(notice))).toEqual({ kind: "continue" });
  expect(assessTitleBatch(batch(reply(), notice, reply("b"), success)).kind).toBe("success");
});
