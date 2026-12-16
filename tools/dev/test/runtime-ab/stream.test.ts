import { expect, it } from "vitest";
import type { ClientObservation, RecordV1, Session } from "../../src/runtime-ab/contract.ts";
import { reconcileStream } from "../../src/runtime-ab/stream.ts";
import { assessPair, matchFirst } from "../../src/runtime-ab/trace.ts";

const session: Session = {
  window: "w",
  conversation: "c",
  firstPlanMs: 0,
  cutoffMs: 60000,
  firstAnswer: "A猫BC",
  secondAnswer: "next",
};
const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const durable = (
  seq: number,
  type: string,
  payload: unknown,
  runId: string | null = "r",
  conversationId = "c",
) => `id: ${seq}\n${frame("event", { seq, conversationId, runId, type, payload })}`;
const user = durable(1, "user_message", { text: "prompt" }, null);
const call = durable(2, "model_call", {
  step: 1,
  request: { fromSeq: 1, toSeq: 1, absorbedUpToSeq: 1 },
});
const answer = durable(3, "assistant_message", {
  step: 1,
  stopReason: "end_turn",
  content: [{ type: "text", text: session.firstAnswer }],
});
const terminal = durable(4, "run_finished", { reason: "completed", consumedUpToSeq: 1 });
const delta = (offset: number, text: string, step = 1) =>
  frame("delta", { runId: "r", step, delta: "text", text, offset });
const draft = frame("draft", { runId: "r", step: 1, text: "A猫B", thinking: "", tools: [] });
function fixture() {
  const rows: RecordV1[] = [];
  let attempt: 1 | 2 = 1;
  function base(ms: number, turn: 1 | 2 = 1): ClientObservation {
    return {
      version: 1,
      window: "w",
      conversation: "c",
      producer: "client",
      seq: rows.length + 1,
      ms,
      turn,
    };
  }
  function wire(ms: number, turn: 1 | 2 = 1) {
    return { ...base(ms, turn), connection: `conn${attempt}`, attempt };
  }
  return {
    rows,
    open(ms = -1) {
      rows.push({ ...wire(ms), kind: "connection-open", after: 0 });
    },
    end(ms: number) {
      rows.push({ ...wire(ms), kind: "connection-end" });
      attempt = 2;
    },
    resume(ms: number, lastEventId: number) {
      rows.push({ ...wire(ms), kind: "connection-open", after: 99, lastEventId });
    },
    bytes(ms: number, data: string | Buffer, turn: 1 | 2 = 1) {
      rows.push({
        ...wire(ms, turn),
        kind: "stream-bytes",
        base64: Buffer.from(data).toString("base64"),
      });
    },
    send(ms = 0, turn: 1 | 2 = 1) {
      rows.push({ ...base(ms, turn), kind: "admission" });
    },
    ack(ms: number, userSeq = 1, turn: 1 | 2 = 1) {
      rows.push({ ...base(ms, turn), kind: "ack202", userSeq });
    },
    read() {
      return reconcileStream(session, rows);
    },
  };
}
it("deduplicates overlaps and replays while retaining the pre-202 receipt", () => {
  const f = fixture();
  f.open();
  f.send();
  const bytes = Buffer.from(user + call + delta(0, "A猫"));
  const split = bytes.indexOf("猫") + 1;
  f.bytes(1, bytes.subarray(0, split));
  f.bytes(2, bytes.subarray(split));
  f.bytes(3, `${draft + delta(1, "猫BC") + delta(8, "gap", 2)}: ping\n\n`);
  f.bytes(4699, answer + terminal.slice(0, -1));
  f.bytes(4700, `\n${terminal}${frame("closed", { reason: "superseded" })}`);
  f.end(4701);
  f.ack(4900);
  const state = f.read();
  expect(state.step("r", 1).text).toBe(session.firstAnswer);
  expect(state.step("r", 1).first).toEqual({ ms: 2, source: "live" });
  expect(state.step("r", 2).missingThrough).toBe(11);
  expect(state.cursor).toBe(4);
  expect(state.superseded).toBe(1);
  expect(state.replays).toBe(1);
  expect(state.records.filter((r) => r.kind === "terminal")).toHaveLength(1);
  expect(state.records.filter((r) => r.kind === "answer")).toHaveLength(1);
  expect(matchFirst(session, state.records)).toMatchObject({
    terminalReceiptMs: 4700,
    firstVerifiedMs: 4900,
  });
});

