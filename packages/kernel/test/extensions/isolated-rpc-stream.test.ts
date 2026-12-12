import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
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
  vi.useRealTimers();
});
function pair(handler: StreamHandler) {
  const input = new PassThrough(),
    output = new PassThrough();
  const frames: RpcFrame[] = [];
  for (const pipe of [input, output])
    pipe.on("data", (buf: Buffer) =>
      frames.push(decodeFrame(buf.subarray(4), readFrameHeader(buf).binary, 60000)),
    );
  const caller = new IsolatedRpcPeer(input, output);
  const child = new IsolatedRpcPeer(output, input, {
    streams: new Map([["test.stream", handler]]),
    handle: () => 42,
  });
  peers.push(caller, child);
  return { caller, child, frames };
}
it("holds the event window until consumption and renews at half use", async () => {
  const blocked = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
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
  const blocked = Promise.withResolvers<void>(),
    ended = Promise.withResolvers<void>(),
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
const reply: RpcFrame = {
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
