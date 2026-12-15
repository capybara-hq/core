import { DEVICE_SERVICE_MAX_MESSAGE, deviceServiceFilesDigest } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import {
  CODEC_CONTROL_BYTES,
  CODEC_CREDIT_BYTES,
} from "../../src/extensions/isolated/codecs/framing.js";
import {
  CODEC_SINK_MAX_BYTES,
  CodecInvocation,
  type CodecScope,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import {
  type DeviceCredit,
  DeviceProviderExchange,
} from "../../src/extensions/isolated/device-provider-exchange.js";
import * as rpcFrame from "../../src/extensions/isolated/rpc-frame.js";
import {
  jsonBytes,
  RpcByteChunk,
  type RpcRequest,
  VERSION,
} from "../../src/extensions/isolated/rpc-frame.js";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

const scope: CodecScope = {
  revision: "r",
  orgId: "o",
  role: "worker",
  mode: "org",
  lane: "lane",
  invocation: "i",
};
const live: CodecInvocation<unknown, unknown>[] = [];
afterEach(() => {
  for (const c of live.splice(0)) c.close();
});
function setup(replica = new CodecSinkBudget(), lane = new CodecSinkBudget()) {
  const controller = new AbortController();
  const check = vi.fn(async () => {});
  const time = { now: 1 };
  const codec = new CodecInvocation(scope, {
    now: () => time.now,
    maxReferences: 32,
    parentDeadline: 30000,
    maxTimeoutMs: 30000,
  });
  live.push(codec);
  const call = {
    revision: "r",
    orgId: "o",
    method: "readFile" as const,
    deviceId: "d",
    generation: "g",
    signal: controller.signal,
    check,
  };
  const exchange = new DeviceProviderExchange(codec, call, replica, lane);
  return { exchange, codec, controller, check, replica, lane, call, time };
}
function request(payload: unknown): RpcRequest {
  return { v: VERSION, t: "request", id: 1, method: "device.segment", payload, timeoutMs: 1000 };
}
function write(ticket: DeviceCredit, bytes: Uint8Array, final = true) {
  const header = { ...ticket, final };
  return request(bytes.length ? new RpcByteChunk(header, bytes) : header);
}
const raw = (size: number) => ({ field: "bytes" as const, size });
const bytes = Buffer.from("ok");
const push = (size = 2) => ({ direction: "push" as const, parts: [raw(size)], limit: size });
const pull = (data: Uint8Array = bytes) => ({
  direction: "pull" as const,
  parts: [{ ...raw(data.length), data }],
  limit: data.length,
});
function empty({ replica, lane, codec }: ReturnType<typeof setup>) {
  expect([replica.usedBytes, lane.usedBytes, codec.referenceCount]).toEqual([0, 0, 0]);
}
it("consumes the ticket before the first authorization wait and refuses concurrent pulls", async () => {
  const f = setup();
  const gate = barrier(),
    entered = barrier();
  f.check.mockImplementationOnce(async () => {
    entered.resolve();
    await gate.promise;
  });
  const { ticket } = f.exchange.open(pull());
  const first = f.exchange.receive(scope, request(ticket));
  await entered.promise;
  expect(f.codec.referenceCount).toBe(0);
  await expect(f.exchange.receive(scope, request(ticket))).rejects.toThrow();
  gate.resolve();
  const part = await first;
  expect(part).toBeInstanceOf(RpcByteChunk);
  expect((part as RpcByteChunk).bytes).toEqual(Uint8Array.from(bytes));
  await expect(f.exchange.receive(scope, request(ticket))).rejects.toThrow();
  f.exchange.close();
  empty(f);
});
it.each(["orgId", "revision", "invocation", "role", "lane", "mode"] as const)(
  "rejects a different %s without consuming the owner's credit",
  async (key) => {
    const f = setup();
    const { ticket } = f.exchange.open(push());
    await expect(
      f.exchange.receive({ ...scope, [key]: "wrong" }, write(ticket, bytes)),
    ).rejects.toThrow();
    expect(f.codec.referenceCount).toBe(1);
    f.codec.complete();
    empty(f);
  },
);
it("rejects another owner even on the same invocation", async () => {
  const f = setup();
  const other = new DeviceProviderExchange(
    f.codec,
    { ...f.call, deviceId: "other", generation: "other" },
    f.replica,
    f.lane,
  );
  const { ticket } = f.exchange.open(push());
  await expect(other.receive(scope, write(ticket, bytes))).rejects.toThrow();
  expect(f.codec.referenceCount).toBe(1);
  f.codec.close();
  empty(f);
});
it.each(["abort", "expiry", "close", "revoke"] as const)(
  "drops pending work on %s during authorization",
  async (reason) => {
    const f = setup(),
      gate = barrier(),
      entered = barrier();
    f.check.mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
      if (reason === "revoke") throw new Error("revoked");
    });
    const t = f.exchange.open(push());
    const pending = f.exchange.receive(scope, write(t.ticket, bytes));
    await entered.promise;
    if (reason === "abort") f.controller.abort();
    if (reason === "expiry") f.time.now = 30000;
    if (reason === "close") f.exchange.close();
    gate.resolve();
    await expect(pending).rejects.toThrow();
    await expect(t.take()).rejects.toThrow();
    empty(f);
  },
);
it("refuses an expired handle even when the invocation is still alive", async () => {
  const f = setup();
  const t = f.exchange.open({ ...push(), expiresAt: 3 });
  f.time.now = 4;
  await expect(f.exchange.receive(scope, write(t.ticket, bytes))).rejects.toThrow();
  f.exchange.close();
  empty(f);
});
it("caps live references across owners at sixteen and reclaims them on disconnect", () => {
  const f = setup();
  for (let i = 0; i < 16; i++) f.exchange.open(push());
  expect(f.codec.referenceCount).toBe(16);
  expect(() => f.exchange.open(push())).toThrow();
  f.controller.abort();
  f.exchange.close();
  empty(f);
});
it.each([0, 1, CODEC_CREDIT_BYTES, CODEC_SINK_MAX_BYTES, CODEC_SINK_MAX_BYTES + 1])(
  "delivers exactly %i bytes once and releases pages",
  async (size) => {
    const f = setup();
    const t = f.exchange.open(push(size));
    let ticket = t.ticket;
    const data = Buffer.alloc(size, 65);
    for (;;) {
      const end = Math.min(size, ticket.offset + CODEC_CREDIT_BYTES);
      const ack = await f.exchange.receive(
        scope,
        write(ticket, data.subarray(ticket.offset, end), end === size),
      );
      if (ack instanceof RpcByteChunk) throw Error("Unexpected pull");
      if (!ack.next) break;
      ticket = ack.next;
    }
    const [value] = await t.take();
    expect(Buffer.compare(value as Uint8Array, data)).toBe(0);
    await expect(t.take()).rejects.toThrow();
    empty(f);
  },
);
it.each([
  "offset",
  "source",
  "direction",
  "sequence",
  "field",
  "size",
  "extra",
  "final",
  "empty",
  "short",
  "excess",
  "large",
] as const)("rejects a malformed %s and never hands off a prefix", async (key) => {
  const f = setup(),
    t = f.exchange.open(push());
  const bad = write(
    t.ticket,
    key === "empty"
      ? Buffer.alloc(0)
      : key === "short"
        ? bytes.subarray(0, 1)
        : key === "large"
          ? Buffer.alloc(65537)
          : key === "excess"
            ? Buffer.alloc(3)
            : bytes,
    key !== "final",
  );
  if (["offset", "source", "sequence", "direction", "field", "size", "extra"].includes(key))
    Object.assign((bad.payload as RpcByteChunk).metadata as object, {
      [key]: key === "direction" ? "pull" : key === "field" ? "body" : 10,
    });
  await expect(f.exchange.receive(scope, bad)).rejects.toThrow();
  await expect(f.exchange.receive(scope, write(t.ticket, bytes))).rejects.toThrow();
  await expect(t.take()).rejects.toThrow();
  f.exchange.close();
  empty(f);
});
it("refuses a partial upload before delivery and closes on a mid-file disconnect", async () => {
  const f = setup(),
    t = f.exchange.open(push(3));
  await f.exchange.receive(scope, write(t.ticket, bytes, false));
  await expect(t.take()).rejects.toThrow();
  f.codec.close();
  empty(f);
});
it("charges all copies before accepting a transfer and returns partial reservations", () => {
  const f = setup(new CodecSinkBudget(5));
  expect(() => f.exchange.open(push(5))).toThrow(expect.objectContaining({ code: "overloaded" }));
  empty(f);
  const blocked = setup(new CodecSinkBudget(), new CodecSinkBudget(1));
  expect(() => blocked.exchange.open(push())).toThrow(
    expect.objectContaining({ code: "overloaded" }),
  );
  empty(blocked);
  expect(() => f.exchange.open({ ...push(3), limit: 2 })).toThrow();
  empty(f);
});
it("accounts for the complete control envelope", () => {
  const f = setup();
  const frame = request("");
  const limit = CODEC_CONTROL_BYTES - jsonBytes(frame, CODEC_CONTROL_BYTES);
  expect(() => f.exchange.control({ ...frame, payload: "x".repeat(limit) })).not.toThrow();
  expect(() => f.exchange.control({ ...frame, payload: "x".repeat(limit + 1) })).toThrow();
});
it("preserves split UTF-8 and checks aggregate output bounds", async () => {
  const f = setup();
  const parts = [
    { field: "stdout" as const, size: 3 },
    { field: "stderr" as const, size: 0 },
  ];
  expect(() => f.exchange.open({ direction: "push", parts, limit: 2 })).toThrow();
  const t = f.exchange.open({ direction: "push", parts, limit: 3 });
  const data = Buffer.from("界");
  const a = await f.exchange.receive(scope, write(t.ticket, data.subarray(0, 1), false));
  if (a instanceof RpcByteChunk || !a.next) throw Error("Missing continuation");
  const b = await f.exchange.receive(scope, write(a.next, data.subarray(1)));
  if (b instanceof RpcByteChunk || !b.next) throw Error("Missing next field");
  await f.exchange.receive(scope, write(b.next, Buffer.alloc(0)));
  expect(await t.take()).toEqual(["界", ""]);
  empty(f);
});
it("rejects machine credentials spanning segments in either direction", async () => {
  const f = setup(),
    token = Buffer.from(`cap_dev_${"A".repeat(43)}`);
  expect(() => f.exchange.open(pull(token))).toThrow();
  const t = f.exchange.open(push(token.length));
  const a = await f.exchange.receive(scope, write(t.ticket, token.subarray(0, 5), false));
  if (a instanceof RpcByteChunk || !a.next) throw Error("Missing continuation");
  await expect(f.exchange.receive(scope, write(a.next, token.subarray(5)))).rejects.toThrow();
  await expect(t.take()).rejects.toThrow();
  empty(f);
});
it("uses one ordered cursor for a file set and verifies its entire digest", async () => {
  const files = { a: bytes, b: Buffer.from("no") };
  const parts = Object.keys(files).map((path) => ({ field: "file" as const, path, size: 2 }));
  for (const valid of [false, true]) {
    const f = setup();
    const t = f.exchange.open({
      direction: "push",
      parts,
      limit: 4,
      digest: deviceServiceFilesDigest(files),
    });
    expect(f.codec.referenceCount).toBe(1);
    const a = await f.exchange.receive(scope, write(t.ticket, bytes));
    if (a instanceof RpcByteChunk || !a.next) throw Error("Missing continuation");
    expect(a.next.source).toBe(1);
    const last = f.exchange.receive(scope, write(a.next, valid ? files.b : bytes));
    if (valid) {
      await last;
      expect(await t.take()).toHaveLength(2);
    } else {
      await expect(last).rejects.toThrow();
      await expect(t.take()).rejects.toThrow();
    }
    empty(f);
  }
});