it("drops incomplete UTF-8 and SSE state but resumes the cursor and applied text", () => {
  const f = fixture();
  f.open();
  f.send();
  f.ack(1);
  const cut = Buffer.from(delta(1, "猫wrong"));
  f.bytes(
    2,
    Buffer.concat([
      Buffer.from(user + call + delta(0, "A")),
      cut.subarray(0, cut.indexOf("猫") + 1),
    ]),
  );
  f.end(3);
  expect(f.read().cursor).toBe(2);
  f.resume(4, 2);
  f.bytes(5, delta(1, "猫BC"));
  expect(f.read().step("r", 1).text).toBe(session.firstAnswer);
  f.bytes(6, call + answer + terminal);
  const state = f.read();
  expect(state.cursor).toBe(4);
  expect(state.replays).toBe(1);
  expect(matchFirst(session, state.records)).toMatchObject({
    terminalReceiptMs: 6,
    firstVerifiedMs: 6,
  });
});
it("keeps a terminal behind a durable gap unverified until repair", () => {
  const f = fixture();
  f.open();
  f.send();
  f.ack(1);
  f.bytes(2, user + call + delta(3, "C") + terminal);
  const partial = f.read();
  expect(partial.cursor).toBe(2);
  expect(partial.pending.size).toBe(1);
  expect(partial.step("r", 1).missingThrough).toBe(4);
  expect(matchFirst(session, partial.records)).toBeNull();
  f.end(3);
  f.resume(4, 2);
  f.bytes(5, answer + terminal);
  const state = f.read();
  expect(state.step("r", 1).missingThrough).toBe(0);
  expect(state.step("r", 1).first).toEqual({ ms: 5, source: "replay" });
  expect(matchFirst(session, state.records)).toMatchObject({
    terminalReceiptMs: 2,
    firstVerifiedMs: 5,
  });
});
it.each([true, false])("preserves equal-time admission order, ack first %s", (ackFirst) => {
  const f = fixture();
  f.open();
  f.send();
  f.bytes(4700, user + call + answer + terminal);
  if (ackFirst) f.ack(4900);
  f.send(4900, 2);
  if (!ackFirst) f.ack(4900);
  const pair = assessPair(session, f.read().records, {
    maxLateMs: 250,
    sseSlots: 640,
    postSlots: 64,
  });
  expect(pair.status).toBe(ackFirst ? "on-time" : "early");
});
it("retains receipt at a censored unlock and ignores replay", () => {
  const f = fixture();
  f.open();
  f.send();
  f.bytes(4700, user + call + answer + terminal);
  f.bytes(4900, terminal);
  f.ack(60000);
  const state = f.read();
  expect(state.terminals.get("r")?.ms).toBe(4700);
  expect(matchFirst(session, state.records)).toBeNull();
});
it.each([
  ["wrong run", user + call + answer + terminal.replace('"runId":"r"', '"runId":"other"')],
  ["watermark only", user + call.replace("model_call", "usage") + answer + terminal],
  [
    "wrong input",
    user + call.replace('"absorbedUpToSeq":1', '"absorbedUpToSeq":0') + answer + terminal,
  ],
  ["wrong marker", user + call + answer.replace("A猫BC", "other") + terminal],
  ["abort", user + call + answer + durable(4, "run_aborted", { reason: "user" })],
  ["budget", user + call + answer + terminal.replace("completed", "budget")],
  [
    "draft only",
    user +
      call +
      draft +
      delta(3, "C") +
      durable(3, "run_finished", { reason: "completed", consumedUpToSeq: 1 }),
  ],
  ["durable only", user + call + answer],
] as const)("does not unlock with %s", (_, body) => {
  const f = fixture();
  f.open();
  f.send();
  f.bytes(1, body);
  f.ack(2);
  f.rows.push({
    version: 1,
    producer: "server",
    window: "w",
    conversation: "c",
    kind: "durable-terminal",
    seq: 1,
    ms: 3,
    run: "r",
    success: true,
  });
  expect(matchFirst(session, f.read().records)).toBeNull();
});
it("rejects a foreign conversation before deduplication", () => {
  const f = fixture();
  f.open();
  f.bytes(1, user + durable(1, "user_message", {}, null, "other"));
  expect(() => f.read()).toThrow("Invalid synthetic stream");
});
it("rejects a mismatched response identity or cursor", () => {
  const f = fixture();
  f.open();
  f.bytes(1, user);
  f.end(2);
  f.resume(3, 0);
  expect(() => f.read()).toThrow();
  f.rows.pop();
  f.resume(3, 1);
  f.bytes(4, call);
  const last = f.rows.at(-1);
  if (last?.kind === "stream-bytes") last.connection = "conn1";
  expect(() => f.read()).toThrow();
});
it.each([
  ["draft", draft],
  ["final", ""],
  ["late", delta(0, "A")],
])("labels %s without claiming live latency", (source, prefix) => {
  const f = fixture();
  if (source === "late") {
    f.send();
    f.open(1);
  } else {
    f.open();
    f.send();
  }
  f.bytes(2, user + call + prefix + answer + terminal);
  f.ack(3);
  const state = f.read();
  expect(state.step("r", 1).first).toEqual({ ms: 2, source });
  expect(matchFirst(session, state.records)).toMatchObject({
    terminalReceiptMs: 2,
    firstVerifiedMs: 3,
  });
});

