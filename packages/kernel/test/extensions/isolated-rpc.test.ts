import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import {
  childIngressLimits,
  createChildIngress,
  laneIngressFactor,
} from "../../src/extensions/isolated/child-ingress.js";
import {
  diagnosticCall,
  diagnosticCallContext,
  diagnosticClock,
  isolationStageDiagnostics,
  publishStage,
  stageStamp,
} from "../../src/extensions/isolated/diagnostics.js";
import { IsolatedExtensionQuota } from "../../src/extensions/isolated/lanes.js";
import {
  createRpcBudget,
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE,
  IsolatedRpcError,
  IsolatedRpcPeer,
  MAX_ISOLATED_RPC_WAITS,
  RpcByteChunk,
  type RpcHandler,
} from "../../src/extensions/isolated/rpc.js";
import * as framing from "../../src/extensions/isolated/rpc-frame.js";
import type { StreamWriter } from "../../src/extensions/isolated/rpc-stream.js";
import { serviceUploadSignal, transfers } from "../../src/extensions/isolated/service-upload.js";

const peers: IsolatedRpcPeer[] = [];
afterEach(() => {
  for (const peer of peers.splice(0)) peer.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function pair(handle: RpcHandler, options?: ConstructorParameters<typeof IsolatedRpcPeer>[2]) {
  const one = new PassThrough();
  const two = new PassThrough();
  const caller = new IsolatedRpcPeer(one, two, options);
  const receiver = new IsolatedRpcPeer(two, one, { handle });
  peers.push(caller, receiver);
  return { caller, receiver, one, two };
}

function gate() {
  let open!: () => void;
  const done = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, done };
}

function header(length: number) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(length);
  return out;
}