it("does not extend credit expiry across authorization or final handoff", async () => {
  const f = setup();
  const t = f.exchange.open({ ...push(), expiresAt: 15 });
  f.check.mockImplementationOnce(async () => {
    f.time.now = 15;
  });
  await expect(f.exchange.receive(scope, write(t.ticket, bytes))).rejects.toThrow();
  empty(f);
  const u = f.exchange.open({ ...push(), expiresAt: 30 });
  await f.exchange.receive(scope, write(u.ticket, bytes));
  f.time.now = 31;
  await expect(u.take()).rejects.toThrow();
  empty(f);
});
it("does not let a trailing segment turn an invalid upload into an effect", async () => {
  const f = setup(),
    t = f.exchange.open(push());
  const frame = write(t.ticket, bytes);
  await f.exchange.receive(scope, frame);
  await expect(f.exchange.receive(scope, frame)).rejects.toThrow();
  await expect(t.take()).rejects.toThrow();
  empty(f);
});
it("rejects an invalid metadata page including an escaped machine token before handoff", async () => {
  for (const body of ["{", `["cap_dev_\\u0041${"A".repeat(42)}"]`, '{"entries":42}']) {
    const f = setup(),
      data = Buffer.from(body);
    const t = f.exchange.open({
      direction: "push",
      parts: [{ field: "metadata", size: data.length }],
      limit: data.length,
      validatePage: (v: unknown) => Array.isArray(v),
    });
    await expect(f.exchange.receive(scope, write(t.ticket, data))).rejects.toThrow();
    await expect(t.take()).rejects.toThrow();
    empty(f);
  }
});
it("reserves the shared replica ceiling and never overcommits a lane", () => {
  const budget = new CodecSinkBudget();
  expect(budget.limitBytes).toBe(256 * 1024 * 1024);
  expect(budget.reserve(budget.limitBytes - 8)).toBe(true);
  const f = setup(budget),
    g = setup(budget);
  const t = f.exchange.open(push(2));
  expect(budget.usedBytes).toBe(budget.limitBytes);
  expect(() => g.exchange.open(push(1))).toThrow(expect.objectContaining({ code: "overloaded" }));
  t.close();
  budget.release(budget.limitBytes - 8);
  empty(f);
  empty(g);
});
it("reassembles the last UTF-8 code point across a full page boundary", async () => {
  const f = setup(),
    data = Buffer.from(`${"A".repeat(CODEC_CREDIT_BYTES - 1)}界`);
  const t = f.exchange.open({
    direction: "push",
    parts: [{ field: "stdout", size: data.length }],
    limit: data.length,
  });
  const a = await f.exchange.receive(
    scope,
    write(t.ticket, data.subarray(0, CODEC_CREDIT_BYTES), false),
  );
  if (a instanceof RpcByteChunk || !a.next) throw Error("Missing continuation");
  await f.exchange.receive(scope, write(a.next, data.subarray(CODEC_CREDIT_BYTES)));
  expect(await t.take()).toEqual([data.toString()]);
  empty(f);
});
it("counts the original output bytes before UTF-8 replacement expansion", async () => {
  const f = setup();
  const t = f.exchange.open({ direction: "push", parts: [{ field: "stderr", size: 1 }], limit: 1 });
  await f.exchange.receive(scope, write(t.ticket, Uint8Array.of(255)));
  expect(await t.take()).toEqual(["�"]);
  empty(f);
});
it("bounds ordered descriptors even for zero-length files", () => {
  const f = setup();
  expect(() =>
    f.exchange.open({
      direction: "push",
      parts: [{ field: "file", path: "a".repeat(CODEC_CONTROL_BYTES), size: 0 }],
      digest: deviceServiceFilesDigest({ a: bytes }),
      limit: 0,
    }),
  ).toThrow();
  empty(f);
});
it("checks the ordered page schema before handing off metadata", async () => {
  const f = setup();
  const pages = [Buffer.from('["a"]'), Buffer.from('["b"]')] as const;
  const t = f.exchange.open({
    direction: "push",
    parts: pages.map((data) => ({ field: "metadata", size: data.length })),
    limit: 10,
    validatePage: (value, i) =>
      Array.isArray(value) && value.length === 1 && value[0] === ["a", "b"][i],
  });
  const a = await f.exchange.receive(scope, write(t.ticket, pages[0]));
  if (a instanceof RpcByteChunk || !a.next) throw Error("Missing continuation");
  await f.exchange.receive(scope, write(a.next, pages[1]));
  expect(await t.take()).toEqual(['["a"]', '["b"]']);
  empty(f);
});
it("rejects aggregate message overflow and negotiated frame overflow before reserving", () => {
  const f = setup();
  expect(() =>
    f.exchange.open({
      direction: "push",
      parts: [
        { field: "message", size: DEVICE_SERVICE_MAX_MESSAGE },
        { field: "message", size: 1 },
      ],
      limit: DEVICE_SERVICE_MAX_MESSAGE + 1,
    }),
  ).toThrow();
  expect(() =>
    f.exchange.open({ direction: "push", parts: [{ field: "frame", size: 1025 }], limit: 1024 }),
  ).toThrow();
  empty(f);
});

