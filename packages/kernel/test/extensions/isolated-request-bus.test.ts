import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { IdentitySourceRefused } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  type ChildBrokerCall,
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL,
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE,
  REQUEST_SUBSCRIPTION_CALL_LIMIT_MESSAGE,
  REQUEST_SUBSCRIPTION_LIMIT_MESSAGE,
  REQUEST_SUBSCRIPTION_REFUSED_MESSAGE,
} from "../../src/extensions/isolated/child-protocol.js";
import { createChildRequestBus } from "../../src/extensions/isolated/child-request-bus.js";
import {
  childFailureDetail,
  createChildSession,
} from "../../src/extensions/isolated/child-session.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import {
  LaneRequestBus,
  REQUEST_BUS_EVENT_BYTES,
  REQUEST_BUS_QUEUED_EVENTS,
  REQUEST_BUS_WAIT_MS,
  type RequestBusScope,
} from "../../src/extensions/isolated/request-bus.js";
import {
  childErrorDetail,
  IsolatedRpcError,
  IsolatedRpcPeer,
  sanitizeChildErrorDetail,
} from "../../src/extensions/isolated/rpc.js";
import {
  CHILD_ERROR_DETAIL_MAX,
  decodeFrame,
  encodeFrame,
} from "../../src/extensions/isolated/rpc-frame.js";
import { createLogger } from "../../src/log.js";

/** An in-memory kernel bus: one handler set per topic, as the shared Redis subscriber keeps. */
function memoryBus() {
  const topics = new Map<string, Set<(data: unknown) => unknown>>();
  return {
    async subscribe(topic: string, handler: (data: unknown) => unknown) {
      let handlers = topics.get(topic);
      if (!handlers) {
        handlers = new Set();
        topics.set(topic, handlers);
      }
      const set = handlers;
      set.add(handler);
      return async () => {
        set.delete(handler);
        if (set.size === 0 && topics.get(topic) === set) topics.delete(topic);
      };
    },
    publish(topic: string, data: unknown) {
      for (const handler of topics.get(topic) ?? []) handler(data);
    },
    /** Live listeners on `topic`, or on every topic. */
    listeners(topic?: string) {
      if (topic !== undefined) return topics.get(topic)?.size ?? 0;
      return [...topics.values()].reduce((sum, set) => sum + set.size, 0);
    },
  };
}

function callScope(): RequestBusScope & {
  signal: AbortSignal;
  cleanup: Set<() => Promise<unknown> | undefined>;
  abort(): void;
  ended(): Promise<void>;
} {
  const controller = new AbortController();
  const cleanup = new Set<() => Promise<unknown> | undefined>();
  return {
    signal: controller.signal,
    cleanup,
    abort: () => controller.abort(),
    // what IsolatedLanes' finally runs when the call settles
    ended: async () => {
      await Promise.all([...cleanup].map((dispose) => dispose()));
    },
  };
}

const live = new AbortController().signal;