it("repairs a missing prefix without losing the buffered tail", () => {
  const f = fixture();
  f.open();
  f.send();
  f.bytes(1, delta(3, "C"));
  f.bytes(2, draft);
  expect(f.read().step("r", 1)).toMatchObject({ text: session.firstAnswer, missingThrough: 0 });
});
it("does not retroactively attach a later model call to an earlier answer", () => {
  const f = fixture();
  f.open();
  f.send();
  f.ack(1);
  f.bytes(
    2,
    user +
      durable(2, "assistant_message", {
        step: 1,
        stopReason: "end_turn",
        content: [{ type: "text", text: session.firstAnswer }],
      }) +
      durable(3, "model_call", { step: 1, request: { fromSeq: 1, toSeq: 1, absorbedUpToSeq: 1 } }) +
      terminal,
  );
  expect(matchFirst(session, f.read().records)).toBeNull();
});
it.each(["original", "live", "late", "draft", "final"] as const)(
  "tracks second-turn readiness and source on %s delivery",
  (source) => {
    const f = fixture();
    f.open();
    f.send();
    f.bytes(100, user + call + answer + terminal);
    f.ack(200);
    if (source !== "original") {
      f.end(300);
      if (source !== "late") f.resume(400, 4);
    }
    f.send(2000, 2);
    if (source === "late") f.resume(2050, 4);
    if (source === "live" || source === "late")
      f.bytes(
        2100,
        frame("delta", { runId: "second", step: 1, delta: "text", text: "ne", offset: 0 }),
        2,
      );
    if (source === "draft")
      f.bytes(
        2100,
        frame("draft", { runId: "second", step: 1, text: "ne", thinking: "", tools: [] }),
        2,
      );
    f.bytes(
      2200,
      durable(5, "user_message", { text: "again" }, null) +
        durable(
          6,
          "model_call",
          { step: 1, request: { fromSeq: 1, toSeq: 5, absorbedUpToSeq: 5 } },
          "second",
        ) +
        durable(
          7,
          "assistant_message",
          { step: 1, stopReason: "end_turn", content: [{ type: "text", text: "next" }] },
          "second",
        ) +
        durable(8, "run_finished", { reason: "completed", consumedUpToSeq: 5 }, "second"),
      2,
    );
    f.ack(2300, 5, 2);
    if (source !== "original")
      expect(f.read().step("second", 1).first).toEqual({
        ms: source === "final" ? 2200 : 2100,
        source,
      });
    expect(
      assessPair(session, f.read().records, { maxLateMs: 250, sseSlots: 640, postSlots: 64 })
        .completion,
    ).toMatchObject({ terminalReceiptMs: 2200, firstVerifiedMs: 2300 });
  },
);
it("reports server-only terminals separately until delivered", () => {
  const f = fixture();
  f.open();
  f.send();
  f.bytes(1, user + call + answer);
  f.ack(2);
  f.rows.push({
    version: 1,
    producer: "server",
    window: "w",
    conversation: "c",
    kind: "durable-terminal",
    seq: 1,
    ms: 3,
    run: "r",
    success: true,
  });
  expect([...f.read().durableOnlyTerminals]).toEqual(["r"]);
  f.bytes(4, terminal);
  expect(f.read().durableOnlyTerminals.size).toBe(0);
});

