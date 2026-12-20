import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import {
  ExtensionUnloadedError,
  InflightTracker,
  RegistrationWithdrawnError,
  trackCalls,
} from "../../src/extensions/inflight.js";

/**
 * Calls to provider extension points (connector / sandbox / model-provider) enter the provider
 * instance's in-flight tracker (C17, T12 -> T14 handover): on revocation / upgrade they drain first
 * and are aborted at the limit (ending with ExtensionUnloadedError, signal aborted).
 */

const later = <T>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms));

describe("trackCalls", () => {
  it("tracks a non-configurable, read-only listModels until its promise settles", async () => {
    const tracker = new InflightTracker("ark");
    const provider = Object.freeze({
      models: ["example"],
      async listModels() {
        expect(this).toBe(provider);
        return this.models;
      },
    });
    const tracked = trackCalls(provider, tracker);
    const listing = tracked.listModels();
    expect(tracker.size).toBe(1);
    expect(await listing).toBe(provider.models);
    expect(tracker.size).toBe(0);
    expect(Object.hasOwn(tracked, "listModels")).toBe(true);
    expect(tracked.listModels).toBe(tracked.listModels);
  });

  it("Promise 方法：调用期间计入在途，排空等它结束", async () => {
    const t = new InflightTracker("p");
    const impl = {
      kind: "x",
      async slow(n: number) {
        return later(150, n * 2);
      },
    };
    const w = trackCalls(impl, t);
    expect(w.kind).toBe("x");
    const p = w.slow(21);
    expect(t.size).toBe(1);
    const started = Date.now();
    expect(await t.drain(5_000)).toBe("drained");
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(await p).toBe(42);
    expect(t.size).toBe(0);
  });

  it("abort: in-progress calls end with ExtensionUnloadedError; the passed AbortSignal is aborted too", async () => {
    const t = new InflightTracker("p");
    let seen: AbortSignal | undefined;
    const impl = {
      exec(_h: string, signal: AbortSignal) {
        seen = signal;
        return new Promise<never>(() => {});
      },
      stream(_req: unknown, opts: { signal: AbortSignal }) {
        seen = opts.signal;
        return new Promise<never>(() => {});
      },
    };
    const w = trackCalls(impl, t);
    const caller = new AbortController();
    const p = w.exec("h", caller.signal);
    const q = w.stream({}, { signal: caller.signal });
    expect(await t.drain(50)).toBe("timeout");
    t.abort();
    await expect(p).rejects.toBeInstanceOf(ExtensionUnloadedError);
    await expect(q).rejects.toBeInstanceOf(ExtensionUnloadedError);
    expect(seen?.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(t.size).toBe(0);
    // 已撤销：新调用直接拒绝
    expect(() => w.exec("h", caller.signal)).toThrow(ExtensionUnloadedError);
  });

  it("AsyncIterable（模型流）：迭代完才离开在途；中途 return 也离开", async () => {
    const t = new InflightTracker("p");
    const impl = {
      stream(): AsyncIterable<number> {
        return (async function* () {
          yield 1;
          await later(100, 0);
          yield 2;
        })();
      },
    };
    const w = trackCalls(impl, t);
    const out: number[] = [];
    const drained = (async () => {
      for await (const x of w.stream()) out.push(x);
    })();
    await later(10, 0);
    expect(t.size).toBe(1);
    expect(await t.drain(5_000)).toBe("drained");
    await drained;
    expect(out).toEqual([1, 2]);

    const t2 = new InflightTracker("q");
    const w2 = trackCalls(impl, t2);
    for await (const _ of w2.stream()) break;
    expect(t2.size).toBe(0);
  });

  it("counts a frozen connector session until close", async () => {
    const t = new InflightTracker("c");
    const impl = {
      async open() {
        return Object.freeze({
          async callTool(name: string) {
            return later(50, `called ${name}`);
          },
          async close() {},
        });
      },
    };
    const w = trackCalls(impl, t, { sessions: ["open"] });
    const s = await w.open();
    expect(t.size).toBe(1);
    expect(await s.callTool("a")).toBe("called a");
    expect(t.size).toBe(1);
    await s.close();
    expect(t.size).toBe(0);
    await s.close();
    expect(t.size).toBe(0);
  });

  it("同一实现、同一在途计数取到同一个包装（身份稳定）", () => {
    const t = new InflightTracker("p");
    const impl = { async f() {} };
    expect(trackCalls(impl, t)).toBe(trackCalls(impl, t));
    expect(trackCalls(impl, new InflightTracker("p"))).not.toBe(trackCalls(impl, t));
  });
});

describe("withdrawn registration keys (plan task 1.5c)", () => {
  const never = () => new Promise<never>(() => {});

  it("run: only the calls of a withdrawn key abort; later calls under it are refused", async () => {
    const t = new InflightTracker("p");
    const seen: AbortSignal[] = [];
    const revoked = t.run(
      new AbortController().signal,
      (s) => {
        seen.push(s);
        return never();
      },
      ["permissions.tools:revoked"],
    );
    const kept = t.run(
      new AbortController().signal,
      (s) => {
        seen.push(s);
        return later(100, "kept");
      },
      ["permissions.tools:kept"],
    );
    expect(t.size).toBe(2);
    t.withdraw(["permissions.tools:revoked"]);
    const err = await revoked.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RegistrationWithdrawnError);
    expect(err).toBeInstanceOf(ExtensionUnloadedError);
    expect(err).toMatchObject({ plugin: "p", key: "permissions.tools:revoked" });
    expect(seen[0]?.aborted).toBe(true);
    expect(seen[1]?.aborted).toBe(false);
    expect(t.signal.aborted).toBe(false);
    expect(await kept).toBe("kept");
    expect(t.size).toBe(0);
    await expect(
      t.run(new AbortController().signal, async () => "x", ["permissions.tools:revoked"]),
    ).rejects.toBeInstanceOf(RegistrationWithdrawnError);
    expect(await t.run(new AbortController().signal, async () => "y")).toBe("y");
  });

  it("a call under several keys aborts when any of them is withdrawn", async () => {
    const t = new InflightTracker("p");
    const keys = ["permissions.hooks:tool.preExecute", "permissions.hooks.policy:tool.preExecute"];
    const p = t.run(new AbortController().signal, never, keys);
    t.withdraw([keys[1] as string]);
    await expect(p).rejects.toMatchObject({ key: keys[1] });
  });

  it("the instance abort still aborts keyed calls with ExtensionUnloadedError", async () => {
    const t = new InflightTracker("p");
    const p = t.run(new AbortController().signal, never, ["permissions.tools:a"]);
    t.abort();
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtensionUnloadedError);
    expect(err).not.toBeInstanceOf(RegistrationWithdrawnError);
  });

  it("trackCalls: a withdrawn provider key aborts its calls, sessions and streams only", async () => {
    const t = new InflightTracker("p");
    let streamClosed = false;
    const impl = {
      call(_signal: AbortSignal) {
        return never();
      },
      async open() {
        return { query: never, close: async () => {} };
      },
      stream(): AsyncIterable<number> {
        return {
          [Symbol.asyncIterator]() {
            return {
              next: never,
              async return() {
                streamClosed = true;
                return { done: true as const, value: undefined };
              },
            };
          },
        };
      },
    };
    const other = { call: (_signal: AbortSignal) => later(50, "other") };
    const revoked = trackCalls(impl, t, {
      sessions: ["open"],
      keys: ["provides:connector@1"],
    });
    const kept = trackCalls(other, t, { keys: ["provides:sandbox@1"] });
    const caller = new AbortController();
    const call = revoked.call(caller.signal);
    const session = await revoked.open();
    const query = session.query();
    const iterator = revoked.stream()[Symbol.asyncIterator]();
    const next = iterator.next();
    const unaffected = kept.call(caller.signal);
    expect(t.size).toBe(4);
    t.withdraw(["provides:connector@1"]);
    await expect(call).rejects.toBeInstanceOf(RegistrationWithdrawnError);
    await expect(query).rejects.toBeInstanceOf(RegistrationWithdrawnError);
    await expect(next).rejects.toBeInstanceOf(RegistrationWithdrawnError);
    expect(streamClosed).toBe(true);
    expect(await unaffected).toBe("other");
    expect(caller.signal.aborted).toBe(false);
    // the session counts until it is closed
    await session.close();
    expect(t.size).toBe(0);
    expect(() => revoked.call(caller.signal)).toThrow(RegistrationWithdrawnError);
  });

  it("keyed: a consumer's calls through the bound tracker are withdrawn with the key", async () => {
    const t = new InflightTracker("p");
    const channel = t.keyed(["provides:channel@1"]);
    const preview = t.keyed(["provides:file-preview@1"]);
    const entry = channel.enter(new AbortController().signal);
    const p = channel.run(new AbortController().signal, never);
    const kept = preview.run(new AbortController().signal, () => later(50, "kept"));
    t.withdraw(["provides:channel@1"]);
    expect(entry.signal.aborted).toBe(true);
    expect(channel.signal.aborted).toBe(true);
    await expect(p).rejects.toBeInstanceOf(RegistrationWithdrawnError);
    expect(() => channel.enter(new AbortController().signal)).toThrow(RegistrationWithdrawnError);
    expect(await kept).toBe("kept");
    entry.leave();
    expect(t.size).toBe(0);
  });

  it("trackCalls caches one proxy per implementation and keys", () => {
    const t = new InflightTracker("p");
    const impl = { m: async () => 1 };
    const a = trackCalls(impl, t, { keys: ["provides:model-provider@1"] });
    expect(trackCalls(impl, t, { keys: ["provides:model-provider@1"] })).toBe(a);
    expect(trackCalls(impl, t, { keys: ["provides:model-provider@2"] })).not.toBe(a);
  });
});