describe("a lane's request bus subscriptions (kernel side)", () => {
  it("delivers a call's events only to that call, queued or to its waiting next", async () => {
    const bus = memoryBus();
    const lane = new LaneRequestBus();
    const one = callScope();
    const two = callScope();
    const a = await lane.subscribe(one, (deliver) => bus.subscribe("board", deliver));
    const b = await lane.subscribe(two, (deliver) => bus.subscribe("board", deliver));
    expect(lane.size).toBe(2);
    bus.publish("board", { n: 1 });
    await expect(lane.next(one, live)).resolves.toEqual({ id: a, data: { n: 1 } });
    await expect(lane.next(two, live)).resolves.toEqual({ id: b, data: { n: 1 } });
    // a waiting next gets the event at once
    const waiting = lane.next(one, live);
    bus.publish("board", { n: 2 });
    await expect(waiting).resolves.toEqual({ id: a, data: { n: 2 } });
    // one wait per call at a time
    const first = lane.next(one, live);
    await expect(lane.next(one, live)).rejects.toMatchObject({ code: "refused" });
    // a call with no subscription has nothing to wait for
    await expect(lane.next(callScope(), live)).rejects.toMatchObject({ code: "refused" });
    bus.publish("board", 3);
    await expect(first).resolves.toEqual({ id: a, data: 3 });
  });

  it("answers null when a wait times out or its signal aborts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const bus = memoryBus();
      const lane = new LaneRequestBus();
      const call = callScope();
      await lane.subscribe(call, (deliver) => bus.subscribe("board", deliver));
      const timed = lane.next(call, live);
      await vi.advanceTimersByTimeAsync(REQUEST_BUS_WAIT_MS);
      await expect(timed).resolves.toBeNull();
      const wait = new AbortController();
      const aborted = lane.next(call, wait.signal);
      wait.abort();
      await expect(aborted).resolves.toBeNull();
      expect(getEventListeners(wait.signal, "abort")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a subscribe over the lane's limit, across calls, until one ends", async () => {
    const bus = memoryBus();
    const lane = new LaneRequestBus({ limit: 3 });
    const one = callScope();
    const two = callScope();
    await lane.subscribe(one, (deliver) => bus.subscribe("a", deliver));
    const id = await lane.subscribe(one, (deliver) => bus.subscribe("b", deliver));
    await lane.subscribe(two, (deliver) => bus.subscribe("a", deliver));
    const open = vi.fn((deliver: (data: unknown) => void) => bus.subscribe("c", deliver));
    await expect(lane.subscribe(two, open)).rejects.toMatchObject({ code: "overloaded" });
    // refused before it reached the kernel bus
    expect(open).not.toHaveBeenCalled();
    expect(lane.size).toBe(3);
    await lane.unsubscribe(one, id);
    await expect(lane.subscribe(two, open)).resolves.toEqual(expect.any(String));
    expect(bus.listeners()).toBe(3);
  });

  it("refuses a subscribe over the call's limit while the lane has room", async () => {
    const bus = memoryBus();
    const lane = new LaneRequestBus({ limit: 10, perCall: 2 });
    const greedy = callScope();
    const id = await lane.subscribe(greedy, (deliver) => bus.subscribe("a", deliver));
    await lane.subscribe(greedy, (deliver) => bus.subscribe("b", deliver));
    const open = vi.fn((deliver: (data: unknown) => void) => bus.subscribe("c", deliver));
    await expect(lane.subscribe(greedy, open)).rejects.toMatchObject({ code: "overloaded" });
    expect(open).not.toHaveBeenCalled();
    // another call on the lane still subscribes; the greedy one again once it let one go
    await expect(lane.subscribe(callScope(), open)).resolves.toEqual(expect.any(String));
    await lane.unsubscribe(greedy, id);
    await expect(lane.subscribe(greedy, open)).resolves.toEqual(expect.any(String));
    expect(lane.size).toBe(3);
  });

  it("ends a call's subscriptions when its signal aborts (the client went away)", async () => {
    const bus = memoryBus();
    const lane = new LaneRequestBus();
    const call = callScope();
    const other = callScope();
    await lane.subscribe(call, (deliver) => bus.subscribe("a", deliver));
    await lane.subscribe(call, (deliver) => bus.subscribe("b", deliver));
    await lane.subscribe(other, (deliver) => bus.subscribe("a", deliver));
    bus.publish("a", "queued");
    const waiting = lane.next(other, live);
    call.abort();
    await vi.waitFor(() => expect(bus.listeners()).toBe(1));
    expect(lane.size).toBe(1);
    expect(call.cleanup?.size).toBe(0);
    expect(getEventListeners(call.signal as AbortSignal, "abort")).toHaveLength(0);
    // the other call still gets its events
    await expect(waiting).resolves.toEqual({ id: expect.any(String), data: "queued" });
  });

  it("ends a call's subscriptions when the call settles (its cleanup)", async () => {
    const bus = memoryBus();
    const lane = new LaneRequestBus();
    const call = callScope();
    await lane.subscribe(call, (deliver) => bus.subscribe("a", deliver));
    const waiting = lane.next(call, live);
    await call.ended();
    expect(bus.listeners()).toBe(0);
    expect(lane.size).toBe(0);
    await expect(waiting).resolves.toBeNull();
    expect(getEventListeners(call.signal as AbortSignal, "abort")).toHaveLength(0);
  });

  it("ends one subscription on its explicit unsubscribe and wakes a wait once none is left", async () => {
    const bus = memoryBus();
    const lane = new LaneRequestBus();
    const call = callScope();
    const a = await lane.subscribe(call, (deliver) => bus.subscribe("a", deliver));
    const b = await lane.subscribe(call, (deliver) => bus.subscribe("b", deliver));
    await lane.unsubscribe(call, a);
    // idempotent, and an unknown id is ignored
    await lane.unsubscribe(call, a);
    await lane.unsubscribe(call, "unknown");
    expect(bus.listeners("a")).toBe(0);
    bus.publish("a", "late");
    bus.publish("b", "kept");
    await expect(lane.next(call, live)).resolves.toEqual({ id: b, data: "kept" });
    const waiting = lane.next(call, live);
    await lane.unsubscribe(call, b);
    await expect(waiting).resolves.toBeNull();
    expect(lane.size).toBe(0);
    expect(call.cleanup?.size).toBe(0);
  });

  it("ends every subscription when the lane closes and refuses later ones", async () => {
    const bus = memoryBus();
    const lane = new LaneRequestBus();
    const calls = [callScope(), callScope(), callScope()];
    for (const call of calls) await lane.subscribe(call, (deliver) => bus.subscribe("a", deliver));
    const waiting = lane.next(calls[0] as RequestBusScope, live);
    await lane.close();
    expect(bus.listeners()).toBe(0);
    expect(lane.size).toBe(0);
    await expect(waiting).resolves.toBeNull();
    await expect(
      lane.subscribe(callScope(), (deliver) => bus.subscribe("a", deliver)),
    ).rejects.toMatchObject({ code: "refused" });
    expect(bus.listeners()).toBe(0);
  });

  it("removes a kernel listener opened while its call or lane ended", async () => {
    const bus = memoryBus();
    const lane = new LaneRequestBus();
    const call = callScope();
    let release!: () => void;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    const subscribing = lane.subscribe(call, async (deliver) => {
      await opened;
      return bus.subscribe("a", deliver);
    });
    call.abort();
    release();
    await expect(subscribing).rejects.toMatchObject({ code: "cancelled" });
    expect(bus.listeners()).toBe(0);
    expect(lane.size).toBe(0);
    // a failed kernel subscribe gives its place back
    await expect(
      lane.subscribe(callScope(), async () => {
        throw new Error("redis down");
      }),
    ).rejects.toThrow("redis down");
    expect(lane.size).toBe(0);
  });

  it("drops events past the call's queue or size bound, reporting once per call", async () => {
    const bus = memoryBus();
    const onDrop = vi.fn();
    const lane = new LaneRequestBus({ onDrop });
    const call = callScope();
    const id = await lane.subscribe(call, (deliver) => bus.subscribe("a", deliver));
    bus.publish("a", "x".repeat(REQUEST_BUS_EVENT_BYTES));
    for (let i = 0; i < REQUEST_BUS_QUEUED_EVENTS + 5; i++) bus.publish("a", i);
    expect(onDrop).toHaveBeenCalledOnce();
    for (let i = 0; i < REQUEST_BUS_QUEUED_EVENTS; i++)
      await expect(lane.next(call, live)).resolves.toEqual({ id, data: i });
  });
});

