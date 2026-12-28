import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { EXTERNAL_EVENT_LIMITS, type ExternalEvent, parseExternalEvents } from "../src/index.js";

const ids = { treeId: "tree", turnId: "turn" };
const ended = { state: "ended", ...ids } as const;
const completedReply = { messageIds: ["part-A", "part_B"] };
const reading = { contextWindow: { used: 0, total: 1024 } };
const parse = (payload: unknown) =>
  parseExternalEvents([{ type: "external_turn", payload }])[0]?.payload;

describe("external turn completion evidence", () => {
  it("allows the typed assertion only on bound successful turns", () => {
    type Payload = Extract<ExternalEvent, { type: "external_turn" }>["payload"];
    type Proof = { completedReply: typeof completedReply };
    expectTypeOf<typeof ended & Proof>().toExtend<Payload>();
    expectTypeOf<typeof ended & Proof & typeof reading>().toExtend<Payload>();
    expectTypeOf<{ state: "ended" } & Proof>().not.toExtend<Payload>();
    expectTypeOf<{ state: "ended"; treeId: string } & Proof>().not.toExtend<Payload>();
    expectTypeOf<{ state: "ended"; turnId: string } & Proof>().not.toExtend<Payload>();
    expectTypeOf<
      typeof ids & { state: "failed"; code: "stopped" } & Proof
    >().not.toExtend<Payload>();
    expectTypeOf<
      typeof ended & { completedReply: { messageIds: number[] } }
    >().not.toExtend<Payload>();
  });

  it("copies every fragment ID in order and keeps the context sample independent", () => {
    for (const messageIds of [
      ["z"],
      ["z", "z-1", "a", "A"],
      Array.from({ length: 50 }, (_, i) => String(i).padStart(128, "a")),
    ]) {
      const payload = { ...ended, completedReply: { messageIds } };
      const copy = parse(payload);
      expect(copy).toStrictEqual(payload);
      expect(parse({ ...payload, ...reading })).toStrictEqual({ ...payload, ...reading });
      expect(parse({ ...payload, contextWindow: { used: -1, total: 0 } })).toStrictEqual(payload);
      messageIds[0] = "mutated";
      expect(copy).not.toStrictEqual(payload);
    }
  });

  it("drops invalid assertions in full without losing a successful turn or reading", () => {
    const legacy = { ...ended, ...reading };
    const sparse = ["a", "b", "c"];
    Reflect.deleteProperty(sparse, "1");
    for (const bad of [
      undefined,
      null,
      "id",
      [],
      {},
      Object.create(completedReply),
      { ...completedReply, approval: {} },
      { ...completedReply, text: "no" },
      { ...completedReply, [Symbol("extra")]: true },
      Object.defineProperty({ ...completedReply }, "extra", { value: "no" }),
      ...[
        undefined,
        null,
        "a",
        [],
        sparse,
        new Array(2 ** 32 - 1),
        ["a", "a"],
        ["x", "y", "x"],
        [""],
        ["a "],
        ["a\n"],
        ["a/b"],
        ["汉"],
        ["x".repeat(129)],
        ["a", 1],
        [null],
        [false],
        [{}],
        Array.from({ length: 51 }, (_, i) => `id-${i}`),
        Object.assign(["a"], { text: "no" }),
        Object.setPrototypeOf(new Array(1), ["inherited"]),
      ].map((messageIds) => ({ messageIds })),
    ]) {
      expect(parse({ ...legacy, completedReply: bad })).toStrictEqual(legacy);
    }
  });

  it("does not invoke accessors or accept inherited evidence", () => {
    const get = vi.fn(() => {
      throw new Error("accessor");
    });
    for (const payload of [
      Object.create({ completedReply }, Object.getOwnPropertyDescriptors(ended)),
      Object.defineProperty({ ...ended }, "completedReply", { get }),
      { ...ended, completedReply: Object.defineProperty({}, "messageIds", { get }) },
      { ...ended, completedReply: { messageIds: Object.defineProperty(["a"], "0", { get }) } },
      { ...ended, completedReply: { messageIds: Object.defineProperty(["a"], "map", { get }) } },
      Object.assign(Object.create(ids), { state: "ended", completedReply }),
      Object.assign(Object.create({ state: "ended" }), { ...ids, completedReply }),
    ])
      expect(parse(payload)).toStrictEqual(ended);
    expect(get).not.toHaveBeenCalled();
  });

  it("ignores unreadable evidence and preserves independently supplied context", () => {
    const revoked = Proxy.revocable(completedReply, {});
    revoked.revoke();
    const payload = { ...ended, ...reading };
    expect(parse({ ...payload, completedReply: revoked.proxy })).toStrictEqual(payload);
  });

  it("keeps old unbound turns and failures unchanged and never accepts caller authority", () => {
    for (const payload of [
      { state: "ended" },
      { state: "ended", treeId: "t" },
      { state: "ended", turnId: "u" },
      { ...ids, state: "failed", code: "stopped", diagnostic: "stopped here" },
    ]) {
      expect(parse(payload)).toStrictEqual(payload);
      expect(parse({ ...payload, completedReply })).toStrictEqual(payload);
    }
    for (const key of [
      "initiator",
      "admission",
      "deadline",
      "approval",
      "approvals",
      "signing",
      "error",
      "code",
      "diagnostic",
    ]) {
      expect(() => parse({ ...ended, completedReply, [key]: "no" })).toThrow(TypeError);
    }
  });

  it("counts copied assertions toward the existing batch byte budget", () => {
    const messages = Array.from({ length: 16 }, (_, i) => ({
      type: "external_message",
      payload: { messageId: `m${i}`, role: "assistant", text: "x".repeat(65000) },
    }));
    const event = { type: "external_turn", payload: ended };
    const padding = EXTERNAL_EVENT_LIMITS.callBytes - JSON.stringify([...messages, event]).length;
    for (const message of messages)
      message.payload.text += "x".repeat(Math.floor(padding / messages.length));
    expect(parseExternalEvents([...messages, event])).toHaveLength(17);
    expect(() =>
      parseExternalEvents([...messages, { ...event, payload: { ...ended, completedReply } }]),
    ).toThrow(/over 1048576 per call/);
  });
});
