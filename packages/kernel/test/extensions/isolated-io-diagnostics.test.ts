import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  type IsolatedRedisDiagnostic,
  type IsolatedRpcFrameDiagnostic,
  isolationRedisDiagnostics,
  isolationRpcFrameDiagnostics,
  redisCallContext,
  rpcMethodClass,
  tracedRedis,
} from "../../src/extensions/isolated/diagnostics.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";

// #1519 instrumentation: the kernel's I/O stages of isolated calls, published only to a
// diagnostics subscriber and carrying bounded labels.

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function listen<T>(target: typeof isolationRedisDiagnostics): T[] {
  const events: T[] = [];
  const sink = (event: unknown) => events.push(event as T);
  target.subscribe(sink);
  cleanups.push(() => target.unsubscribe(sink));
  return events;
}

describe("isolated I/O diagnostics", () => {
  it("names broker methods by a fixed family, never the untrusted name", () => {
    expect(rpcMethodClass("broker.kv.get")).toBe("kv");
    expect(rpcMethodClass("broker.net.fetch")).toBe("net");
    expect(rpcMethodClass("storage.read")).toBe("storage");
    expect(rpcMethodClass("broker.secret-exfil.now")).toBe("other");
    expect(rpcMethodClass("kv")).toBe("other");
  });

  it("times a Redis command only inside a traced callback, with the client's queue depth", async () => {
    const client = { commandQueue: { length: 3 } };
    // Without a subscriber the command runs as is.
    await expect(tracedRedis(client, "kv.get", async () => "a")).resolves.toBe("a");
    const events = listen<IsolatedRedisDiagnostic>(isolationRedisDiagnostics);
    // A command outside a traced callback (an in-process extension) is not traced.
    await tracedRedis(client, "kv.get", async () => "b");
    expect(events).toEqual([]);
    await redisCallContext.run("call-1", () => tracedRedis(client, "kv.set", async () => "OK"));
    const failing = redisCallContext.run("call-2", () =>
      tracedRedis(null, "bus.publish", async () => {
        throw new Error("down");
      }),
    );
    await expect(failing).rejects.toThrow("down");
    expect(events).toEqual([
      expect.objectContaining({ callId: "call-1", op: "kv.set", queueDepth: 3, ok: true }),
      expect.objectContaining({ callId: "call-2", op: "bus.publish", queueDepth: null, ok: false }),
    ]);
    for (const event of events) expect(event.repliedAt).toBeGreaterThanOrEqual(event.enqueuedAt);
  });

  it("traces a request frame from receipt to its reply's write, and the reply's receipt", async () => {
    const one = new PassThrough();
    const two = new PassThrough();
    const caller = new IsolatedRpcPeer(one, two, { diagnosticLane: "lane-caller" });
    const receiver = new IsolatedRpcPeer(two, one, {
      diagnosticLane: "lane-kernel",
      handle: async (_method, payload) => payload,
    });
    cleanups.push(() => {
      caller.close();
      receiver.close();
    });
    const events = listen<IsolatedRpcFrameDiagnostic>(isolationRpcFrameDiagnostics);
    await expect(caller.call("broker.kv.get", { key: "k" })).resolves.toEqual({ key: "k" });
    const request = events.find((event) => event.kind === "request");
    const reply = events.find((event) => event.kind === "reply");
    expect(request).toMatchObject({ lane: "lane-kernel", id: 1, method: "kv" });
    expect(reply).toMatchObject({ lane: "lane-caller", id: 1, method: null, dispatchedAt: null });
    const r = request as IsolatedRpcFrameDiagnostic;
    const stages = [
      r.receivedAt,
      r.decodedAt,
      r.dispatchedAt,
      r.settledAt,
      r.encodedAt,
      r.writtenAt,
    ];
    expect(stages.every((stage) => typeof stage === "number")).toBe(true);
    expect([...(stages as number[])].sort((a, b) => a - b)).toEqual(stages);
    expect(r.bytes).toBeGreaterThan(0);
    const p = reply as IsolatedRpcFrameDiagnostic;
    expect(p.decodedAt).toBeGreaterThanOrEqual(p.receivedAt);
    expect(p.settledAt).toBeGreaterThanOrEqual(p.decodedAt);
  });

  it("publishes no frame without a subscriber", async () => {
    expect(isolationRpcFrameDiagnostics.hasSubscribers).toBe(false);
    const one = new PassThrough();
    const two = new PassThrough();
    const caller = new IsolatedRpcPeer(one, two);
    const receiver = new IsolatedRpcPeer(two, one, { handle: async () => null });
    cleanups.push(() => {
      caller.close();
      receiver.close();
    });
    await expect(caller.call("broker.kv.get", null)).resolves.toBeNull();
  });
});