describe("the broker's bus.subscribe, bus.next and bus.unsubscribe", () => {
  function brokerFor(current = () => true) {
    const bus = memoryBus();
    const ctx = {
      bus: { publish: vi.fn(), subscribe: bus.subscribe },
      log: createLogger("error"),
    } as unknown as KernelExtensionContext;
    const broker = createIsolatedBroker({
      ctx,
      plugin: "isolated-fixture",
      current,
      network: async () => false,
      effects: () => {
        throw new Error("unused");
      },
      keys: () => {
        throw new Error("unused");
      },
    });
    return { bus, broker };
  }
  function orgCall(requestBus = new LaneRequestBus()) {
    const scope = callScope();
    const invocation: Invocation = {
      mode: "org",
      orgId: "org-a",
      role: "api",
      signal: scope.signal,
      cleanup: scope.cleanup,
      requestBus,
    };
    return { invocation, requestBus, scope };
  }

  it("subscribes the revision's topic for the call and delivers only its org's events", async () => {
    const { bus, broker } = brokerFor();
    const { invocation } = orgCall();
    const id = await broker("broker.bus.subscribe", ["board"], invocation, live);
    expect(bus.listeners("board")).toBe(1);
    // another org's event, a malformed one and a trusted publisher's bare payload never arrive
    bus.publish("board", { orgId: "org-b", payload: "theirs" });
    bus.publish("board", "bare");
    bus.publish("board", { orgId: "org-a", payload: { card: 7 } });
    await expect(broker("broker.bus.next", [], invocation, live)).resolves.toEqual({
      id,
      data: { card: 7 },
    });
    await expect(broker("broker.bus.unsubscribe", [id], invocation, live)).resolves.toBeNull();
    expect(bus.listeners()).toBe(0);
  });

  it("refuses outside an org call bound to a lane, and invalid topics", async () => {
    const { bus, broker } = brokerFor();
    const { invocation } = orgCall();
    const deployment: Invocation = { ...invocation, mode: "deployment", orgId: undefined };
    const unbound: Invocation = { ...invocation, requestBus: undefined };
    const probe: Invocation = { ...invocation, providerProbe: true };
    for (const scope of [deployment, unbound, probe]) {
      await expect(broker("broker.bus.subscribe", ["board"], scope, live)).rejects.toMatchObject({
        code: "refused",
      });
    }
    for (const topic of ["", "x".repeat(257), 7]) {
      await expect(broker("broker.bus.subscribe", [topic], invocation, live)).rejects.toThrow();
    }
    await expect(
      broker("broker.bus.subscribe", ["board", "extra"], invocation, live),
    ).rejects.toMatchObject({ code: "refused" });
    expect(bus.listeners()).toBe(0);
  });

  it("ends a subscription it opened when the grant stopped being current meanwhile", async () => {
    let current = true;
    const bus = memoryBus();
    const ctx = {
      bus: {
        publish: vi.fn(),
        subscribe: async (topic: string, handler: (data: unknown) => unknown) => {
          const unsubscribe = await bus.subscribe(topic, handler);
          current = false;
          return unsubscribe;
        },
      },
      log: createLogger("error"),
    } as unknown as KernelExtensionContext;
    const broker = createIsolatedBroker({
      ctx,
      plugin: "isolated-fixture",
      current: () => current,
      network: async () => false,
      effects: () => {
        throw new Error("unused");
      },
      keys: () => {
        throw new Error("unused");
      },
    });
    const { invocation, requestBus } = orgCall();
    await expect(broker("broker.bus.subscribe", ["board"], invocation, live)).rejects.toMatchObject(
      { code: "refused" },
    );
    expect(bus.listeners()).toBe(0);
    expect(requestBus.size).toBe(0);
  });

  it("refuses the subscription over the lane's limit as overloaded", async () => {
    const { bus, broker } = brokerFor();
    const requestBus = new LaneRequestBus({ limit: 1 });
    const { invocation } = orgCall(requestBus);
    await broker("broker.bus.subscribe", ["board"], invocation, live);
    await expect(
      broker("broker.bus.subscribe", ["other"], orgCall(requestBus).invocation, live),
    ).rejects.toMatchObject({ code: "overloaded" });
    expect(bus.listeners()).toBe(1);
  });
});