it.each(["X", "C!"])("rejects a buffered tail %s incompatible with the final answer", (tail) => {
  const f = fixture();
  f.open();
  f.send();
  f.ack(1);
  f.bytes(2, user + call + delta(3, tail) + answer + terminal);
  expect(() => f.read()).toThrow("Invalid synthetic stream evidence");
});

it.each([true, false])(
  "keeps final receipt before durable repair, intervening delta %s",
  (prefix) => {
    const f = fixture();
    f.open();
    f.send();
    f.ack(1);
    f.bytes(2, user);
    f.bytes(10, answer);
    if (prefix) f.bytes(20, delta(0, "A"));
    f.bytes(25, terminal);
    const pending = f.read();
    expect(matchFirst(session, pending.records)).toBeNull();
    f.bytes(30, call);
    const state = f.read();
    expect(state.step("r", 1)).toMatchObject({
      first: { ms: 10, source: "final" },
      lastMs: 10,
      largestGapMs: 0,
    });
    expect(state.records.find((r) => r.kind === "answer")?.ms).toBe(10);
    expect(state.step("r", 1).finalReceipt).toEqual({ ms: 10, source: "final" });
    expect(matchFirst(session, state.records)).toMatchObject({
      terminalReceiptMs: 25,
      firstVerifiedMs: 30,
    });
  },
);

it("counts reordered object keys as replay without reapplying the terminal", () => {
  const f = fixture();
  f.open();
  f.send();
  f.ack(1);
  f.bytes(2, user + call + answer + terminal);
  f.bytes(3, durable(4, "run_finished", { consumedUpToSeq: 1, reason: "completed" }));
  const state = f.read();
  expect(state.replays).toBe(1);
  expect(state.records.filter((r) => r.kind === "terminal")).toHaveLength(1);
  expect(matchFirst(session, state.records)?.terminalReceiptMs).toBe(2);
});
it.each([
  [1, 3],
  [2, 1],
])("rejects changed array values or order %i %i", (a, b) => {
  const f = fixture();
  f.open();
  f.bytes(1, durable(1, "usage", { items: [1, 2] }));
  f.bytes(2, durable(1, "usage", { items: [a, b] }));
  expect(() => f.read()).toThrow("Invalid synthetic stream evidence");
});

it("completes a split CRLF delimiter only on the final byte", () => {
  const f = fixture();
  f.open();
  f.send();
  f.ack(1);
  f.bytes(2, (user + call + answer + terminal).replaceAll("\n", "\r\n").slice(0, -1));
  expect(f.read().cursor).toBe(3);
  f.bytes(3, "\n");
  expect(matchFirst(session, f.read().records)).toMatchObject({
    terminalReceiptMs: 3,
    firstVerifiedMs: 3,
  });
});
it("rejects malformed UTF-8 across fragments", () => {
  const f = fixture();
  f.open();
  f.bytes(1, Buffer.from([0xe7]));
  f.bytes(2, Buffer.from([0x41]));
  expect(() => f.read()).toThrow();
});
it("rejects noncanonical base64 pad bits", () => {
  const f = fixture();
  f.open();
  f.bytes(1, "A");
  const row = f.rows.at(-1);
  if (row?.kind === "stream-bytes") row.base64 = "QR==";
  expect(() => f.read()).toThrow("Invalid synthetic stream evidence");
});
it("uses UTF-16 offsets after an astral character", () => {
  const f = fixture();
  f.open();
  f.send();
  f.bytes(1, delta(0, "🐾"));
  f.bytes(2, delta(2, "ok"));
  expect(f.read().step("r", 1)).toMatchObject({ text: "🐾ok", missingThrough: 0, largestGapMs: 1 });
});

it("does not join a pending answer to consumption of a different step", () => {
  const f = fixture();
  f.open();
  f.send();
  f.ack(1);
  f.bytes(2, user + call + answer.replace("end_turn", "tool_use") + terminal);
  f.bytes(
    3,
    durable(6, "assistant_message", {
      step: 2,
      stopReason: "end_turn",
      content: [{ type: "text", text: session.firstAnswer }],
    }),
  );
  expect(matchFirst(session, f.read().records)).toBeNull();
});
