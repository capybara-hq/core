import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import type { ModelStreamEvent } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { writeModelStream } from "../../src/extensions/isolated/child-streams.js";
import { MODEL_TRANSFERS } from "../../src/extensions/isolated/codecs/model-transfer.js";
import { IsolatedRpcError, IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import {
  decodeFrame,
  encodeFrame,
  RpcByteChunk,
  type RpcFrame,
  readFrameHeader,
} from "../../src/extensions/isolated/rpc-frame.js";
import {
  recordEncoder,
  type StreamConsumer,
  type StreamHandler,
  StreamWriter,
} from "../../src/extensions/isolated/rpc-stream.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((open) => {
    resolve = open;
  });
  return { promise, resolve };
}

const limits = { maxBytes: 1_000_000, maxRecordBytes: 200_000, maxEvents: 1000 };
const consumer: StreamConsumer = {
  ...limits,
  decode(value) {
    return { terminal: typeof value === "string", value };
  },
  consume() {},
};
const peers: IsolatedRpcPeer[] = [];
afterEach(() => {
  for (const peer of peers.splice(0)) peer.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function pair(handler: StreamHandler, inFlight = 32) {
  const input = new PassThrough(),
    output = new PassThrough();
  const frames: RpcFrame[] = [];
  for (const pipe of [input, output])
    pipe.on("data", (buf: Buffer) =>
      frames.push(decodeFrame(buf.subarray(4), readFrameHeader(buf).binary, 60000)),
    );
  const caller = new IsolatedRpcPeer(input, output);
  const child = new IsolatedRpcPeer(output, input, {
    limits: { inFlight },
    streams: new Map([["test.stream", handler]]),
    handle: () => 42,
  });
  peers.push(caller, child);
  return { caller, child, frames };
}
it("holds the event window until consumption and renews at half use", async () => {
  const blocked = gate(),
    resume = gate();
  const { caller, frames } = pair(async (_, __, writer) => {
    const encode = recordEncoder(limits);
    for (let i = 0; i < 130; i++) {
      await writer.append(encode(i));
      if (i === 63) blocked.resolve();
    }
    await writer.append(encode("end"));
  });
  const seen: unknown[] = [];
  const call = caller.call("test.stream", null, {
    stream: {
      ...consumer,
      consume(value) {
        seen.push(value);
        return resume.promise;
      },
    },
  });
  await blocked.promise;
  expect(seen).toEqual([0]);
  expect(frames.map((f) => f.t)).toEqual(["request", "data"]);
  await expect(caller.call("other", null)).resolves.toBe(42);
  resume.resolve();
  await expect(call).resolves.toBe("end");
  expect(seen).toEqual(Array.from({ length: 130 }, (_, i) => i));
  expect(
    frames
      .filter((f) => f.t === "credit")
      .map((f) => f.events)
      .slice(0, 2),
  ).toEqual([32, 64]);
});
it("returns byte credit during assembly of a terminal larger than two windows", async () => {
  const value = "界".repeat(60000);
  const { caller, frames } = pair(async (_, __, writer) =>
    writer.append(recordEncoder(limits)(value)),
  );
  await expect(caller.call("test.stream", null, { stream: consumer })).resolves.toBe(value);
  expect(frames.filter((f) => f.t === "credit").map((f) => [f.bytes, f.events])).toEqual(
    [1, 2, 3, 4, 5].map((i) => [i * 32768, 0]),
  );
});
it("rejects forged, duplicate and excessive credit", async () => {
  const writer = new StreamWriter(new AbortController(), () => {});
  expect(() => writer.credit(32768, 0)).toThrow();
  await writer.append(recordEncoder(limits)("x".repeat(40000)));
  writer.credit(32768, 0);
  expect(() => writer.credit(32768, 0)).toThrow();
  expect(() => writer.credit(32768, 33)).toThrow();
  writer.dispose();
});
it("aborts a producer waiting for credit without starving another invocation", async () => {
  const blocked = gate(),
    ended = gate(),
    ctrl = new AbortController();
  const { caller } = pair(async (_, __, writer) => {
    const encode = recordEncoder(limits);
    try {
      for (let i = 0; i < 65; i++) {
        await writer.append(encode(i));
        if (i === 63) blocked.resolve();
      }
    } finally {
      ended.resolve();
    }
  });
  const call = caller.call("test.stream", null, {
    signal: ctrl.signal,
    stream: { ...consumer, consume: () => ended.promise },
  });
  await blocked.promise;
  ctrl.abort();
  await expect(call).rejects.toMatchObject({ code: "cancelled" });
  await ended.promise;
  await expect(caller.call("other", null)).resolves.toBe(42);
});
const data = (bytes: Buffer, seq = 1): RpcFrame => ({
  v: 1,
  id: 1,
  t: "data",
  payload: new RpcByteChunk(seq, bytes),
});
const end = recordEncoder(limits)("end");
const reply: Extract<RpcFrame, { t: "reply" }> = {
  v: 1,
  id: 1,
  t: "reply",
  payload: { frames: 1, events: 1, bytes: end.length },
};
it.each<[string, RpcFrame[]]>([
  ["missing terminal", [reply]],
  ["wrong totals", [data(end), { ...reply, payload: {} }]],
  ["duplicate terminal", [data(Buffer.concat([end, end]))]],
  ["partial terminal", [data(end.subarray(0, 6)), reply]],
  ["gap", [data(end, 2)]],
  ["invalid JSON", [data(Buffer.from([0, 0, 0, 1, 123]))]],
  ["invalid length", [data(Buffer.from([255, 255, 255, 255]))]],
  ["empty frame", [data(Buffer.alloc(0))]],
  ["oversized frame", [data(Buffer.alloc(8193))]],
  ["wrong direction", [{ v: 1, id: 1, t: "credit", events: 32, bytes: 320 }]],
  [
    "overdrawn window",
    [data(Buffer.concat(Array.from({ length: 65 }, () => recordEncoder(limits)(1))))],
  ],
])("fails closed on %s", async (_, frames) => {
  const input = new PassThrough();
  const peer = new IsolatedRpcPeer(input, new PassThrough());
  peers.push(peer);
  const call = peer.call("test.stream", null, { stream: consumer });
  for (const frame of frames) input.write(encodeFrame(frame, 65536, 65536));
  await expect(call).rejects.toMatchObject({ code: "invalid" });
});

const delta = (text: string): ModelStreamEvent => ({ type: "text_delta", text });
const terminal: Extract<ModelStreamEvent, { type: "message_complete" }> = {
  type: "message_complete",
  content: [],
  stopReason: "end_turn",
  usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
};
const modelConsumer: StreamConsumer = {
  ...consumer,
  decode(value) {
    return { terminal: (value as ModelStreamEvent).type === "message_complete", value };
  },
};
function modelPair(source: () => AsyncIterable<ModelStreamEvent>) {
  return pair((_, signal, writer) => writeModelStream(source(), writer, signal, limits));
}
it("flushes the first delta, a non-sliding deadline and interleaved tool boundaries", async () => {
  vi.useFakeTimers();
  const next = gate();
  const tool = (id: string): ModelStreamEvent => ({ type: "tool_call_delta", id, input: "{}" });
  const events: ModelStreamEvent[] = [
    delta(""),
    delta("a"),
    delta("a"),
    { type: "thinking_delta", text: "界" },
    { type: "tool_call_start", id: "a", name: "first" },
    tool("a"),
    tool("a"),
    { type: "tool_call_start", id: "b", name: "second" },
    tool("b"),
    tool("a"),
    delta("z"),
    terminal,
  ];
  const { caller, frames } = modelPair(async function* () {
    yield* events.slice(0, 2);
    await next.promise;
    yield events[2] as ModelStreamEvent;
    await resume.promise;
    yield* events.slice(3);
  });
  const resume = gate();
  const seen: unknown[] = [];
  const call = caller.call("test.stream", null, {
    stream: {
      ...modelConsumer,
      consume(value) {
        seen.push(value);
      },
    },
  });
  await vi.advanceTimersByTimeAsync(15);
  next.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(seen).toEqual(events.slice(0, 1));
  await vi.advanceTimersByTimeAsync(1);
  expect(seen).toEqual(events.slice(0, 3));
  resume.resolve();
  await expect(call).resolves.toEqual(terminal);
  expect(seen).toEqual(events.slice(0, -1));
  expect(frames.filter((f) => f.t === "data")).toHaveLength(10);
  expect(vi.getTimerCount()).toBe(0);
});
it.each([8191, 8192, 8193])("bounds encoded records at %i bytes", async (size) => {
  vi.useFakeTimers();
  const sizes: number[] = [];
  const writer = new StreamWriter(new AbortController(), (part) => sizes.push(part.bytes.length));
  await writer.append(recordEncoder(limits)("x".repeat(size - 6)));
  expect(sizes).toEqual(size === 8191 ? [] : size === 8192 ? [8192] : [8192, 1]);
  writer.finish();
  expect(sizes.reduce((a, b) => a + b, 0)).toBe(size);
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["missing", "duplicate", "throw"])("never resolves incomplete usage (%s)", async (kind) => {
  const { caller } = modelPair(async function* () {
    yield delta("partial");
    if (kind === "missing") return;
    yield terminal;
    if (kind === "throw") throw Error("after terminal");
    yield terminal;
  });
  await expect(caller.call("test.stream", null, { stream: modelConsumer })).rejects.toThrow();
});
it.each(["cancel", "deadline"])(
  "discards a buffered record on %s even with a stalled source",
  async (kind) => {
    vi.useFakeTimers();
    const ctrl = new AbortController(),
      stalled = gate();
    const { caller, frames } = modelPair(async function* () {
      yield delta("first");
      yield delta("buffered");
      await stalled.promise;
      yield terminal;
    });
    const call = caller.call("test.stream", null, {
      stream: modelConsumer,
      signal: ctrl.signal,
      timeoutMs: 10,
      cancelGraceMs: 50,
    });
    const rejected = expect(call).rejects.toMatchObject({
      code: kind === "cancel" ? "cancelled" : "deadline",
    });
    await vi.advanceTimersByTimeAsync(1);
    if (kind === "cancel") ctrl.abort();
    await vi.advanceTimersByTimeAsync(12);
    stalled.resolve();
    await rejected;
    await vi.advanceTimersByTimeAsync(50);
    expect(frames.filter((f) => f.t === "data")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);
it.each(["before flush", "mid-record", "after terminal"])(
  "rejects child exit %s",
  async (stage) => {
    const child = spawn(process.execPath, [
      "-e",
      `process.stdin.once("data",()=>process.stdout.end(Buffer.from(process.argv[1],"base64"),()=>process.exit(0)))`,
      stage === "before flush"
        ? ""
        : encodeFrame(
            data(stage === "mid-record" ? end.subarray(0, 5) : end),
            65536,
            65536,
          ).toString("base64"),
    ]);
    const caller = new IsolatedRpcPeer(child.stdout, child.stdin);
    peers.push(caller);
    try {
      await expect(caller.call("test.stream", null, { stream: consumer })).rejects.toMatchObject({
        code: "closed",
      });
    } finally {
      child.kill();
    }
  },
);

function wire(registered = false) {
  const input = new PassThrough(),
    output = new PassThrough();
  const peer = new IsolatedRpcPeer(input, output, {
    lease: "grant",
    ...(registered && { transfers: MODEL_TRANSFERS }),
  });
  peers.push(peer);
  const sent: RpcFrame[] = [];
  output.on("data", (buf: Buffer) =>
    sent.push(
      decodeFrame(
        buf.subarray(4),
        readFrameHeader(buf).binary,
        60000,
        registered ? MODEL_TRANSFERS : undefined,
      ),
    ),
  );
  const write = (...frames: RpcFrame[]) =>
    input.write(Buffer.concat(frames.map((frame) => encodeFrame(frame, 65536, 65536))));
  return { peer, write, sent };
}
function transcript(events: unknown[]) {
  const bytes = Buffer.concat(events.map(recordEncoder(limits)));
  return [
    data(bytes),
    { ...reply, payload: { frames: 1, events: events.length, bytes: bytes.length } },
  ] as const;
}
it.each(["inline", "delayed", "lease", "renewed"])(
  "enforces monotonic expiry during %s delivery",
  async (mode) => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { peer, write, sent } = wire();
    const blocked = gate();
    const consume = vi.fn(() => {
      if (mode === "delayed") return blocked.promise;
      now = mode === "renewed" ? 15 : 10;
    });
    const success = vi.fn();
    const call = peer
      .call("test.stream", null, {
        timeoutMs: 10,
        ...(mode === "lease" || mode === "renewed"
          ? { lease: { hardMs: mode === "renewed" ? 15 : 100 } }
          : {}),
        stream: { ...modelConsumer, consume },
      })
      .then(success);
    if (mode === "renewed") {
      now = 5;
      vi.advanceTimersByTime(5);
    }
    write(...transcript([delta("x"), delta("y"), terminal]));
    now = 20;
    blocked.resolve();
    await expect(call).rejects.toMatchObject({ code: "deadline" });
    expect(consume).toHaveBeenCalledTimes(1);
    expect(success).not.toHaveBeenCalled();
    expect(sent.some((frame) => frame.t === "credit")).toBe(false);
  },
);
it("cannot renew an expired lease even before the expiry timer runs", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { peer, write, sent } = wire();
  const call = peer.call("test.stream", null, {
    timeoutMs: 10,
    lease: { hardMs: 100 },
    stream: consumer,
  });
  now = 12;
  vi.advanceTimersByTime(5);
  write(data(end), reply);
  await expect(call).rejects.toMatchObject({ code: "deadline" });
  expect(sent.map((f) => f.t)).toEqual(["request", "cancel"]);
});
it.each([0, 1])("stops fragmented writes after %i emissions", async (count) => {
  vi.useFakeTimers();
  const ctrl = new AbortController();
  const send = vi.fn(() => {
    if (count) ctrl.abort();
  });
  const writer = new StreamWriter(ctrl, send);
  const appending = writer.append(recordEncoder(limits)("x".repeat(8193)));
  if (!count) ctrl.abort();
  await expect(appending).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(count);
  expect(vi.getTimerCount()).toBe(0);
});
it("does not arm a timer after a small write wakes into cancellation", async () => {
  vi.useFakeTimers();
  const ctrl = new AbortController();
  const writer = new StreamWriter(ctrl, () => {});
  const encode = recordEncoder(limits);
  for (let i = 0; i < 64; i++) await writer.append(encode(1));
  const pending = writer.append(encode(2));
  writer.credit(160, 32);
  await Promise.resolve();
  ctrl.abort();
  await expect(pending).rejects.toThrow();
  expect(vi.getTimerCount()).toBe(0);
});
it("bounds signal-ignoring sources by the incoming slot limit", async () => {
  vi.useFakeTimers();
  const forever = gate();
  let opened = 0;
  const { caller } = pair(
    (_, signal, writer) =>
      writeModelStream(
        (async function* () {
          opened++;
          await forever.promise;
          yield terminal;
        })(),
        writer,
        signal,
        limits,
      ),
    2,
  );
  for (let i = 0; i < 2; i++) {
    const ctrl = new AbortController();
    const call = caller.call("test.stream", null, { stream: modelConsumer, signal: ctrl.signal });
    await vi.advanceTimersByTimeAsync(0);
    ctrl.abort();
    await expect(call).rejects.toMatchObject({ code: "cancelled" });
    await vi.advanceTimersByTimeAsync(0);
  }
  for (let i = 0; i < 5; i++) {
    const attempt = caller.call("test.stream", null, { stream: modelConsumer, timeoutMs: 1 });
    const rejected = expect(attempt).rejects.toMatchObject({ code: "overloaded" });
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
  }
  expect(opened).toBe(2);
});
it("returns no credit when the last consumer crosses the deadline", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { peer, write, sent } = wire();
  let count = 0;
  const call = peer.call("test.stream", null, {
    timeoutMs: 10,
    stream: {
      ...consumer,
      consume() {
        if (++count === 32) now = 11;
      },
    },
  });
  write(...transcript([...Array.from({ length: 32 }, (_, i) => i), "end"]));
  await expect(call).rejects.toMatchObject({ code: "deadline" });
  expect(count).toBe(32);
  expect(sent.map((f) => f.t)).toEqual(["request", "cancel"]);
});
it("rejects a delayed final drain after a valid reply", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { peer, write } = wire();
  const blocked = gate();
  const success = vi.fn();
  const call = peer
    .call("test.stream", null, {
      timeoutMs: 10,
      cancelGraceMs: 100,
      stream: { ...modelConsumer, consume: () => blocked.promise },
    })
    .then(success);
  write(...transcript([delta("first"), terminal]));
  now = 11;
  blocked.resolve();
  await expect(call).rejects.toMatchObject({ code: "deadline" });
  expect(success).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it("closes the channel on grace expiry if the provider cannot exit", async () => {
  vi.useFakeTimers();
  const forever = gate();
  const { caller } = modelPair(async function* () {
    await forever.promise;
    yield terminal;
  });
  const ctrl = new AbortController();
  const call = caller.call("test.stream", null, {
    stream: modelConsumer,
    signal: ctrl.signal,
    cancelGraceMs: 10,
  });
  await vi.advanceTimersByTimeAsync(0);
  ctrl.abort();
  const rejected = expect(call).rejects.toMatchObject({ code: "cancelled" });
  await vi.advanceTimersByTimeAsync(10);
  await rejected;
  expect(caller.closed).toBe(true);
});

it.each(["bytes", "events", "frames"] as const)(
  "rejects a single mismatched %s total",
  async (key) => {
    const { peer, write } = wire();
    const usage = vi.fn();
    const [batch, ok] = transcript([terminal]);
    const call = peer.call("test.stream", null, { stream: modelConsumer }).then(usage);
    write(batch, { ...ok, payload: { ...ok.payload, [key]: ok.payload[key] + 1 } });
    await expect(call).rejects.toMatchObject({ code: "invalid" });
    expect(usage).not.toHaveBeenCalled();
  },
);
it("refuses one continuation byte beyond the outstanding byte window", async () => {
  const { peer, write, sent } = wire();
  const blocked = gate();
  const consume = vi.fn(() => blocked.promise);
  const usage = vi.fn();
  const call = peer.call("test.stream", null, { stream: { ...consumer, consume } }).then(usage);
  const bytes = Buffer.concat([recordEncoder(limits)(1), recordEncoder(limits)("x".repeat(70000))]);
  for (let i = 0; i < 8; i++) write(data(bytes.subarray(i * 8192, (i + 1) * 8192), i + 1));
  expect(peer.closed).toBe(false);
  expect(sent.map((f) => f.t)).toEqual(["request"]);
  write(data(bytes.subarray(65536, 65537), 9));
  blocked.resolve();
  const rejected = expect(call).rejects.toMatchObject({ code: "invalid" });
  peer.close();
  await rejected;
  expect(consume).toHaveBeenCalledTimes(1);
  expect(usage).not.toHaveBeenCalled();
});
it("refuses the first grant returning two events for a single record", async () => {
  const writer = new StreamWriter(new AbortController(), () => {});
  await writer.append(recordEncoder(limits)("x".repeat(40000)));
  expect(() => writer.credit(32768, 2)).toThrow();
  writer.dispose();
});
it("demultiplexes distinct interleaved records and usage", async () => {
  const { peer, write } = wire();
  const first = vi.fn(),
    second = vi.fn();
  const a = peer.call("test.stream", null, { stream: { ...modelConsumer, consume: first } });
  const b = peer.call("test.stream", null, { stream: { ...modelConsumer, consume: second } });
  const other = { ...terminal, usage: { ...terminal.usage, outputTokens: 11 } };
  const left = Buffer.concat([delta("left"), terminal].map(recordEncoder(limits)));
  const right = Buffer.concat([delta("blue"), other].map(recordEncoder(limits)));
  const complete = (id: number, bytes: number): RpcFrame => ({
    ...reply,
    id,
    payload: { frames: 2, events: 2, bytes },
  });
  write(
    data(left.subarray(0, 35)),
    { ...data(right.subarray(0, 35)), id: 2 },
    { ...data(right.subarray(35), 2), id: 2 },
    complete(2, right.length),
    data(left.subarray(35), 2),
    complete(1, left.length),
  );
  await expect(Promise.all([a, b])).resolves.toEqual([terminal, other]);
  expect(first.mock.calls).toEqual([[delta("left")]]);
  expect(second.mock.calls).toEqual([[delta("blue")]]);
});
it.each(["invalid UTF-8", "deep JSON", "duplicate sequence"])(
  "rejects %s inside a complete transcript",
  async (kind) => {
    const { peer, write } = wire();
    const usage = vi.fn(),
      consume = vi.fn();
    const call = peer
      .call("test.stream", null, { stream: { ...modelConsumer, consume } })
      .then(usage);
    const json = kind === "deep JSON" ? `${"[".repeat(33)}1${"]".repeat(33)}` : '"x"';
    const raw = Buffer.alloc(4 + json.length);
    raw.writeUInt32BE(json.length);
    raw.write(json, 4);
    if (kind === "invalid UTF-8") raw[5] = 255;
    const tail = recordEncoder(limits)(terminal);
    write(data(raw), data(tail, kind === "duplicate sequence" ? 1 : 2), {
      ...reply,
      payload: { frames: 2, events: 2, bytes: raw.length + tail.length },
    });
    await expect(call).rejects.toMatchObject({ code: "invalid" });
    expect(usage).not.toHaveBeenCalled();
    expect(consume).toHaveBeenCalledTimes(kind === "duplicate sequence" ? 1 : 0);
  },
);
it("discards staged usage on abort after reply and suppresses later callbacks", async () => {
  const { peer, write, sent } = wire();
  const ctrl = new AbortController(),
    blocked = gate();
  const consume = vi.fn(() => blocked.promise),
    usage = vi.fn();
  const call = peer
    .call("test.stream", null, { signal: ctrl.signal, stream: { ...modelConsumer, consume } })
    .then(usage);
  write(...transcript([delta("one"), delta("two"), terminal]));
  ctrl.abort();
  blocked.resolve();
  await expect(call).rejects.toMatchObject({ code: "cancelled" });
  expect(consume.mock.calls).toEqual([[delta("one")]]);
  expect(usage).not.toHaveBeenCalled();
  expect(sent.map((f) => f.t)).toEqual(["request"]);
});

it("discards buffered data immediately when next rejects during blocked cleanup", async () => {
  vi.useFakeTimers();
  const entered = gate(),
    release = gate();
  let reads = 0;
  const { caller, frames } = modelPair(() => ({
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<ModelStreamEvent>> {
          if (++reads === 3) throw Error("producer failed");
          return { done: false, value: delta(String(reads)) };
        },
        async return(): Promise<IteratorResult<ModelStreamEvent>> {
          entered.resolve();
          await release.promise;
          throw new IsolatedRpcError("invalid");
        },
      };
    },
  }));
  const consume = vi.fn();
  const call = caller.call("test.stream", null, { stream: { ...modelConsumer, consume } });
  await entered.promise;
  const dataFrames = () => frames.filter((f) => f.t === "data").length;
  expect(dataFrames()).toBe(1);
  const armedAtFailure = vi.getTimerCount();
  await vi.advanceTimersByTimeAsync(16);
  const afterFailure = dataFrames();
  release.resolve();
  await expect(call).rejects.toMatchObject({ code: "failed" });
  expect(afterFailure).toBe(1);
  expect(armedAtFailure).toBe(2); // Only the two RPC deadlines remain.
  expect(consume.mock.calls).toEqual([[delta("1")]]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ["read", true],
  ["cleanup", true],
  ["read", false],
  ["cleanup", false],
] as const)(
  "retains admission when only %s has settled (cooperative %s)",
  async (first, cooperative) => {
    vi.useFakeTimers();
    const read = gate(),
      cleanup = gate();
    const next = vi.fn(async (): Promise<IteratorResult<ModelStreamEvent>> => {
      await read.promise;
      return { done: false, value: delta("late") };
    });
    const close = vi.fn(async (): Promise<IteratorResult<ModelStreamEvent>> => {
      await cleanup.promise;
      return { done: true, value: undefined };
    });
    const source = { [Symbol.asyncIterator]: () => ({ next, return: close }) };
    const { caller } = pair(
      (_, signal, writer) => writeModelStream(source, writer, signal, limits),
      1,
    );
    const ctrl = new AbortController(),
      consume = vi.fn();
    const call = caller.call("test.stream", null, {
      stream: { ...modelConsumer, consume },
      signal: ctrl.signal,
      cancelGraceMs: 100,
    });
    const rejected = expect(call).rejects.toMatchObject({ code: "cancelled" });
    await vi.advanceTimersByTimeAsync(0);
    expect(next).toHaveBeenCalledTimes(1);
    ctrl.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalledTimes(1);
    const [early, late] =
      first === "read" ? ([read, cleanup] as const) : ([cleanup, read] as const);
    early.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await expect(caller.call("other", null)).rejects.toMatchObject({ code: "overloaded" });
    if (cooperative) late.resolve();
    else await vi.advanceTimersByTimeAsync(100);
    await rejected;
    if (cooperative) await expect(caller.call("other", null)).resolves.toBe(42);
    else expect(caller.closed).toBe(true);
    expect(consume).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([11, 12])("uses the renewed hard-capped deadline for a drain at %i ms", async (at) => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { peer, write, sent } = wire();
  const blocked = gate();
  const call = peer.call("test.stream", null, {
    timeoutMs: 10,
    lease: { hardMs: 12 },
    stream: { ...modelConsumer, consume: () => blocked.promise },
  });
  now = 5;
  vi.advanceTimersByTime(5);
  expect(sent.at(-1)).toMatchObject({ t: "renew", timeoutMs: 7 });
  now = 8;
  write(...transcript([delta("first"), terminal]));
  now = at;
  blocked.resolve();
  if (at === 11) await expect(call).resolves.toEqual(terminal);
  else await expect(call).rejects.toMatchObject({ code: "deadline" });
  expect(vi.getTimerCount()).toBe(0);
});

it("requires a registered leased transfer in both directions for long terms", async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  const caller = new IsolatedRpcPeer(input, output, { lease: "grant", transfers: MODEL_TRANSFERS });
  peers.push(caller);
  const lease = { hardMs: 60_001 };
  for (const options of [{}, { stream: consumer }, { lease }, { lease, stream: consumer }]) {
    await expect(
      caller.call("invoke", null, { timeoutMs: 60_001, ...options }),
    ).rejects.toMatchObject({ code: "invalid" });
    if (!("lease" in options && "stream" in options)) {
      await expect(
        caller.call("model.stream", null, { timeoutMs: 60_001, ...options }),
      ).rejects.toMatchObject({ code: "invalid" });
    }
  }
  const request = {
    v: 1,
    t: "request",
    id: 1,
    method: "model.stream",
    payload: null,
    timeoutMs: 60_001,
  };
  const decode = (frame: unknown, transfers?: ReadonlyMap<string, number>) =>
    decodeFrame(Buffer.from(JSON.stringify(frame)), false, 60_000, transfers);
  expect(() => decode({ ...request, ...lease })).toThrow();
  expect(() => decode(request, MODEL_TRANSFERS)).toThrow();
  expect(() => decode({ ...request, method: "invoke" }, MODEL_TRANSFERS)).toThrow();
  expect(() => decode({ ...request, method: "invoke", ...lease }, MODEL_TRANSFERS)).toThrow();
  expect(() => decode({ ...request, hardMs: 60_000 }, MODEL_TRANSFERS)).toThrow();
  expect(() =>
    decode({ ...request, method: "model.listModels", hardMs: 300_001 }, MODEL_TRANSFERS),
  ).toThrow();
  expect(() => decode({ v: 1, t: "renew", id: 1, timeoutMs: 60_001 }, MODEL_TRANSFERS)).toThrow();
  expect(
    () => new IsolatedRpcPeer(output, input, { lease: "accept", transfers: MODEL_TRANSFERS }),
  ).toThrow();
  await expect(
    caller.call("model.listModels", null, {
      timeoutMs: 100,
      lease: { hardMs: 300_001 },
      stream: consumer,
    }),
  ).rejects.toMatchObject({ code: "invalid" });
});
it.each([...MODEL_TRANSFERS])(
  "renews %s beyond a long first term without extending its hard deadline",
  async (method, maximum) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const input = new PassThrough(),
      output = new PassThrough();
    const release = gate();
    let signal: AbortSignal | undefined;
    const handler: StreamHandler = async (_, s, writer) => {
      signal = s;
      await release.promise;
      await writer.append(recordEncoder(limits)("end"));
    };
    const caller = new IsolatedRpcPeer(input, output, {
      lease: "grant",
      transfers: MODEL_TRANSFERS,
    });
    const receiver = new IsolatedRpcPeer(output, input, {
      lease: "accept",
      transfers: MODEL_TRANSFERS,
      streams: new Map([...MODEL_TRANSFERS.keys()].map((name) => [name, handler])),
    });
    peers.push(caller, receiver);
    const hardMs = Math.min(150_000, maximum);
    const call = caller.call(method, null, {
      timeoutMs: 70_000,
      lease: { hardMs },
      stream: consumer,
    });
    const rejected = expect(call).rejects.toMatchObject({ code: "deadline" });
    await vi.advanceTimersByTimeAsync(hardMs - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(signal?.aborted).toBe(true);
    release.resolve();
  },
);

it.each([
  { at: 9, expected: "failed" },
  { at: 10, expected: "deadline" },
  { at: 11, expected: "deadline" },
  { at: 11, renewed: true, expected: "failed" },
  { at: 12, renewed: true, expected: "deadline" },
  { at: 11, cancel: true, expected: "cancelled" },
  { at: 11, unary: true, expected: "failed" },
])(
  "settles a remote error using the live transfer term ($at ms, $expected)",
  async ({ at, renewed, cancel, unary, expected }) => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { peer, write, sent } = wire(true);
    const controller = new AbortController();
    const call = peer.call(unary ? "ordinary" : "model.stream", null, {
      timeoutMs: 10,
      signal: controller.signal,
      cancelGraceMs: 50,
      ...(!unary && { lease: { hardMs: renewed ? 12 : 100 }, stream: consumer }),
    });
    const sibling = peer.call("other", null);
    if (renewed) {
      now = 5;
      vi.advanceTimersByTime(5);
      expect(sent.at(-1)).toMatchObject({ t: "renew", timeoutMs: 7 });
    }
    now = 8;
    if (!unary) write(data(end));
    if (cancel) controller.abort();
    now = at;
    write({ v: 1, t: "error", id: 1, code: "failed" });
    await expect(call).rejects.toMatchObject({ code: expected });
    expect(sent.filter((frame) => frame.t === "cancel")).toHaveLength(cancel ? 1 : 0);
    vi.advanceTimersByTime(60);
    write({ v: 1, t: "reply", id: 2, payload: "ok" });
    await expect(sibling).resolves.toBe("ok");
    expect(peer.closed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  },
);

function receivingTransfer() {
  const input = new PassThrough(),
    output = new PassThrough();
  const release = gate();
  let signal!: AbortSignal;
  const handler: StreamHandler = async (_, current) => {
    signal = current;
    await release.promise;
    throw new Error("late handler failure");
  };
  const peer = new IsolatedRpcPeer(input, output, {
    lease: "accept",
    transfers: new Map([["model.stream", 100]]),
    streams: new Map([["model.stream", handler]]),
    handle: () => "ok",
  });
  peers.push(peer);
  const write = (frame: RpcFrame) => input.write(encodeFrame(frame, 65536, 65536));
  const read = () =>
    new Promise<RpcFrame>((resolve) =>
      output.once("data", (buf: Buffer) => resolve(decodeFrame(buf.subarray(4), false, 60000))),
    );
  write({
    v: 1,
    t: "request",
    id: 1,
    method: "model.stream",
    payload: null,
    timeoutMs: 10,
    hardMs: 12,
  });
  return { write, read, release, signal };
}
it.each([
  { at: 9, expected: "failed" },
  { at: 10, expected: "deadline" },
  { at: 13, expected: "deadline" },
  { at: 13, cancel: true, expected: "cancelled" },
])(
  "checks a handler throw before clearing the transfer term ($at ms, $expected)",
  async ({ at, cancel, expected }) => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { write, read, release } = receivingTransfer();
    if (cancel) write({ v: 1, t: "cancel", id: 1, code: "cancelled" });
    const error = read();
    now = at;
    release.resolve();
    await expect(error).resolves.toMatchObject({ t: "error", id: 1, code: expected });
    const sibling = read();
    write({ v: 1, t: "request", id: 2, method: "other", timeoutMs: 10, payload: null });
    await expect(sibling).resolves.toMatchObject({ t: "reply", id: 2, payload: "ok" });
    expect(vi.getTimerCount()).toBe(0);
  },
);
it("clamps an incoming renewal to the hard end without a caller cancellation", async () => {
  vi.useFakeTimers();
  const { write, read, release, signal } = receivingTransfer();
  vi.advanceTimersByTime(5);
  write({ v: 1, t: "renew", id: 1, timeoutMs: 60_000 });
  vi.advanceTimersByTime(6);
  expect(signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(signal.reason).toMatchObject({ code: "deadline" });
  const error = read();
  release.resolve();
  await expect(error).resolves.toMatchObject({ t: "error", code: "deadline" });
  expect(vi.getTimerCount()).toBe(0);
});

it("installs one complete child transfer table without changing unary peers", () => {
  const create = (lease: "accept" | "grant") => {
    const peer = new IsolatedRpcPeer(new PassThrough(), new PassThrough(), { lease });
    peers.push(peer);
    return peer;
  };
  const child = create("accept");
  const table = new Map<string, StreamHandler>(
    [...MODEL_TRANSFERS.keys()].map((key) => [key, async () => {}]),
  );
  expect(() => create("grant").acceptTransfers(MODEL_TRANSFERS, table)).toThrow();
  expect(() => child.acceptTransfers(MODEL_TRANSFERS, new Map())).toThrow();
  const bad = new Map(MODEL_TRANSFERS);
  bad.set("model.embed", Number.MAX_SAFE_INTEGER);
  expect(() => child.acceptTransfers(bad, table)).toThrow();
  expect(() => child.acceptTransfers(MODEL_TRANSFERS, table)).not.toThrow();
  expect(() => child.acceptTransfers(MODEL_TRANSFERS, table)).toThrow();
});