describe("isolated extension RPC", () => {
  it("dispatches method data and correlates concurrent replies", async () => {
    const release = gate();
    const { caller } = pair(async (method, payload) => {
      if (method === "test.slow") await release.done;
      return { method, payload };
    });
    const slow = caller.call("test.slow", 1);
    await expect(caller.call("test.fast", 2)).resolves.toEqual({
      method: "test.fast",
      payload: 2,
    });
    release.open();
    await expect(slow).resolves.toEqual({ method: "test.slow", payload: 1 });
  });

  it("rejects oversized frames on the header without receiving the body", async () => {
    const handle = vi.fn();
    const input = new PassThrough();
    const output = new PassThrough();
    const closed = gate();
    const onClose = vi.fn(() => closed.open());
    const peer = new IsolatedRpcPeer(input, output, {
      handle,
      onClose,
      limits: { frameBytes: 256 },
    });
    peers.push(peer);
    const length = header(257);
    input.write(length.subarray(0, 2));
    expect(peer.closed).toBe(false);
    input.write(length.subarray(2));
    await closed.done;
    expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ code: "invalid" }), "protocol");
    expect(handle).not.toHaveBeenCalled();
  });

  it("fails closed on an unknown frame field before dispatch", async () => {
    const handle = vi.fn();
    const { receiver, two } = pair(handle);
    const frame = Buffer.from(
      JSON.stringify({
        v: 1,
        t: "request",
        id: 1,
        method: "ok",
        payload: 1,
        timeoutMs: 50,
        orgId: "unexpected",
      }),
    );
    two.write(Buffer.concat([header(frame.length), frame]));
    expect(receiver.closed).toBe(true);
    expect(handle).not.toHaveBeenCalled();
  });

  it("aborts a running handler and rejects with a safe cancellation code", async () => {
    const started = gate();
    const cancelled = gate();
    const { caller } = pair(async (_method, _payload, signal) => {
      signal.addEventListener("abort", cancelled.open, { once: true });
      started.open();
      await cancelled.done;
      return null;
    });
    const signal = new AbortController();
    const call = caller.call("test.wait", null, { signal: signal.signal });
    await started.done;
    signal.abort(new Error("private abort reason"));
    await expect(call).rejects.toMatchObject({ code: "cancelled" });
    await cancelled.done;
    expect(caller.closed).toBe(false);
  });

  it("aborts on deadline and closes pending calls on EOF", async () => {
    vi.useFakeTimers();
    const started = gate();
    const cancelled = gate();
    const { caller, one } = pair(async (_method, _payload, signal) => {
      signal.addEventListener("abort", cancelled.open, { once: true });
      started.open();
      return new Promise<never>(() => {});
    });
    const call = caller.call("test.deadline", null, { timeoutMs: 20 });
    const rejection = expect(call).rejects.toMatchObject({ code: "deadline" });
    await started.done;
    await vi.advanceTimersByTimeAsync(20);
    await rejection;
    await cancelled.done;
    const pending = caller.call("test.pending", null);
    one.end();
    await expect(pending).rejects.toMatchObject({ code: "closed" });
  });

  it("refuses excess pending calls and never forwards private handler errors", async () => {
    const release = gate();
    const { caller } = pair(
      async () => {
        await release.done;
        throw new Error("private handler detail");
      },
      { limits: { inFlight: 1 } },
    );
    const pending = caller.call("test.first", null);
    await expect(caller.call("test.second", null)).rejects.toMatchObject({ code: "overloaded" });
    release.open();
    await expect(pending).rejects.toMatchObject({
      code: "failed",
      message: "Isolated RPC handler failed",
    });
  });

  it("counts waiting requests apart, so they never take the other requests' slots (#1859 L2)", async () => {
    const release = gate();
    const one = new PassThrough();
    const two = new PassThrough();
    // the child: plenty of outgoing room; the kernel: one ordinary request and two waits
    const refused: string[] = [];
    const child = new IsolatedRpcPeer(one, two, { limits: { inFlight: 8 } });
    const kernel = new IsolatedRpcPeer(two, one, {
      limits: { inFlight: 1 },
      onOverloaded: (cause, method) => refused.push(`${cause}/${method}`),
      waits: { methods: new Set(["broker.http.wait", "broker.http.ws.receive"]), inFlight: 2 },
      handle: async (method) => {
        if (method !== "broker.other") await release.done;
        return method;
      },
    });
    peers.push(child, kernel);
    const waits = [
      child.call("broker.http.wait", null),
      child.call("broker.http.ws.receive", null),
    ];
    // both waits are held, and an ordinary request still gets its slot
    await expect(child.call("broker.other", null)).resolves.toBe("broker.other");
    // a third wait is over the wait slots
    await expect(child.call("broker.http.wait", null)).rejects.toMatchObject({
      code: "overloaded",
    });
    expect(refused).toEqual(["in_flight/broker.http.wait"]);
    release.open();
    await expect(Promise.all(waits)).resolves.toEqual([
      "broker.http.wait",
      "broker.http.ws.receive",
    ]);
    // the ceiling: two waits per stream of the largest lane, plus one per request subscription
    expect(MAX_ISOLATED_RPC_WAITS).toBe(2_048 + ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE);
    expect(
      () =>
        new IsolatedRpcPeer(new PassThrough(), new PassThrough(), {
          waits: { methods: new Set(), inFlight: MAX_ISOLATED_RPC_WAITS + 1 },
        }),
    ).toThrow();
  });

  it("carries one bounded binary chunk with JSON metadata in each direction", async () => {
    const original = new Uint8Array([0x00, 0xff, 0x1b, 0xfd]);
    const { caller } = pair((_method, payload) => {
      expect(payload).toBeInstanceOf(RpcByteChunk);
      if (!(payload instanceof RpcByteChunk)) throw new Error("Expected bytes");
      expect(payload.metadata).toEqual({ handle: "write" });
      expect(Buffer.from(payload.bytes)).toEqual(Buffer.from(original));
      return new RpcByteChunk({ eof: false }, payload.bytes.subarray(1));
    });
    const result = await caller.call("test.chunk", new RpcByteChunk({ handle: "write" }, original));
    expect(result).toBeInstanceOf(RpcByteChunk);
    if (!(result instanceof RpcByteChunk)) throw new Error("Expected bytes");
    expect(result.metadata).toEqual({ eof: false });
    expect(Buffer.from(result.bytes)).toEqual(Buffer.from(original.subarray(1)));
  });

  it("backpressures binary replies while the ingress bucket refills", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const headerReads = vi.spyOn(framing, "readFrameHeader");
    const bodyParses = vi.spyOn(framing, "decodeFrame");
    const reply = new RpcByteChunk({ eof: false }, new Uint8Array(220));
    const budget = createRpcBudget({ framesPerSecond: 32, bytesPerSecond: 400 });
    const { caller, one } = pair(() => reply, { budget });
    await expect(caller.call("test.first", null)).resolves.toMatchObject({
      metadata: reply.metadata,
    });
    const second = caller.call("test.second", null);
    const expected = expect(second).resolves.toMatchObject({ metadata: reply.metadata });
    await vi.advanceTimersByTimeAsync(0);
    expect(one.isPaused()).toBe(true);
    expect(caller.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await expected;
    expect(one.isPaused()).toBe(false);
    expect(headerReads).toHaveBeenCalledTimes(4);
    expect(bodyParses).toHaveBeenCalledTimes(4);
  });

  it.each(["standard", "stream"] as const)(
    "sustains the %s lane class frame rate and pauses only when the local allowance is exhausted",
    async (laneClass) => {
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      const input = new PassThrough();
      const output = new PassThrough();
      const ingress = createChildIngress();
      const limits = childIngressLimits(STANDARD_CAPACITY, laneClass);
      ingress.raise(limits);
      const receiver = new IsolatedRpcPeer(input, output, { budget: ingress.budget });
      peers.push(receiver);
      const frameBytes = 256 * 1024;
      input.write(
        framing.encodeFrame(
          { v: 1, t: "request", id: 1, method: "test.begin", payload: null, timeoutMs: 100 },
          frameBytes,
          frameBytes,
        ),
      );
      await vi.advanceTimersByTimeAsync(1_000);

      const frame = framing.encodeFrame({ v: 1, t: "cancel", id: 1 }, frameBytes, frameBytes);
      const frames = (count: number) => Buffer.concat(Array<Buffer>(count).fill(frame));
      const laneRate = STANDARD_CAPACITY.ingressFramesPerSecond * laneIngressFactor(laneClass);
      const secondOfFrames = frames(laneRate);
      for (let second = 0; second < 3; second++) {
        input.write(secondOfFrames);
        expect(input.isPaused()).toBe(false);
        await vi.advanceTimersByTimeAsync(1_000);
      }

      input.write(frames(limits.framesPerSecond));
      expect(input.isPaused()).toBe(false);
      input.write(frame);
      expect(input.isPaused()).toBe(true);
      expect(receiver.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(input.isPaused()).toBe(false);
    },
  );

  it("rejects deeply nested payloads before dispatch", () => {
    const handle = vi.fn();
    const { receiver, two } = pair(handle);
    let payload: unknown = "leaf";
    for (let index = 0; index < 60; index++) payload = [payload];
    const frame = Buffer.from(
      JSON.stringify({ v: 1, t: "request", id: 1, method: "ok", payload, timeoutMs: 50 }),
    );
    two.write(Buffer.concat([header(frame.length), frame]));
    expect(receiver.closed).toBe(true);
    expect(handle).not.toHaveBeenCalled();
  });

  it("bounds buffered bytes when a peer stops reading", async () => {
    const input = new PassThrough();
    const output = new Writable({ write: () => {} });
    const peer = new IsolatedRpcPeer(input, output, { limits: { writeBytes: 150 } });
    peers.push(peer);
    const pending = peer.call("test.blocked", "one");
    const rejection = expect(pending).rejects.toMatchObject({ code: "closed" });
    await expect(peer.call("test.later", "two")).rejects.toMatchObject({ code: "overloaded" });
    expect(output.writableLength).toBeLessThanOrEqual(150);
    peer.close();
    await rejection;
  });

  it("waits for a cancelled handler to settle and keeps sibling calls alive", async () => {
    const started = gate();
    const aborted = gate();
    const release = gate();
    const { caller } = pair(async (method, _payload, signal) => {
      if (method === "test.slow") {
        signal.addEventListener("abort", aborted.open, { once: true });
        started.open();
        await release.done;
      }
      return method;
    });
    const controller = new AbortController();
    const slow = caller.call("test.slow", null, {
      signal: controller.signal,
      cancelGraceMs: 500,
    });
    const cancelled = expect(slow).rejects.toMatchObject({ code: "cancelled" });
    let settled = false;
    void slow.catch(() => {
      settled = true;
    });
    await started.done;
    controller.abort();
    await aborted.done;
    await expect(caller.call("test.sibling", null)).resolves.toBe("test.sibling");
    expect(settled).toBe(false);
    release.open();
    await cancelled;
    expect(caller.closed).toBe(false);
  });

  it("closes a lane when the cancelled handler fails to settle during grace", async () => {
    vi.useFakeTimers();
    const started = gate();
    const { caller } = pair(() => {
      started.open();
      return new Promise<never>(() => {});
    });
    const controller = new AbortController();
    const slow = caller.call("test.slow", null, {
      signal: controller.signal,
      cancelGraceMs: 500,
    });
    const cancelled = expect(slow).rejects.toMatchObject({ code: "cancelled" });
    await started.done;
    controller.abort();
    await vi.advanceTimersByTimeAsync(499);
    expect(caller.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await cancelled;
    expect(caller.closed).toBe(true);
  });

  it("refuses an over-budget request while keeping the peer alive", async () => {
    let now = 0;
    const requestBudget = createRpcBudget({
      framesPerSecond: 1,
      bytesPerSecond: 1024,
      now: () => now,
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const caller = new IsolatedRpcPeer(output, input);
    const refused: string[] = [];
    const receiver = new IsolatedRpcPeer(input, output, {
      requestBudget,
      handle: () => true,
      onOverloaded: (cause, method) => refused.push(`${cause}/${method}`),
    });
    peers.push(caller, receiver);

    await expect(caller.call("test.first", null)).resolves.toBe(true);
    await expect(caller.call("test.second", null)).rejects.toMatchObject({ code: "overloaded" });
    expect(receiver.closed).toBe(false);
    // The rejection metrics hear why the request was refused.
    expect(refused).toEqual(["budget/test.second"]);
    now = 1_000;
    await expect(caller.call("test.later", null)).resolves.toBe(true);
  });
});

describe("service upload request quota (#2485)", () => {
  function depleted() {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const capacity = { ...STANDARD_CAPACITY, ingressBytesPerSecond: 200_000 };
    const quota = new IsolatedExtensionQuota(() => capacity);
    const acquire = () => {
      const lease = quota.process("serving");
      if (!lease) throw Error("Missing lease");
      const { waitForUpload } = lease.requestBudget;
      if (!waitForUpload) throw Error("Missing upload scheduler");
      return { ...lease.requestBudget, waitForUpload };
    };
    const a = acquire();
    const b = acquire();
    expect(a.take(100_000)).toBe(true);
    return { capacity, a, b };
  }

  it("charges each upload once in shared FIFO order, including a later smaller frame", async () => {
    const { a, b } = depleted();
    const signal = new AbortController().signal;
    const order: number[] = [];
    const first = a.waitForUpload(80_000, signal).then(() => order.push(1));
    await vi.advanceTimersByTimeAsync(100);
    expect(b.take(10_000, true)).toBe(false);
    const next = b.waitForUpload(10_000, signal).then(() => order.push(2));
    await vi.advanceTimersByTimeAsync(700);
    expect(order).toEqual([1]);
    expect(a.take(1)).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([first, next]);
    expect(order).toEqual([1, 2]);
    expect(b.take(1)).toBe(false);
  });

  it("applies a lower live limit, drops impossible frames and removes a cancelled head", async () => {
    const { a, b, capacity } = depleted();
    const ctrl = new AbortController();
    const signal = new AbortController().signal;
    const cancelled = expect(a.waitForUpload(90_000, ctrl.signal)).rejects.toMatchObject({
      code: "cancelled",
    });
    const impossible = expect(b.waitForUpload(70_000, signal)).rejects.toMatchObject({
      code: "overloaded",
    });
    const last = b.waitForUpload(5_000, signal);
    await vi.advanceTimersByTimeAsync(100);
    capacity.ingressBytesPerSecond = 100_000;
    ctrl.abort();
    await Promise.all([cancelled, impossible, last]);
    expect(a.take(1)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds the queue and releases every waiter on cancellation", async () => {
    const { a } = depleted();
    const controllers = Array.from({ length: 32 }, () => new AbortController());
    const waiting = controllers.map((c) =>
      expect(a.waitForUpload(100_000, c.signal)).rejects.toMatchObject({ code: "cancelled" }),
    );
    await expect(a.waitForUpload(1, new AbortController().signal)).rejects.toMatchObject({
      code: "overloaded",
    });
    for (const c of controllers) c.abort();
    await Promise.all(waiting);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("restricts writes and final service callbacks to the invocation holding the files", () => {
    const { signal } = new AbortController();
    const scope = { mode: "org" as const, signal };
    const invocations = new Map([
      ["live", scope],
      ["other", { ...scope }],
    ]);
    const entry = {
      kind: "files" as const,
      data: new Uint8Array(1),
      offset: 0,
      taken: false,
      release: () => undefined,
    };
    transfers.set(scope, new Map([["id", entry]]));
    const classify = (method: string, args: unknown[], invocation = "live") => {
      const env = { args, invocation };
      return serviceUploadSignal(
        invocations,
        `broker.deviceAccess.${method}`,
        method === "write" ? new RpcByteChunk(env, entry.data) : env,
      );
    };
    expect(classify("openUpload", [{ files: true, size: 1, call: {} }])).toBe(signal);
    expect(classify("openUpload", [{ size: 1 }])).toBeUndefined();
    expect(classify("write", ["id", 0])).toBe(signal);
    expect(classify("write", ["id", 0], "other")).toBeUndefined();
    expect(classify("close", ["id"])).toBe(signal);
    expect(classify("request", [{ upload: "id" }])).toBeUndefined();
    expect(classify("ensureService", [{ upload: "id" }])).toBe(signal);
    expect(classify("ensureHostService", [{ upload: "id" }])).toBe(signal);
    entry.taken = true;
    expect(classify("write", ["id", 0])).toBeUndefined();
  });

  it("keeps replies and cancellation live while file callbacks wait before dispatch", async () => {
    const { a } = depleted();
    const input = new PassThrough();
    const output = new PassThrough();
    const scope = new AbortController();
    const handle = vi.fn(() => true);
    const caller = new IsolatedRpcPeer(output, input, { handle: () => "reply" });
    const receiver = new IsolatedRpcPeer(input, output, {
      requestBudget: a,
      uploadSignal: (method) => (method === "test.file" ? scope.signal : undefined),
      handle,
    });
    peers.push(caller, receiver);
    const stop = new AbortController();
    const first = expect(
      caller.call("test.file", 1, { signal: stop.signal }),
    ).rejects.toMatchObject({ code: "cancelled" });
    await expect(caller.call("test.other", null)).rejects.toMatchObject({ code: "overloaded" });
    await expect(receiver.call("test.reverse", null)).resolves.toBe("reply");
    stop.abort();
    await first;
    const second = expect(caller.call("test.file", 2)).rejects.toMatchObject({ code: "cancelled" });
    await expect(receiver.call("test.reverse", null)).resolves.toBe("reply");
    scope.abort();
    await second;
    expect(handle).not.toHaveBeenCalled();
    expect(receiver.closed).toBe(false);
  });
});

describe("checkout waits on the terminal frame (#1519)", () => {
  /** A handler that attaches `waits`, then answers, fails or waits for its cancellation. */
  function attaching(waits: number[], outcome: "answer" | "fail" | "cancelled") {
    const started = gate();
    const handle: RpcHandler = async (_method, _payload, signal, terminal) => {
      terminal.pgAcquire = waits;
      started.open();
      if (outcome === "answer") return "ok";
      if (outcome === "fail") throw new Error("private failure");
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      throw new Error("aborted");
    };
    return { handle, started };
  }

  it("delivers them from an answer, an error and a cancellation within the grace", async () => {
    const seen: (readonly number[])[] = [];
    const pgAcquire = ({ samples }: { samples: readonly number[] }) => seen.push(samples);
    const answer = attaching([0.001], "answer");
    await expect(pair(answer.handle).caller.call("test.ok", null, { pgAcquire })).resolves.toBe(
      "ok",
    );
    const failure = attaching([0.002], "fail");
    await expect(
      pair(failure.handle).caller.call("test.fail", null, { pgAcquire }),
    ).rejects.toMatchObject({ code: "failed" });
    const cancelled = attaching([0.003, 3], "cancelled");
    const controller = new AbortController();
    const call = pair(cancelled.handle).caller.call("test.wait", null, {
      pgAcquire,
      signal: controller.signal,
      cancelGraceMs: 500,
    });
    await cancelled.started.done;
    controller.abort();
    await expect(call).rejects.toMatchObject({ code: "cancelled" });
    expect(seen).toEqual([[0.001], [0.002], [0.003, 3]]);
  });

  it("delivers them from the deadline error of a call that ran out of time", async () => {
    const seen: (readonly number[])[] = [];
    const deadline = attaching([0.5], "cancelled");
    const call = pair(deadline.handle).caller.call("test.wait", null, {
      pgAcquire: ({ samples }) => seen.push(samples),
      timeoutMs: 20,
      cancelGraceMs: 500,
    });
    await expect(call).rejects.toMatchObject({ code: "deadline" });
    expect(seen).toEqual([[0.5]]);
  });

  it("sends no field without waits, and closes on waits the call did not ask for", async () => {
    const none = attaching([], "answer");
    const writes: string[] = [];
    const { caller, one } = pair(none.handle);
    one.on("data", (chunk: Buffer) => writes.push(chunk.toString()));
    await expect(caller.call("test.ok", null)).resolves.toBe("ok");
    expect(writes.join("")).toContain('"t":"reply"');
    expect(writes.join("")).not.toContain("pgAcquire");
    const unasked = attaching([0.1], "answer");
    const other = pair(unasked.handle);
    await expect(other.caller.call("test.ok", null)).rejects.toMatchObject({ code: "invalid" });
    expect(other.caller.closed).toBe(true);
  });

  it.each([
    ["the frame limit", { frameBytes: 4_096 }],
    // write-buffer pressure: the room left before the peer's write limit, not the frame cap
    ["the write buffer's room", { writeBytes: 4_096 + 4 }],
  ])(
    "sends an answer near %s without its waits, counting them as dropped",
    async (_title, limits) => {
      const one = new PassThrough();
      const two = new PassThrough();
      const caller = new IsolatedRpcPeer(one, two);
      const waits = Array.from({ length: 32 }, (_, i) => 0.001 * (i + 1));
      const failed = Array.from({ length: 32 }, (_, i) => 0.002 * (i + 1));
      // the plain answer fits with a few bytes to spare; with its waits it would not
      const value = "x".repeat(4_096 - 80);
      const receiver = new IsolatedRpcPeer(two, one, {
        limits,
        handle: (_method, _payload, _signal, terminal) => {
          terminal.pgAcquire = waits;
          terminal.pgAcquireFailed = failed;
          terminal.pgAcquireDropped = 3;
          return value;
        },
      });
      peers.push(caller, receiver);
      const reports: unknown[] = [];
      await expect(
        caller.call("test.big", null, { pgAcquire: (report) => reports.push(report) }),
      ).resolves.toBe(value);
      expect(reports).toEqual([{ samples: [], failed: [], dropped: 64 + 3 }]);
      expect(receiver.closed).toBe(false);
    },
  );

  it("refuses waits out of bounds on decode", () => {
    for (const pgAcquire of [[], [-1], [61], ["0.1"], Array(65).fill(0)]) {
      const body = Buffer.from(JSON.stringify({ v: 1, t: "reply", id: 1, payload: 1, pgAcquire }));
      expect(() => framing.decodeFrame(body, false, 1_000)).toThrow(
        expect.objectContaining({ code: "invalid" }),
      );
    }
    // ok and failed waits share one reservoir
    const both = Buffer.from(
      JSON.stringify({
        v: 1,
        t: "reply",
        id: 1,
        payload: 1,
        pgAcquire: Array(40).fill(0),
        pgAcquireFailed: Array(25).fill(0),
      }),
    );
    expect(() => framing.decodeFrame(both, false, 1_000)).toThrow(
      expect.objectContaining({ code: "invalid" }),
    );
    for (const pgAcquireDropped of [-1, 1.5, 1_025, "1", null]) {
      const body = Buffer.from(
        JSON.stringify({ v: 1, t: "reply", id: 1, payload: 1, pgAcquireDropped }),
      );
      expect(() => framing.decodeFrame(body, false, 1_000)).toThrow(
        expect.objectContaining({ code: "invalid" }),
      );
    }
    const body = Buffer.from(
      JSON.stringify({
        v: 1,
        t: "error",
        id: 1,
        code: "failed",
        detail: "x",
        pgAcquire: [0.1],
        pgAcquireDropped: 1_024,
      }),
    );
    expect(framing.decodeFrame(body, false, 1_000)).toEqual({
      v: 1,
      t: "error",
      id: 1,
      code: "failed",
      detail: "x",
      pgAcquire: [0.1],
      pgAcquireDropped: 1_024,
    });
  });
});

describe("call leases (plan task 3.2b; a general capability)", () => {
  function leasePair(handle: RpcHandler) {
    const one = new PassThrough();
    const two = new PassThrough();
    const kernel = new IsolatedRpcPeer(one, two, { lease: "grant" });
    const child = new IsolatedRpcPeer(two, one, { handle, lease: "accept" });
    peers.push(kernel, child);
    return { kernel, child, one, two };
  }

  it("keeps a leased call alive past the unary ceiling, renewed until it ends", async () => {
    vi.useFakeTimers();
    let signal!: AbortSignal;
    const finish = gate();
    const { kernel } = leasePair(async (_method, _payload, s) => {
      signal = s;
      await finish.done;
      return "streamed";
    });
    const call = kernel.call("http.stream", null, { timeoutMs: 1_000, lease: { hardMs: 600_000 } });
    // ten terms later, neither side has timed out
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signal.aborted).toBe(false);
    finish.open();
    await expect(call).resolves.toBe("streamed");
  });

  it("ends a leased call at its hard limit on both peers, whatever the child does", async () => {
    vi.useFakeTimers();
    let signal!: AbortSignal;
    const { kernel } = leasePair(async (_method, _payload, s) => {
      signal = s;
      await new Promise(() => {});
    });
    const call = kernel.call("http.stream", null, { timeoutMs: 1_000, lease: { hardMs: 5_000 } });
    const settled = expect(call).rejects.toMatchObject({ code: "deadline" });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await settled;
    expect(signal.aborted).toBe(true);
  });

  it("ends a leased call at once when its signal aborts", async () => {
    vi.useFakeTimers();
    let signal!: AbortSignal;
    const started = gate();
    const { kernel } = leasePair(async (_method, _payload, s) => {
      signal = s;
      started.open();
      await new Promise(() => {});
    });
    const ac = new AbortController();
    const call = kernel.call("http.stream", null, {
      signal: ac.signal,
      timeoutMs: 1_000,
      lease: { hardMs: 600_000 },
    });
    await started.done;
    ac.abort();
    await expect(call).rejects.toMatchObject({ code: "cancelled" });
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(true);
  });

  it("is refused by a peer that does not grant leases, and above the longest lease", async () => {
    const { caller } = pair(async () => "x");
    await expect(caller.call("m", null, { lease: { hardMs: 120_000 } })).rejects.toMatchObject({
      code: "invalid",
    });
    const { kernel } = leasePair(async () => "x");
    await expect(
      kernel.call("m", null, { lease: { hardMs: 25 * 60 * 60 * 1000 } }),
    ).rejects.toMatchObject({ code: "invalid" });
  });

  it("treats a renewal sent to a peer that does not accept leases as a protocol violation", async () => {
    // the child renewing the kernel's incoming request: the kernel peer never accepts renewals
    const one = new PassThrough();
    const two = new PassThrough();
    const closed = gate();
    let cause: string | undefined;
    const kernel = new IsolatedRpcPeer(one, two, {
      lease: "grant",
      handle: async () => new Promise(() => {}),
      onClose: (_error, why) => {
        cause = why;
        closed.open();
      },
    });
    const child = new IsolatedRpcPeer(two, one, { lease: "accept" });
    peers.push(kernel, child);
    void child.call("broker.read", null).catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    // `one` is what the kernel peer reads: the child's renewal of the kernel's request 1
    one.write(
      framing.encodeFrame({ v: 1, t: "renew", id: 1, timeoutMs: 60_000 }, 256 * 1024, 256 * 1024),
    );
    await closed.done;
    expect(cause).toBe("protocol");
  });
});

// the kernel's frame coding: stamps while a stage subscriber listens, a request by its call
const kernelCoding = {
  active: () => isolationStageDiagnostics.hasSubscribers,
  request: (payload: unknown) => (payload as { call?: string } | null)?.call,
};

describe("traced frame coding (#1519)", () => {
  it("stamps a traced call's frame encodes and decodes on the stage channel, nothing otherwise", async () => {
    const { channel } = await import("node:diagnostics_channel");
    const { ISOLATED_STAGE_DIAGNOSTICS } = await import(
      "../../src/extensions/isolated/diagnostics.js"
    );
    const stages: Array<{ callId: string; stage: string; waitMs: number | null }> = [];
    const observe = (event: unknown) => stages.push(event as (typeof stages)[number]);
    const one = new PassThrough();
    const two = new PassThrough();
    // the kernel side: its outgoing call carries the id, an incoming request is resolved by payload
    const kernel = new IsolatedRpcPeer(one, two, {
      frameCoding: kernelCoding,
      handle: async () => "callback reply",
    });
    // the child's callback names its invocation, as a real callback frame does
    const child = new IsolatedRpcPeer(two, one, {
      handle: async (_method, payload) => {
        await child.call("broker.kv.get", { call: (payload as { call?: string }).call });
        return "answer";
      },
    });
    peers.push(kernel, child);
    await expect(
      kernel.call("invoke", { call: "traced" }, { diagnosticCallId: "traced" }),
    ).resolves.toBe("answer");
    expect(stages).toEqual([]);
    channel(ISOLATED_STAGE_DIAGNOSTICS).subscribe(observe);
    try {
      await expect(
        kernel.call("invoke", { call: "traced" }, { diagnosticCallId: "traced" }),
      ).resolves.toBe("answer");
      await kernel.call("invoke", {});
    } finally {
      channel(ISOLATED_STAGE_DIAGNOSTICS).unsubscribe(observe);
    }
    // the kernel's side of the traced call: invoke encode, callback decode, its reply's encode and
    // the answer's decode, and the callback's own stages (#2307); the untraced call stamps nothing
    const coding = stages.filter((s) => s.stage === "frame-coding");
    expect(coding).toHaveLength(4);
    expect(stages.filter((s) => s.stage.startsWith("callback-"))).toHaveLength(4);
    // and the invocation's own write, its reply's read and the resume (#2307)
    expect(
      stages.filter((s) => ["invoke-write", "reply-read", "reply-resume"].includes(s.stage)),
    ).toHaveLength(3);
    expect(stages.every((s) => s.callId === "traced")).toBe(true);
    expect(stages.every((s) => s.waitMs === null)).toBe(true);
  });

  it("does not read the clock or the ALS on the untraced path", () => {
    const now = vi.spyOn(performance, "now");
    const store = vi.spyOn(diagnosticCallContext, "getStore");
    expect(isolationStageDiagnostics.hasSubscribers).toBe(false);
    expect(stageStamp("call")).toBeUndefined();
    publishStage("call", "frame-coding", stageStamp("call"));
    publishStage(undefined, "frame-coding", undefined);
    expect(diagnosticCall()).toBeUndefined();
    expect(now).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });

  it("reads no diagnostic clock and adds no frame fields for an untraced exchange (#2307)", async () => {
    // every diagnostic stamp reads the wall clock, `performance.timeOrigin + performance.now()`;
    // the RPC layer reads `timeOrigin` nowhere else, so its reads count the stamps taken
    const origin = vi.spyOn(performance, "timeOrigin", "get");
    const one = new PassThrough();
    const two = new PassThrough();
    const sent: string[] = [];
    two.on("data", (chunk: Buffer) => sent.push(chunk.toString("latin1")));
    one.on("data", (chunk: Buffer) => sent.push(chunk.toString("latin1")));
    // as in production: the kernel stamps only while a stage subscriber listens, the child only
    // for a request the kernel asked it to trace
    const kernel = new IsolatedRpcPeer(one, two, {
      frameCoding: kernelCoding,
      handle: async () => "callback reply",
    });
    const child = new IsolatedRpcPeer(two, one, {
      frameCoding: {
        active: () => false,
        request: (payload) =>
          (payload as { diagnostics?: boolean }).diagnostics
            ? (payload as { call: string }).call
            : undefined,
        outgoing: (payload) => (payload as { call?: string } | null)?.call,
        report: true,
      },
      handle: async (_method, payload) => {
        await child.call("broker.kv.get", { call: (payload as { call?: string }).call });
        return "answer";
      },
    });
    peers.push(kernel, child);
    try {
      expect(isolationStageDiagnostics.hasSubscribers).toBe(false);
      origin.mockClear();
      await expect(kernel.call("invoke", { call: "c" })).resolves.toBe("answer");
      expect(origin).not.toHaveBeenCalled();
      // nor does any frame carry a report
      expect(sent.join("")).not.toContain("frameCoding");
      // the control: the same call traced, under a subscriber, does read it
      const observe = () => {};
      isolationStageDiagnostics.subscribe(observe);
      try {
        await kernel.call("invoke", { call: "c" }, { diagnosticCallId: "c" });
      } finally {
        isolationStageDiagnostics.unsubscribe(observe);
      }
      expect(origin).toHaveBeenCalled();
    } finally {
      origin.mockRestore();
    }
  });

  it("reports the child's own frame coding of a traced call on its terminal frame", async () => {
    const { channel } = await import("node:diagnostics_channel");
    const { ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS, ISOLATED_STAGE_DIAGNOSTICS } = await import(
      "../../src/extensions/isolated/diagnostics.js"
    );
    const { recordEncoder } = await import("../../src/extensions/isolated/rpc-stream.js");
    const reports: Array<{ callId: string; ms: number; frames: number; firstDataMs?: number }> = [];
    const observe = (event: unknown) => reports.push(event as (typeof reports)[number]);
    const stages: unknown[] = [];
    const observeStage = (event: unknown) => stages.push(event);
    const one = new PassThrough();
    const two = new PassThrough();
    const kernel = new IsolatedRpcPeer(one, two, {
      frameCoding: kernelCoding,
      handle: async () => "callback reply",
    });
    // the child stamps only while it traces, and keeps a request's stamps only when it is traced
    let tracing = false;
    const limits = { maxBytes: 1_000_000, maxRecordBytes: 200_000, maxEvents: 1000 };
    const child = new IsolatedRpcPeer(two, one, {
      frameCoding: {
        active: () => tracing,
        request: (payload) =>
          (payload as { diagnostics?: boolean }).diagnostics
            ? (payload as { call: string }).call
            : undefined,
        outgoing: (payload) => (payload as { call?: string } | null)?.call,
        report: true,
      },
      handle: async (_method, payload) => {
        await child.call("broker.kv.get", { call: (payload as { call?: string }).call });
        return "answer";
      },
      streams: new Map([
        [
          "test.stream",
          async (_payload: unknown, _signal: AbortSignal, writer: StreamWriter) => {
            const encode = recordEncoder(limits);
            await writer.append(encode(1));
            await writer.append(encode("end"));
          },
        ],
      ]),
    });
    peers.push(kernel, child);
    const stream = {
      ...limits,
      decode: (value: unknown) => ({ terminal: typeof value === "string", value }),
      consume() {},
    };
    channel(ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS).subscribe(observe);
    channel(ISOLATED_STAGE_DIAGNOSTICS).subscribe(observeStage);
    try {
      // not tracing: the child reads no clock and reports nothing
      await kernel.call("invoke", { call: "a", diagnostics: true }, { diagnosticCallId: "a" });
      expect(reports).toEqual([]);
      tracing = true;
      // an untraced request reports nothing even while the child traces
      await kernel.call("invoke", { call: "b" }, { diagnosticCallId: "b" });
      expect(reports).toEqual([]);
      await kernel.call("invoke", { call: "c", diagnostics: true }, { diagnosticCallId: "c" });
      await kernel.call(
        "test.stream",
        { call: "d", diagnostics: true },
        { diagnosticCallId: "d", stream },
      );
      // a report the kernel did not trace is dropped
      await kernel.call("invoke", { call: "e", diagnostics: true });
    } finally {
      channel(ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS).unsubscribe(observe);
      channel(ISOLATED_STAGE_DIAGNOSTICS).unsubscribe(observeStage);
    }
    // the invoke's decode, the callback's encode, its answer's decode and the terminal's encode
    expect(reports[0]).toMatchObject({ callId: "c", frames: 4 });
    expect(reports[0]?.firstDataMs).toBeUndefined();
    // the stream's request decode, the data frame its two records share and the terminal's
    // encode; the first data frame closes its first-record coding
    expect(reports[1]).toMatchObject({ callId: "d", frames: 3 });
    expect(reports[1]?.firstDataMs).toBeGreaterThanOrEqual(0);
    expect(reports[1]?.firstDataMs).toBeLessThanOrEqual(reports[1]?.ms ?? -1);
    expect(reports).toHaveLength(2);
    expect(reports.every((r) => r.ms >= 0)).toBe(true);
  });

  it("bounds a terminal frame's frame coding on decode", () => {
    const decode = (frameCoding: unknown) =>
      framing.decodeFrame(
        Buffer.from(JSON.stringify({ v: 1, t: "reply", id: 1, payload: null, frameCoding })),
        false,
        60_000,
      );
    expect(decode({ ms: 1.5, frames: 3, firstDataMs: 0.5 })).toMatchObject({
      t: "reply",
      payload: null,
      frameCoding: { ms: 1.5, frames: 3, firstDataMs: 0.5 },
    });
    for (const bad of [
      { ms: -1, frames: 1 },
      { ms: 1, frames: 0 },
      { ms: 1, frames: 1.5 },
      { ms: framing.FRAME_CODING_MAX_MS + 1, frames: 1 },
      { ms: 1, frames: 1, extra: 1 },
      { ms: 1 },
      null,
    ])
      expect(() => decode(bad)).toThrow(IsolatedRpcError);
    const hops = { count: 2, preMs: 0.1, writeMs: 0.1, waitMs: 1, readMs: 0.1, resumeMs: 0.1 };
    expect(decode({ ms: 1, frames: 3, callbacks: hops })).toMatchObject({
      frameCoding: { ms: 1, frames: 3, callbacks: hops },
    });
    for (const callbacks of [
      { ...hops, count: 0 },
      { ...hops, waitMs: -1 },
      { ...hops, resumeMs: framing.FRAME_CODING_MAX_MS + 1 },
      { ...hops, extra: 1 },
      { count: 1, preMs: 0 },
      null,
    ])
      expect(() => decode({ ms: 1, frames: 3, callbacks })).toThrow(IsolatedRpcError);
    const request = {
      arrivedAt: 1.8e12,
      readMs: 0.01,
      decodeMs: 0.02,
      dispatchMs: 0.03,
      handleMs: 1,
    };
    expect(decode({ ms: 1, frames: 3, request })).toMatchObject({
      frameCoding: { ms: 1, frames: 3, request },
    });
    for (const bad of [
      { ...request, arrivedAt: -1 },
      { ...request, arrivedAt: "1" },
      { ...request, dispatchMs: -1 },
      { ...request, handleMs: framing.FRAME_CODING_MAX_MS + 1 },
      { ...request, extra: 1 },
      { arrivedAt: 1, readMs: 0 },
      null,
    ])
      expect(() => decode({ ms: 1, frames: 3, request: bad })).toThrow(IsolatedRpcError);
  });

  it("splits a traced call's brokered callbacks on both sides, nothing for an untraced one (#2307)", async () => {
    const { channel } = await import("node:diagnostics_channel");
    const { ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS, ISOLATED_STAGE_DIAGNOSTICS } = await import(
      "../../src/extensions/isolated/diagnostics.js"
    );
    const reports: Array<{
      callId: string;
      callbacks?: Record<string, number>;
      request?: Record<string, number>;
    }> = [];
    const observe = (event: unknown) => reports.push(event as (typeof reports)[number]);
    const stages: Array<{ callId: string; stage: string; startedAt: number; endedAt: number }> = [];
    const observeStage = (event: unknown) => stages.push(event as (typeof stages)[number]);
    const one = new PassThrough();
    const two = new PassThrough();
    let tracedWaitMs = 0;
    const kernel = new IsolatedRpcPeer(one, two, {
      frameCoding: kernelCoding,
      handle: async (_method, payload) => {
        // PassThrough can enter the handler inside write(). Measure only after write returns.
        await Promise.resolve();
        const start = diagnosticClock();
        await new Promise((resolve) => setImmediate(resolve));
        if ((payload as { call?: string }).call === "c") tracedWaitMs += diagnosticClock() - start;
        return "callback reply";
      },
    });
    const child = new IsolatedRpcPeer(two, one, {
      frameCoding: {
        active: () => true,
        request: (payload) =>
          (payload as { diagnostics?: boolean }).diagnostics
            ? (payload as { call: string }).call
            : undefined,
        outgoing: (payload) => (payload as { call?: string } | null)?.call,
        report: true,
      },
      handle: async (_method, payload) => {
        const call = (payload as { call?: string }).call;
        await child.call("broker.kv.get", { call });
        await child.call("broker.kv.get", { call });
        return "answer";
      },
    });
    peers.push(kernel, child);
    channel(ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS).subscribe(observe);
    channel(ISOLATED_STAGE_DIAGNOSTICS).subscribe(observeStage);
    try {
      // a call the kernel does not trace: its callbacks name no traced call
      await kernel.call("invoke", {});
      await kernel.call("invoke", { call: "c", diagnostics: true }, { diagnosticCallId: "c" });
    } finally {
      channel(ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS).unsubscribe(observe);
      channel(ISOLATED_STAGE_DIAGNOSTICS).unsubscribe(observeStage);
    }
    // the child's side: both answered callbacks, every segment timed
    expect(reports).toHaveLength(1);
    const hops = reports[0]?.callbacks;
    expect(reports[0]?.callId).toBe("c");
    expect(hops?.count).toBe(2);
    for (const field of framing.CALLBACK_HOP_FIELDS)
      expect(hops?.[field]).toBeGreaterThanOrEqual(0);
    // Each wait contains its callback's asynchronous work, regardless of pre-encode cost.
    expect(tracedWaitMs).toBeGreaterThan(0);
    expect(hops?.waitMs).toBeGreaterThanOrEqual(tracedWaitMs);
    // the request's own way through the child: its handler holds both callbacks' waits
    const request = reports[0]?.request;
    expect(request?.arrivedAt).toBeGreaterThan(0);
    for (const field of framing.REQUEST_HOP_FIELDS)
      expect(request?.[field]).toBeGreaterThanOrEqual(0);
    expect(request?.handleMs).toBeGreaterThanOrEqual(hops?.waitMs ?? Infinity);
    // the kernel's side of the invocation itself, in order: write, then its reply's read and resume
    const own = ["invoke-write", "reply-read", "reply-resume"].map((kind) =>
      stages.filter((stage) => stage.stage === kind),
    );
    for (const kind of own) expect(kind).toEqual([expect.objectContaining({ callId: "c" })]);
    const [write, read, resume] = own.map((kind) => kind[0]);
    // a PassThrough delivers inside the write, so the child's arrival precedes the write's return
    expect(write?.startedAt).toBeLessThanOrEqual(request?.arrivedAt ?? -1);
    expect(request?.arrivedAt).toBeLessThanOrEqual(read?.startedAt ?? -1);
    expect(read?.endedAt).toBeLessThanOrEqual(resume?.startedAt ?? -1);
    // the kernel's side: each callback's four stages, in order, for the traced call only
    const kinds = ["callback-read", "callback-dispatch", "callback-handle", "callback-reply"];
    const callbackStages = stages.filter((stage) => stage.stage.startsWith("callback-"));
    expect(callbackStages.every((stage) => stage.callId === "c")).toBe(true);
    for (const kind of kinds)
      expect(callbackStages.filter((stage) => stage.stage === kind)).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      const [read, dispatch, handle, reply] = kinds.map(
        (kind) => callbackStages.filter((stage) => stage.stage === kind)[i],
      );
      expect(read?.endedAt).toBeLessThanOrEqual(dispatch?.startedAt ?? -1);
      expect(dispatch?.endedAt).toBeLessThanOrEqual(handle?.startedAt ?? -1);
      expect(handle?.endedAt).toBeLessThanOrEqual(reply?.startedAt ?? -1);
    }
  });
});
