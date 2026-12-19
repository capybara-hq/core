import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import {
  type IsolatedRedisDiagnostic,
  type IsolatedRpcFrameDiagnostic,
  type IsolatedStageDiagnostic,
  isolationRedisDiagnostics,
  isolationRpcFrameDiagnostics,
  isolationStageDiagnostics,
  redisCallContext,
  rpcMethodClass,
  stageStart,
  threadWaitMs,
  timeStage,
  tracedRedis,
  traceKernelQueries,
} from "../../src/extensions/isolated/diagnostics.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import {
  type KernelQueryDiagnostic,
  kernelQueryDiagnostics,
  traceCheckout,
} from "../../src/infra/database/query-trace.js";

// #1519 instrumentation: the kernel's I/O stages of isolated calls, published only to a
// diagnostics subscriber and carrying bounded labels.

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function listen<T>(
  target: Pick<typeof isolationRedisDiagnostics, "subscribe" | "unsubscribe">,
): T[] {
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

  it("traces every frame a side writes as sent, and a stream record as data", async () => {
    const one = new PassThrough();
    const two = new PassThrough();
    const caller = new IsolatedRpcPeer(one, two, { diagnosticLane: "lane-caller" });
    const receiver = new IsolatedRpcPeer(two, one, {
      diagnosticLane: "lane-kernel",
      handle: async () => null,
    });
    cleanups.push(() => {
      caller.close();
      receiver.close();
    });
    const events = listen<IsolatedRpcFrameDiagnostic>(isolationRpcFrameDiagnostics);
    await caller.call("broker.kv.get", null);
    const sent = events.filter((event) => event.kind === "sent");
    expect(sent.map((event) => [event.lane, event.frame, event.method])).toEqual([
      ["lane-caller", "request", "kv"],
      ["lane-kernel", "reply", null],
    ]);
  });

  it("times a stage with the thread's schedstat wait only with a subscriber and a call id", async () => {
    expect(stageStart("call-1", "grant-check")).toBeUndefined();
    const events = listen<IsolatedStageDiagnostic>(isolationStageDiagnostics);
    expect(stageStart(undefined, "grant-check")).toBeUndefined();
    await expect(timeStage("call-1", "grant-check", async () => 7)).resolves.toBe(7);
    await expect(
      timeStage("call-1", "kv-handler", async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(events.map((event) => [event.callId, event.stage])).toEqual([
      ["call-1", "grant-check"],
      ["call-1", "kv-handler"],
    ]);
    const [first] = events;
    expect(first?.endedAt).toBeGreaterThanOrEqual(first?.startedAt ?? Infinity);
    // schedstat exists on Linux only; elsewhere the wait is reported unavailable
    if (process.platform === "linux") expect(typeof first?.waitMs).toBe("number");
    else {
      expect(threadWaitMs()).toBeNull();
      expect(first?.waitMs).toBeNull();
    }
  });

  it("traces the kernel's own round trips only inside a traced preflight", async () => {
    const pool = new EventEmitter();
    pool.on("acquire", traceCheckout);
    const issued: unknown[] = [];
    const client = {
      query: async (query: unknown) => {
        issued.push(query);
        return { rows: [] };
      },
    } as unknown as pg.PoolClient;
    const checkout = async () => {
      pool.emit("acquire", client);
      await client.query("select 1");
    };
    // no subscriber: the client stays as it was
    await traceKernelQueries("call-1", checkout);
    const events = listen<KernelQueryDiagnostic>(kernelQueryDiagnostics);
    await checkout();
    expect(events).toEqual([]);
    await traceKernelQueries("call-1", async () => {
      await checkout();
      await client.query({ text: "BEGIN" } as never);
      await client.query("update capybara.x set y = 1");
    });
    // an untraced query on the wrapped client publishes nothing
    await client.query("select 2");
    expect(events.map((event) => [event.callId, event.statement, event.ok])).toEqual([
      ["call-1", "select", true],
      ["call-1", "begin", true],
      ["call-1", "update", true],
    ]);
    expect(issued).toHaveLength(6);
  });

  it("times a submitted query object by its callback, as scoped standalone reads are sent (#2308)", async () => {
    const pool = new EventEmitter();
    pool.on("acquire", traceCheckout);
    // node-postgres returns a submitted query object, not a promise, and calls its callback
    const client = {
      query: (query: { callback: (error: Error | null) => void }) => {
        setImmediate(() => query.callback(query === failing ? new Error("boom") : null));
        return query;
      },
    } as unknown as pg.PoolClient;
    const seen: (Error | null)[] = [];
    const submitted = (text: string) => ({
      text,
      callback: (error: Error | null) => {
        seen.push(error);
      },
    });
    const ok = submitted("select org_id from capybara.extension_capacity_overrides");
    const failing = submitted("select 1");
    const untraced = submitted("select 2");
    const untracedCallback = untraced.callback;
    const events = listen<KernelQueryDiagnostic>(kernelQueryDiagnostics);
    pool.emit("acquire", client);
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    await traceKernelQueries("call-4", async () => {
      client.query(ok as never);
      client.query(failing as never);
      await settled();
    });
    client.query(untraced as never);
    await settled();
    expect(seen).toEqual([null, expect.any(Error), null]);
    // the untraced call's query object is passed on untouched
    expect(untraced.callback).toBe(untracedCallback);
    expect(events.map((event) => [event.callId, event.statement, event.ok])).toEqual([
      ["call-4", "select", true],
      ["call-4", "select", false],
    ]);
    for (const event of events) expect(event.endedAt).toBeGreaterThanOrEqual(event.startedAt);
  });

  it("reads the call when a query is issued, never at checkout", async () => {
    const pool = new EventEmitter();
    pool.on("acquire", traceCheckout);
    const client = {
      query: async () => ({ rows: [] }),
    } as unknown as pg.PoolClient;
    const events = listen<KernelQueryDiagnostic>(kernelQueryDiagnostics);
    // the pool hands the client over outside the call (a new session's connect, a release to a
    // waiter): the call's own prelude and read on it are still its round trips
    pool.emit("acquire", client);
    await traceKernelQueries("call-2", async () => {
      await client.query("select pg_catalog.set_config('capybara.org_id', '', false); prepare p");
      await client.query("select org_id from capybara.extension_capacity_overrides");
    });
    // checked out again under another call: wrapped once, attributed per query
    await traceKernelQueries("call-3", async () => {
      pool.emit("acquire", client);
      await client.query("select 1");
    });
    expect(events.map((event) => [event.callId, event.statement])).toEqual([
      ["call-2", "select"],
      ["call-2", "select"],
      ["call-3", "select"],
    ]);
  });
});
