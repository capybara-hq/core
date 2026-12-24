import { PassThrough } from "node:stream";
import { ModelError, type ModelStreamEvent } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../../src/errors.js";
import { writeModelStream } from "../../src/extensions/isolated/child-streams.js";
import { modelChat } from "../../src/extensions/isolated/codecs/model-chat.js";
import {
  checkedModelEvents,
  MODEL_EVENTS,
  ModelSequence,
  modelFailure,
} from "../../src/extensions/isolated/codecs/model-events.js";
import { IsolatedRpcError, IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import {
  encodeFrame,
  RpcByteChunk,
  type RpcFrame,
} from "../../src/extensions/isolated/rpc-frame.js";
import { recordEncoder, type StreamConsumer } from "../../src/extensions/isolated/rpc-stream.js";

const usage = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
const delta = { type: "text_delta", text: "hi" } as const;
const done: ModelStreamEvent = {
  type: "message_complete",
  content: [{ type: "text", text: "hi" }],
  stopReason: "end_turn",
  usage,
};
const start = { type: "tool_call_start", id: "a", name: "tool" } as const;
const tool = { type: "tool_call", id: "a", name: "tool", input: { x: 1 } } as const;
const fragment = { type: "tool_call_delta", id: "a", input: '{"x":1}' } as const;
const peers: IsolatedRpcPeer[] = [];
afterEach(() => {
  for (const peer of peers.splice(0)) peer.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function chat(
  source: (signal: AbortSignal) => AsyncIterable<ModelStreamEvent>,
  parent = new AbortController(),
  idle = 1000,
  routeDenied?: () => boolean,
) {
  const a = new PassThrough(),
    b = new PassThrough();
  const transfers = new Map([["model.stream", 100_000]]);
  const caller = new IsolatedRpcPeer(a, b, { lease: "grant", transfers });
  const receiver = new IsolatedRpcPeer(b, a, {
    lease: "accept",
    transfers,
    streams: new Map([
      [
        "model.stream",
        async (_, signal, writer) => {
          await writeModelStream(
            checkedModelEvents(() => source(signal)),
            writer,
            signal,
            MODEL_EVENTS,
          );
        },
      ],
    ]),
  });
  peers.push(caller, receiver);
  return modelChat(
    parent.signal,
    idle,
    (signal, stream) =>
      caller.call("model.stream", null, {
        stream,
        signal,
        timeoutMs: 200,
        lease: { hardMs: 100_000 },
        cancelGraceMs: 50,
      }),
    routeDenied ? { routeDenied } : undefined,
  );
}
function events(...items: ModelStreamEvent[]) {
  return async function* () {
    yield* items;
  };
}
it("prefers a confirmed route denial only for a bare terminal network failure", async () => {
  const denied = () => true;
  const withDenial = (source: Parameters<typeof chat>[0]) => chat(source, undefined, 1000, denied);
  await expect(withDenial(events()).next()).rejects.toMatchObject({ kind: "auth" });
  expect(await collect(withDenial(events(delta, done)))).toEqual([delta, done]);
  const partial = withDenial(events(delta));
  await partial.next();
  await expect(partial.next()).rejects.toMatchObject({ kind: "network" });
  for (const kind of ["timeout", "aborted", "network"] as const) {
    const stream = withDenial(() => {
      throw new ModelError(kind, "provider", { retryAfterMs: 1 });
    });
    await expect(stream.next()).rejects.toMatchObject({ kind });
  }
  const cancelled = new AbortController();
  cancelled.abort();
  await expect(chat(events(), cancelled, 1000, denied).next()).rejects.toMatchObject({
    kind: "aborted",
  });
});

it("holds completion through EOF, including interleaved tools, hidden thinking and opaque data", async () => {
  const opaque = { provider: "vendor", model: "m", data: { signature: "x" } };
  const second = { ...tool, id: "b" };
  const terminal: ModelStreamEvent = {
    ...done,
    content: [...done.content, { type: "thinking", text: "hidden", opaque }, tool, second],
    stopReason: "tool_use",
  };
  const list: ModelStreamEvent[] = [
    start,
    { ...start, id: "b" },
    delta,
    { type: "thinking_delta", text: "summary" },
    { ...fragment, id: "b" },
    fragment,
    terminal,
  ];
  expect(await collect(chat(events(...list)))).toEqual(list);
  expect(await collect(chat(events({ ...done, content: [tool] })))).toHaveLength(1);
});
it.each([
  { items: [], kind: "network" },
  { items: [delta], kind: "network" },
  { items: [fragment], kind: "server" },
  { items: [start, start], kind: "server" },
  { items: [delta, done, delta], kind: "server" },
  { items: [delta, done, done], kind: "server" },
  { items: [delta, { ...done, content: [] }], kind: "server" },
  {
    items: [start, { ...fragment, input: "[" }, { ...done, content: [tool] }],
    kind: "invalid_request",
  },
  {
    items: [start, fragment, { ...done, content: [{ ...tool, input: { x: 2 } }] }],
    kind: "server",
  },
  { items: [{ ...done, content: [{ ...tool, input: [] }] }], kind: "invalid_request" },
  { items: [delta, { ...done, usage: { ...usage, inputTokens: -1 } }], kind: "server" },
  {
    items: [delta, { ...done, usage: { ...usage, cacheWriteByTtl: [{ ttl: 60, tokens: 1 }] } }],
    kind: "server",
  },
  { items: [delta, { ...done, usage: { ...usage, price: 1, currency: "USD" } }], kind: "server" },
])("fails the call without exposing usage on invalid stream %#", async ({ items, kind }) => {
  const received: ModelStreamEvent[] = [];
  const run = async () => {
    for await (const item of chat(events(...(items as ModelStreamEvent[])))) received.push(item);
  };
  await expect(run()).rejects.toMatchObject({ kind });
  expect(received.some((item) => item.type === "message_complete")).toBe(false);
});
it.each([
  "rate_limited",
  "overloaded",
  "server",
  "timeout",
  "network",
  "auth",
  "invalid_request",
  "context_overflow",
  "refusal",
  "aborted",
] as const)("transmits only the safe %s failure", async (kind) => {
  const stream = chat(async function* () {
    yield delta;
    throw new ModelError(kind, "private diagnostic", { retryAfterMs: 42 });
  });
  await expect(stream.next()).resolves.toMatchObject({ value: delta });
  await expect(stream.next()).rejects.toMatchObject({
    kind,
    retryAfterMs: 42,
    message: "Isolated model provider call failed",
  });
});
it("rejects a throw after a tentative completion", async () => {
  const stream = chat(async function* () {
    yield delta;
    yield done;
    throw new ModelError("auth", "private");
  });
  await expect(stream.next()).resolves.toMatchObject({ value: delta });
  await expect(stream.next()).rejects.toMatchObject({ kind: "server" });
});
it.each(["first", "next", "EOF"])(
  "expires on missing %s despite active RPC renewals",
  async (stage) => {
    vi.useFakeTimers();
    let active!: AbortSignal;
    const stream = chat(async function* (signal) {
      active = signal;
      if (stage !== "first") yield delta;
      if (stage === "EOF") yield done;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    });
    if (stage !== "first") await stream.next();
    const pending = expect(stream.next()).rejects.toMatchObject({ kind: "timeout" });
    await vi.advanceTimersByTimeAsync(999);
    expect(active.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(active.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("cancels the source on an early return", async () => {
  let active!: AbortSignal;
  const stream = chat(async function* (signal) {
    active = signal;
    yield delta;
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
  });
  await stream.next();
  await stream.return(undefined);
  expect(active.aborted).toBe(true);
});
it("validates terminal shape at the receiver independently", () => {
  for (const raw of [
    { ...delta, extra: true },
    { ...done, content: [{ type: "file" }] },
    null,
    fragment,
  ]) {
    expect(() => new ModelSequence().accept(raw)).toThrow(ModelError);
  }
});

async function collect(events: AsyncIterable<ModelStreamEvent>) {
  const output: ModelStreamEvent[] = [];
  for await (const event of events) output.push(event);
  return output;
}
it.each(["decode", "settlement", "delivery"])(
  "checks the idle deadline at %s before a delayed timer fires",
  async (stage) => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const stream = modelChat(new AbortController().signal, 10, async (_, consumer) => {
      if (stage === "decode") now = 10;
      const item = consumer.decode(delta);
      await consumer.consume(item.value);
      const final = consumer.decode(done);
      if (stage === "settlement") now = 10;
      return final.value;
    });
    if (stage !== "decode") await expect(stream.next()).resolves.toMatchObject({ value: delta });
    if (stage === "delivery") now = 10;
    await expect(stream.next()).rejects.toMatchObject({ kind: "timeout" });
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("starts a fresh idle interval on a valid event and detaches on successful EOF", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const stream = modelChat(new AbortController().signal, 10, async (_, consumer) => {
    now = 9;
    await consumer.consume(consumer.decode(delta).value);
    now = 18;
    const final = consumer.decode(done);
    now = 27;
    return final.value;
  });
  expect(await collect(stream)).toEqual([delta, done]);
  expect(vi.getTimerCount()).toBe(0);
});
it("does not publish a candidate terminal when the lane disappears", async () => {
  const stream = modelChat(new AbortController().signal, 1000, async (_, consumer) => {
    await consumer.consume(consumer.decode(delta).value);
    consumer.decode(done);
    throw new IsolatedRpcError("closed");
  });
  await expect(stream.next()).resolves.toMatchObject({ value: delta });
  await expect(stream.next()).rejects.toMatchObject({ kind: "network" });
});

it("drops an unfinished display call while confirming its interleaved sibling", async () => {
  const dropped = { ...start, id: "dropped" };
  const droppedPart = { ...fragment, id: "dropped", input: '{"partial":' };
  const final: ModelStreamEvent = {
    ...done,
    content: [...done.content, tool],
    stopReason: "tool_use",
  };
  const output = await collect(chat(events(dropped, start, droppedPart, delta, fragment, final)));
  expect(output.at(-1)).toEqual(final);
  expect(await collect(chat(events(start, delta, done)))).toEqual([start, delta, done]);
});

it.each([
  { fault: "missing", kind: "network" },
  { fault: "partial", kind: "network" },
  { fault: "empty", kind: "network" },
  { fault: "wrong totals", kind: "server" },
  { fault: "missing and wrong totals", kind: "server" },
  { fault: "partial and wrong totals", kind: "server" },
  { fault: "duplicate", kind: "server" },
  { fault: "malformed", kind: "server" },
])("classifies raw $fault framing without releasing usage", async ({ fault, kind }) => {
  const input = new PassThrough();
  const peer = new IsolatedRpcPeer(input, new PassThrough(), {
    lease: "grant",
    transfers: new Map([["model.stream", 60_000]]),
  });
  peers.push(peer);
  const stream = modelChat(new AbortController().signal, 1_000, (signal, stream) =>
    peer.call("model.stream", null, { signal, stream, lease: { hardMs: 60_000 } }),
  );
  const visible: ModelStreamEvent[] = [];
  const read = async () => {
    for await (const item of stream) visible.push(item);
  };
  const failed = expect(read()).rejects.toMatchObject({ kind });
  const encode = recordEncoder(MODEL_EVENTS);
  const records = fault === "empty" ? [] : [encode(delta)];
  if (fault.startsWith("partial")) records.push(encode(done).subarray(0, 12));
  else if (fault === "malformed") records.push(encode({ type: "unrecognized" }));
  else if (fault === "duplicate") records.push(encode(done), encode(done));
  else if (fault === "wrong totals") records.push(encode(done));
  const bytes = Buffer.concat(records);
  const write = (frame: RpcFrame) => input.write(encodeFrame(frame, 65536, 65536));
  if (bytes.length) write({ v: 1, id: 1, t: "data", payload: new RpcByteChunk(1, bytes) });
  write({
    v: 1,
    id: 1,
    t: "reply",
    payload: {
      frames: bytes.length ? 1 : 0,
      events: records.length,
      bytes: bytes.length + Number(fault.includes("wrong totals")),
    },
  });
  await failed;
  expect(visible.some((item) => item.type === "message_complete")).toBe(false);
});

it.each(["first", "subsequent"])(
  "return interrupts a pending %s read before the idle timer",
  async (stage) => {
    vi.useFakeTimers();
    const parent = new AbortController();
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => {
      started = resolve;
    });
    let active!: AbortSignal;
    let cleaned = false;
    const stream = chat(async function* (signal) {
      active = signal;
      try {
        if (stage === "subsequent") yield delta;
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
          started();
        });
      } finally {
        cleaned = true;
      }
    }, parent);
    if (stage === "subsequent")
      await expect(stream.next()).resolves.toMatchObject({ value: delta });
    const before = performance.now();
    const pending = stream.next().catch((error: unknown) => error);
    await blocked;
    const closed = stream.return(undefined);
    try {
      expect(active.aborted).toBe(true);
      await expect(pending).resolves.toMatchObject({ kind: "aborted" });
      await expect(closed).resolves.toMatchObject({ done: true });
      expect(cleaned).toBe(true);
      expect(performance.now()).toBe(before);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      parent.abort();
      await Promise.allSettled([pending, closed]);
    }
  },
);

it.each(["before admission", "after terminal"])(
  "classifies trusted withdrawal %s as aborted",
  async (stage) => {
    const parent = new AbortController();
    const revoke = () => parent.abort(new IsolatedRpcError("refused"));
    if (stage === "before admission") revoke();
    const dispatch = vi.fn(async (_: AbortSignal, consumer: StreamConsumer) => {
      await consumer.consume(consumer.decode(delta).value);
      const final = consumer.decode(done);
      revoke();
      return final.value;
    });
    const stream = modelChat(parent.signal, 1_000, dispatch);
    if (stage === "after terminal")
      await expect(stream.next()).resolves.toMatchObject({ value: delta });
    await expect(stream.next()).rejects.toMatchObject({ kind: "aborted" });
    expect(dispatch).toHaveBeenCalledTimes(stage === "before admission" ? 0 : 1);
  },
);
it("keeps credential refusal distinct from authority withdrawal", async () => {
  const stream = modelChat(new AbortController().signal, 1_000, async () => {
    throw new IsolatedRpcError("refused");
  });
  await expect(stream.next()).rejects.toMatchObject({ kind: "auth" });
});
it("preserves the kernel's outer policy denial", async () => {
  const denied = new ApiError("model.hook_denied", "policy");
  const stream = modelChat(new AbortController().signal, 1_000, async () => {
    throw denied;
  });
  await expect(stream.next()).rejects.toBe(denied);
});

it.each(["decode", "child_exception"] as const)(
  "logs only fixed fields once on %s",
  async (stage) => {
    const warn = vi.fn();
    const secret = "sk-do-not-echo-123456";
    const error = new Error(secret);
    error.name = secret;
    const stream = modelChat(
      new AbortController().signal,
      1000,
      async (_, consumer) => {
        const record = stage === "decode" ? { type: secret } : modelFailure(error);
        return consumer.decode(record).value;
      },
      { diagnostic: { log: { warn }, plugin: "fixture", orgId: "org", operation: "chat" } },
    );
    await expect(stream.next()).rejects.toMatchObject({ kind: "server" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toStrictEqual({
      plugin: "fixture",
      orgId: "org",
      operation: "chat",
      stage,
      reason: stage === "decode" ? "invalid_record" : "model_error",
      kind: "server",
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
  },
);
