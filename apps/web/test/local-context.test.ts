import { describe, expect, it } from "vitest";
import type { ConversationEvent } from "../src/lib/conversations";
import { localContextWindow } from "../src/lib/local-context";

const reading = { used: 310, total: 9500 };
const envelope = (seq: number) => ({
  conversationId: "c1",
  seq,
  runId: null,
  createdAt: "2026-12-28T01:00:00.000Z",
});
const input = (seq: number, messageId = "current") =>
  ({
    ...envelope(seq),
    type: "external_user_message",
    payload: {
      messageId,
      clientMessageId: "retry",
      text: "hello",
      interrupt: false,
      deliverySeq: seq,
    },
  }) satisfies ConversationEvent;
type Turn = Extract<ConversationEvent, { type: "external_turn" }>["payload"];
const turn = (
  seq: number,
  payload: Turn = { state: "ended", treeId: "tree", turnId: "current", contextWindow: reading },
) =>
  ({
    ...envelope(seq),
    type: "external_turn",
    payload,
  }) satisfies ConversationEvent;
const notice = (seq: number) =>
  ({
    ...envelope(seq),
    type: "external_notice",
    payload: { noticeId: "n1", code: "mode_change_required" },
  }) satisfies ConversationEvent;
const select = (...events: ConversationEvent[]) => localContextWindow("c1", events);
const end = turn(2).payload;

describe("localContextWindow", () => {
  it("accepts a complete exchange in a paged tail and ignores notices and assistant text", () => {
    expect(
      select(
        input(42),
        {
          ...envelope(43),
          type: "external_message",
          payload: { messageId: "answer", role: "assistant", text: "used 999/1000" },
        },
        turn(44),
        notice(45),
      ),
    ).toEqual(reading);
  });

  it("requires an ordered contiguous committed tail for the specified conversation", () => {
    expect(select()).toBeUndefined();
    expect(select(turn(42))).toBeUndefined();
    expect(select(input(1), turn(3))).toBeUndefined();
    expect(select(input(1), turn(2), notice(4))).toBeUndefined();
    expect(select(turn(2), input(1))).toBeUndefined();
    expect(select(turn(1), input(2), turn(3))).toBeUndefined();
    expect(select(turn(1, { state: "failed" }), input(2), turn(3))).toEqual(reading);
    expect(select(input(1), { ...turn(2), conversationId: "other" })).toBeUndefined();
    expect(select({ ...input(1), conversationId: "other" }, turn(2))).toBeUndefined();
    expect(select(input(0), turn(1))).toBeUndefined();
  });

  it("does not carry the previous reading into an unresolved, failed or unmeasured turn", () => {
    const events = [input(1), turn(2), input(3, "new")];
    expect(select(...events)).toBeUndefined();
    expect(select(...events, turn(4, { ...end, turnId: "new", state: "failed" }))).toBeUndefined();
    expect(
      select(...events, turn(4, { state: "ended", turnId: "new", treeId: "tree" })),
    ).toBeUndefined();
  });

  it("ignores earlier steered inputs settling on either side of the latest terminal", () => {
    const earlier = (seq: number) =>
      turn(seq, { ...end, turnId: "old", contextWindow: { used: 7, total: 70 } });
    const events = [input(1, "old"), input(2)];
    expect(select(...events, earlier(3))).toBeUndefined();
    expect(select(...events, earlier(3), turn(4))).toEqual(reading);
    expect(select(...events, turn(3), earlier(4))).toEqual(reading);
    expect(select(input(2), turn(3), earlier(4))).toBeUndefined();
  });

  it("requires a nonempty tree and the server message ID", () => {
    expect(select(input(1, ""), turn(2, { ...end, turnId: "" }))).toBeUndefined();
    for (const terminal of [
      { state: "ended", contextWindow: reading },
      { state: "ended", turnId: "current", contextWindow: reading },
      { state: "ended", treeId: "tree", contextWindow: reading },
      { ...end, treeId: " " },
      { ...end, turnId: "retry" },
      { ...end, turnId: "unknown" },
    ] satisfies Turn[]) {
      expect(select(input(1), turn(2, terminal))).toBeUndefined();
      expect(select(input(1), turn(2), turn(3, terminal))).toBeUndefined();
      expect(select(input(1), turn(2, terminal), turn(3))).toBeUndefined();
    }
  });

  it("ignores exact replay but suppresses conflicting identities, bindings and readings", () => {
    expect(select(input(1), turn(2), input(1), turn(2))).toEqual(reading);
    expect(select(input(1), turn(2), turn(3))).toEqual(reading);
    expect(select(input(1), input(1, "other"), turn(2))).toBeUndefined();
    expect(select(input(1), turn(2), notice(2))).toBeUndefined();
    expect(select(input(1), input(2), turn(3))).toBeUndefined();
    for (const conflict of [
      { ...end, treeId: "another" },
      { ...end, contextWindow: Object.create(reading) },
      { ...end, state: "failed" },
      { ...end, contextWindow: { ...reading, used: 100 } },
      { ...end, contextWindow: { ...reading, total: 100 } },
      { state: "ended", treeId: "tree", turnId: "current" },
    ] satisfies Turn[]) {
      expect(select(input(1), turn(2), turn(2, conflict))).toBeUndefined();
      expect(select(input(1), turn(2), turn(3, conflict))).toBeUndefined();
      expect(select(input(1), turn(2, conflict), turn(3))).toBeUndefined();
    }
  });

  it("rejects invalid or inherited counts and preserves confirmed zero and overage", () => {
    const sample = (contextWindow: unknown) =>
      select(input(1), turn(2, { ...end, contextWindow: contextWindow as typeof reading }));
    for (const value of [
      null,
      undefined,
      "42",
      -1,
      1.25,
      Infinity,
      NaN,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(sample({ ...reading, used: value })).toBeUndefined();
      expect(sample({ ...reading, total: value })).toBeUndefined();
    }
    expect(sample(null)).toBeUndefined();
    expect(sample(Object.create(reading))).toBeUndefined();
    expect(sample({ ...reading, total: 0 })).toBeUndefined();
    for (const used of [0, 9501, Number.MAX_SAFE_INTEGER]) {
      expect(sample({ ...reading, used, extra: true })).toEqual({ ...reading, used });
    }
  });
});