describe("ctx.bus.subscribe in the isolated child", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  /** A child session over a fake kernel whose bus.* methods run a real {@link LaneRequestBus}. */
  async function child(code: string, mode: "org" | "deployment" = "org") {
    root = await mkdtemp(join(tmpdir(), "cap-isolated-request-bus-"));
    await writeFile(join(root, "index.mjs"), code);
    const bus = memoryBus();
    const lane = new LaneRequestBus();
    const calls = new Map<string, ReturnType<typeof callScope>>();
    const scopeOf = (invocation: string) => {
      let scope = calls.get(invocation);
      if (!scope) {
        scope = callScope();
        calls.set(invocation, scope);
      }
      return scope;
    };
    const broker = vi.fn<ChildBrokerCall>(async (method, payload, options) => {
      const { invocation, args } = payload as { invocation: string; args: unknown[] };
      const scope = scopeOf(invocation);
      switch (method) {
        case "broker.bus.subscribe":
          return lane.subscribe(scope, (deliver) =>
            bus.subscribe(String(args[0]), (data) => deliver(data)),
          );
        case "broker.bus.next":
          return lane.next(scope, options?.signal ?? live);
        case "broker.bus.unsubscribe":
          await lane.unsubscribe(scope, String(args[0]));
          return null;
        default:
          return null;
      }
    });
    const session = createChildSession(root, broker, { postgresDir: "/gate" });
    const signal = new AbortController().signal;
    const registration = await session.handle(
      "initialize",
      mode === "org"
        ? {
            entry: "index.mjs",
            nonce: "n",
            mode: "org",
            orgId: "org-a",
            db: { login: "test_plugin", url: "postgresql://test_plugin@localhost/db?host=%2Fgate" },
          }
        : { entry: "index.mjs", nonce: "n", mode: "deployment" },
      signal,
    );
    await session.handle(
      "config.prepare",
      { version: "v", config: {}, retire: [], ...(mode === "org" && { orgId: "org-a" }) },
      signal,
    );
    // as IsolatedLanes does, the kernel ends the call's side when the call settles
    const invoke = (invocation: string, args: unknown[], callSignal = signal) =>
      session
        .handle(
          "invoke",
          { callback: "tool:watch", invocation, configVersion: "v", args: [args, {}] },
          callSignal,
        )
        .finally(() => calls.get(invocation)?.ended());
    return { bus, lane, broker, invoke, registration };
  }

  const watcher = `
    export default {
      name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["watch"] },
      setup(ctx) {
        ctx.tools.register({ name: "watch", description: "Watch", inputSchema: {} },
          async ([mode, count], call) => {
            if (mode === "many") {
              const offs = [];
              try {
                for (let i = 0; i < count; i++) offs.push(await ctx.bus.subscribe("t" + i, () => {}));
                return { subscribed: offs.length };
              } catch (error) {
                return { subscribed: offs.length, error: error.message };
              } finally {
                if (count < 0) await Promise.all(offs.map((off) => off()));
              }
            }
            const seen = [];
            let done;
            const finished = new Promise((resolve) => { done = resolve; });
            const off = await ctx.bus.subscribe("board", async (data) => {
              seen.push(data);
              if (seen.length === count) done();
            });
            globalThis.subscribed?.();
            await Promise.race([
              finished,
              new Promise((resolve) => call.signal.addEventListener("abort", resolve)),
            ]);
            if (mode === "unsubscribe") await off();
            return seen;
          });
      }
    };
  `;

  it("streams the call's events to its handler and unsubscribes explicitly", async () => {
    const { bus, lane, invoke } = await child(watcher);
    const ready = new Promise<void>((resolve) => {
      (globalThis as { subscribed?: () => void }).subscribed = resolve;
    });
    const result = invoke("call-1", ["unsubscribe", 3]);
    await ready;
    expect(bus.listeners("board")).toBe(1);
    for (const n of [1, 2, 3]) bus.publish("board", { n });
    await expect(result).resolves.toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(bus.listeners()).toBe(0);
    expect(lane.size).toBe(0);
  });

  it("ends the subscription with the call when the caller aborts", async () => {
    const { bus, lane, invoke } = await child(watcher);
    const ready = new Promise<void>((resolve) => {
      (globalThis as { subscribed?: () => void }).subscribed = resolve;
    });
    const caller = new AbortController();
    const result = invoke("call-2", ["keep", 99], caller.signal);
    await ready;
    bus.publish("board", 1);
    await vi.waitFor(() => expect(lane.size).toBe(1));
    caller.abort();
    await result;
    expect(bus.listeners()).toBe(0);
    expect(lane.size).toBe(0);
  });

  it("refuses the subscription past the call's limit with an actionable error", async () => {
    const { lane, invoke } = await child(watcher);
    await expect(
      invoke("call-3", ["many", ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL + 1]),
    ).resolves.toEqual({
      subscribed: ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL,
      error: REQUEST_SUBSCRIPTION_CALL_LIMIT_MESSAGE,
    });
    for (const message of [
      REQUEST_SUBSCRIPTION_CALL_LIMIT_MESSAGE,
      REQUEST_SUBSCRIPTION_LIMIT_MESSAGE,
      REQUEST_SUBSCRIPTION_REFUSED_MESSAGE,
    ])
      expect(message).toContain("unsubscribe");
    expect(REQUEST_SUBSCRIPTION_CALL_LIMIT_MESSAGE).toContain(
      `${ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL} live subscriptions`,
    );
    expect(REQUEST_SUBSCRIPTION_LIMIT_MESSAGE).toContain(
      `${ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE} live subscriptions`,
    );
    // both sides end them with the call: the next call has the whole limit again
    expect(lane.size).toBe(0);
    await expect(invoke("call-4", ["many", 2])).resolves.toEqual({ subscribed: 2 });
  });

  it("keeps setup subscriptions on the setup ledger and refuses a call without an org", async () => {
    const code = `
      export default {
        name: "test-plugin", version: "1.0.0", sdk: "*", provides: [],
        permissions: { tools: ["watch"] },
        async setup(ctx) {
          await ctx.bus.subscribe("setup-topic", () => {});
          globalThis.later = () => ctx.bus.subscribe("late", () => {});
          ctx.tools.register({ name: "watch", description: "Watch", inputSchema: {} },
            async () => ctx.bus.subscribe("board", () => {}).then(() => "ok", (e) => e.message));
        }
      };
    `;
    const deployment = await child(code, "deployment");
    // the setup subscription is a descriptor the kernel binds, as before
    expect(deployment.registration).toMatchObject({
      callbacks: expect.arrayContaining([
        expect.objectContaining({ kind: "bus", topic: "setup-topic" }),
      ]),
    });
    await expect(deployment.invoke("call-5", [])).resolves.toContain("needs an organization");
    expect(deployment.broker).not.toHaveBeenCalled();
    // outside setup and outside a call
    await expect(
      (globalThis as unknown as { later: () => Promise<unknown> }).later(),
    ).rejects.toThrow("works in setup or inside a call");
  });

  it("counts the lane's request subscriptions in the child and frees them with the call", async () => {
    const calls: string[] = [];
    let next = 0;
    const requestBus = createChildRequestBus(async (_call, method) => {
      calls.push(method);
      if (method === "subscribe") return `sub-${next++}`;
      if (method === "next") return new Promise(() => {});
      return null;
    }, 2);
    const controller = new AbortController();
    const call = { active: true, signal: controller.signal };
    const off = await requestBus.subscribe(call, "a", () => {});
    await requestBus.subscribe(call, "b", () => {});
    await expect(requestBus.subscribe(call, "c", () => {})).rejects.toThrow(
      REQUEST_SUBSCRIPTION_LIMIT_MESSAGE,
    );
    expect(requestBus.size).toBe(2);
    await off();
    await off();
    expect(requestBus.size).toBe(1);
    expect(calls.filter((method) => method === "unsubscribe")).toHaveLength(1);
    controller.abort();
    expect(requestBus.size).toBe(0);
    // the kernel's overloaded refusal reads as an actionable error naming both limits
    const refused = createChildRequestBus(async () => {
      throw new IsolatedRpcError("overloaded");
    });
    await expect(refused.subscribe({ active: true, signal: live }, "a", () => {})).rejects.toThrow(
      REQUEST_SUBSCRIPTION_REFUSED_MESSAGE,
    );
    expect(refused.size).toBe(0);
    // one call holds at most its own limit, the lane's other calls keep theirs
    let id = 0;
    const perCall = createChildRequestBus(
      async (_call, method) => (method === "subscribe" ? `s-${id++}` : new Promise(() => {})),
      10,
      2,
    );
    const busy = { active: true, signal: new AbortController().signal };
    await perCall.subscribe(busy, "a", () => {});
    await perCall.subscribe(busy, "b", () => {});
    await expect(perCall.subscribe(busy, "c", () => {})).rejects.toThrow(
      REQUEST_SUBSCRIPTION_CALL_LIMIT_MESSAGE,
    );
    await expect(
      perCall.subscribe({ active: true, signal: live }, "c", () => {}),
    ).resolves.toBeTypeOf("function");
    expect(perCall.size).toBe(3);
  });
});