const pullSize = CODEC_CREDIT_BYTES * 2;
const pullBudget = pullSize + CODEC_CREDIT_BYTES;
it.each(["replica", "lane"])("refuses a multi-page pull one byte below the %s budget", (budget) => {
  const f = setup(
    new CodecSinkBudget(pullBudget - Number(budget === "replica")),
    new CodecSinkBudget(pullBudget - Number(budget === "lane")),
  );
  expect(() => f.exchange.open(pull(Buffer.alloc(pullSize)))).toThrow(
    expect.objectContaining({ code: "overloaded" }),
  );
  empty(f);
});

it("validates pull pages without allocating an encoded binary frame", async () => {
  const f = setup(new CodecSinkBudget(pullBudget), new CodecSinkBudget(pullBudget));
  const t = f.exchange.open(pull(Buffer.alloc(pullSize)));
  const scratch = vi.spyOn(Buffer, "allocUnsafe");
  try {
    const reply = await f.exchange.receive(scope, request(t.ticket));
    expect(reply).toBeInstanceOf(RpcByteChunk);
    expect(scratch.mock.calls.filter(([size]) => size >= CODEC_CREDIT_BYTES)).toEqual([]);
  } finally {
    scratch.mockRestore();
    t.close();
  }
  empty(f);
});