describe("linked call signals (plan 2.7a-4)", () => {
  const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;

  it("enter: the call's signal follows the caller, the instance and its keys only until it leaves", () => {
    const t = new InflightTracker("p");
    const scope = t.signalFor(["k"]);
    const caller = new AbortController();
    const entries = Array.from({ length: 200 }, () => t.enter(caller.signal, ["k"]));
    for (const e of entries) expect(e.signal.aborted).toBe(false);
    expect(listeners(scope)).toBe(200);
    for (const e of entries) e.leave();
    expect([listeners(scope), listeners(caller.signal)]).toEqual([0, 0]);

    const running = t.enter(caller.signal, ["k"]);
    const seen: unknown[] = [];
    running.signal.addEventListener("abort", () => seen.push(running.signal.reason));
    t.withdraw(["k"]);
    // synchronously, with the withdrawal's reason
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(RegistrationWithdrawnError);
    running.leave();
  });

  it("enter: a signal read first after leave keeps the state of that moment", () => {
    const t = new InflightTracker("p");
    const late = t.enter(new AbortController().signal);
    late.leave();
    const signal = late.signal;
    t.abort();
    expect(signal.aborted).toBe(false);
    expect(listeners(t.signal)).toBe(0);
  });

  it("enter: an instance abort and a caller abort still reach a running call at once", () => {
    const t = new InflightTracker("p");
    const caller = new AbortController();
    const a = t.enter(caller.signal);
    const b = t.enter(new AbortController().signal);
    caller.abort(new Error("caller"));
    expect(a.signal.reason).toMatchObject({ message: "caller" });
    expect(b.signal.aborted).toBe(false);
    t.abort();
    expect(b.signal.reason).toBeInstanceOf(ExtensionUnloadedError);
    a.leave();
    b.leave();
  });

  it("trackCalls: an argument signal follows the instance while the call runs, then lets it go", async () => {
    const t = new InflightTracker("p");
    let release = () => {};
    const seen: AbortSignal[] = [];
    const impl = {
      async call(signal: AbortSignal) {
        seen.push(signal);
        await new Promise<void>((r) => {
          release = r;
        });
        return "done";
      },
      async options(o: { signal: AbortSignal }) {
        seen.push(o.signal);
        return "ok";
      },
    };
    const w = trackCalls(impl, t);
    const caller = new AbortController();
    await expect(w.options({ signal: caller.signal })).resolves.toBe("ok");
    const pending = w.call(caller.signal);
    expect(listeners(t.signal)).toBeGreaterThan(0);
    release();
    await expect(pending).resolves.toBe("done");
    expect([listeners(t.signal), listeners(caller.signal)]).toEqual([0, 0]);

    // a revocation still reaches a call in flight at once
    const inFlight = w.call(new AbortController().signal);
    const result = expect(inFlight).rejects.toBeInstanceOf(ExtensionUnloadedError);
    t.abort();
    expect(seen.at(-1)?.reason).toBeInstanceOf(ExtensionUnloadedError);
    await result;
  });

  it("trackCalls: a session's signal follows the instance until the session closes", async () => {
    const t = new InflightTracker("p");
    let held: AbortSignal | undefined;
    const impl = {
      async open(signal: AbortSignal) {
        held = signal;
        return { close: async () => {} };
      },
    };
    const w = trackCalls(impl, t, { sessions: ["open"] });
    const session = await w.open(new AbortController().signal);
    expect(listeners(t.signal)).toBeGreaterThan(0);
    await session.close();
    expect(listeners(t.signal)).toBe(0);
    expect(held?.aborted).toBe(false);
  });
});