describe("a failed call's child error message, for the kernel's warn log only", () => {
  it("sanitizes it: first line, no control characters, bounded", () => {
    expect(sanitizeChildErrorDetail("first line\nsecond line")).toBe("first line");
    expect(sanitizeChildErrorDetail("a\r\nb")).toBe("a");
    expect(sanitizeChildErrorDetail("x y")).toBe("x");
    expect(sanitizeChildErrorDetail("bell\u0007 esc\u001b[31m red​")).toBe("bell esc[31m red");
    const long = sanitizeChildErrorDetail("é".repeat(1_000));
    expect([...(long ?? "")]).toHaveLength(CHILD_ERROR_DETAIL_MAX);
    expect(long?.endsWith("…")).toBe(true);
    expect(sanitizeChildErrorDetail("\n second")).toBeUndefined();
    expect(sanitizeChildErrorDetail(" \u0000 ")).toBeUndefined();
    expect(sanitizeChildErrorDetail(42)).toBeUndefined();
  });

  it("takes an Error's message, never an identity source's refusal or a non-Error", () => {
    expect(childFailureDetail(new Error("db unreachable\n  at stack"))).toBe("db unreachable");
    expect(childFailureDetail(new IdentitySourceRefused("tenant evil.example refused"))).toBe(
      undefined,
    );
    const named = new Error("domain not allowed");
    named.name = "IdentitySourceRefused";
    expect(childFailureDetail(named)).toBeUndefined();
    expect(childFailureDetail("a string")).toBeUndefined();
    const hostile = new Error("x");
    Object.defineProperty(hostile, "message", {
      get() {
        throw new Error("trap");
      },
    });
    expect(childFailureDetail(hostile)).toBeUndefined();
  });

  it("frames a detail only on failed, bounded, and keeps it out of the error's message and fields", () => {
    const frame = { v: 1 as const, id: 1, t: "error" as const, code: "failed" as const };
    const encoded = encodeFrame({ ...frame, detail: "boom" }, 4096, 4096);
    expect(decodeFrame(encoded.subarray(4), false, 60_000)).toEqual({ ...frame, detail: "boom" });
    const refused = encodeFrame({ ...frame, code: "refused", detail: "boom" }, 4096, 4096);
    expect(() => decodeFrame(refused.subarray(4), false, 60_000)).toThrow();
    const long = encodeFrame({ ...frame, detail: "x".repeat(1_025) }, 8192, 8192);
    expect(() => decodeFrame(long.subarray(4), false, 60_000)).toThrow();
  });

  async function failingPair(receiver: ConstructorParameters<typeof IsolatedRpcPeer>[2]) {
    const one = new PassThrough();
    const two = new PassThrough();
    const kernel = new IsolatedRpcPeer(one, two, receiver);
    const childPeer = new IsolatedRpcPeer(two, one, {
      errorDetail: childFailureDetail,
      handle: async (method) => {
        if (method === "refused") throw new IsolatedRpcError("refused");
        if (method === "identity") throw new IdentitySourceRefused("tenant evil.example refused");
        throw new Error(`token sk-123 rejected\n${"stack ".repeat(50)}`);
      },
    });
    return {
      call: (method: string) =>
        kernel.call(method, null).then(
          () => {
            throw new Error("expected a failure");
          },
          (error: unknown) => error,
        ),
      close: () => {
        kernel.close();
        childPeer.close();
      },
    };
  }

  it("reaches the kernel beside the error, never in what a caller sees", async () => {
    const peers = await failingPair({ acceptErrorDetail: true });
    try {
      const error = await peers.call("fails");
      expect(error).toBeInstanceOf(IsolatedRpcError);
      expect(error).toMatchObject({ code: "failed", message: "Isolated RPC handler failed" });
      expect(childErrorDetail(error)).toBe("token sk-123 rejected");
      // nothing that serializes the error carries it
      expect(JSON.stringify(error)).not.toContain("sk-123");
      expect(JSON.stringify({ ...(error as object) })).not.toContain("sk-123");
      expect(Object.values(error as object).join(" ")).not.toContain("sk-123");
      expect(String(error)).not.toContain("sk-123");
      // a typed refusal and an identity source's refusal carry none
      expect(childErrorDetail(await peers.call("refused"))).toBeUndefined();
      const identity = await peers.call("identity");
      expect(identity).toMatchObject({ code: "failed" });
      expect(childErrorDetail(identity)).toBeUndefined();
    } finally {
      peers.close();
    }
  });

  it("is dropped by a peer that does not accept details", async () => {
    const peers = await failingPair({});
    try {
      const error = await peers.call("fails");
      expect(error).toMatchObject({ code: "failed" });
      expect(childErrorDetail(error)).toBeUndefined();
    } finally {
      peers.close();
    }
  });
});