it.each(["success", "abort", "invalid"])(
  "holds multi-page pull budgets through validation and releases once on %s",
  async (outcome) => {
    const f = setup(new CodecSinkBudget(pullBudget), new CodecSinkBudget(pullBudget));
    const replica = vi.spyOn(f.replica, "release");
    const lane = vi.spyOn(f.lane, "release");
    const snapshots: number[][] = [];
    const measure = rpcFrame.jsonBytes;
    const sizing = vi.spyOn(rpcFrame, "jsonBytes").mockImplementation((value, limit) => {
      if (value && typeof value === "object" && "t" in value && value.t === "reply") {
        snapshots.push([f.replica.usedBytes, f.lane.usedBytes]);
        if (outcome === "invalid" && snapshots.length === 2) return limit + 1;
      }
      return measure(value, limit);
    });
    try {
      const data = Buffer.alloc(pullSize, 1);
      data.fill(2, CODEC_CREDIT_BYTES);
      const t = f.exchange.open(pull(data));
      const first = await f.exchange.receive(scope, request(t.ticket));
      if (!(first instanceof RpcByteChunk) || !first.metadata.next)
        throw Error("Missing pull continuation");
      expect(Buffer.compare(first.bytes, data.subarray(0, CODEC_CREDIT_BYTES))).toBe(0);
      expect(replica).not.toHaveBeenCalled();
      expect(lane).not.toHaveBeenCalled();
      if (outcome === "abort") {
        f.controller.abort();
        await expect(f.exchange.receive(scope, request(first.metadata.next))).rejects.toThrow();
      } else {
        const last = f.exchange.receive(scope, request(first.metadata.next));
        if (outcome === "invalid") await expect(last).rejects.toThrow();
        else {
          const reply = await last;
          if (!(reply instanceof RpcByteChunk)) throw Error("Missing final page");
          expect(reply.metadata.next).toBeNull();
          expect(Buffer.compare(reply.bytes, data.subarray(CODEC_CREDIT_BYTES))).toBe(0);
        }
      }
      empty(f);
      t.close();
      f.exchange.close();
      expect(replica.mock.calls).toEqual([[pullBudget]]);
      expect(lane.mock.calls).toEqual([[pullBudget]]);
      expect(snapshots).toEqual(Array(outcome === "abort" ? 1 : 2).fill([pullBudget, pullBudget]));
    } finally {
      sizing.mockRestore();
      replica.mockRestore();
      lane.mockRestore();
    }
  },
);
