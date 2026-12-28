import { getEventListeners } from "node:events";
import { fileURLToPath } from "node:url";
import {
  type AvailableHook,
  defineExtension,
  type ExtensionManifest,
  ExtensionPermissionError,
  type HookHandler,
  type HookOptions,
  type HookPayloads,
  type ModelRequestHookPayload,
  type ToolPreHookPayload,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationEventSchema } from "../../src/conversations/events.js";
import { createBusSubscriber } from "../../src/ctx/bus.js";
import { createExtensionContext, type KernelDeps } from "../../src/ctx/create-ctx.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { createDb } from "../../src/db/pool.js";
import type { EffectiveConfig } from "../../src/extensions/effective-config.js";
import {
  EMPTY_DENY_REASON,
  errMsg,
  HOOK_DETAIL_MAX_CHARS,
  HOOK_REASON_MAX_CHARS,
  HookNeedsConfigError,
  HookRegistry,
  type HookSource,
  OBSERVE_INFLIGHT_MAX,
  type RegisteredHook,
  sanitizeDenyReason,
} from "../../src/extensions/hooks.js";
import type { ExtensionHost } from "../../src/extensions/host.js";
import { InflightTracker } from "../../src/extensions/inflight.js";
import {
  IsolatedRpcError,
  LocalLaneDrain,
  SupersededBeforeAdmission,
} from "../../src/extensions/isolated/rpc-frame.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { EmbedTickets } from "../../src/ui/embed-tickets.js";
import type { HooksDrainState } from "../fixtures/plugins/hooks-drain/index.js";
import { prepareHostTestDb, testHost } from "../helpers/extensions.js";
import { gate } from "../helpers/runs.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let rd: Awaited<ReturnType<typeof startTestRedis>>;
let deps: KernelDeps;
let redis: Redis;
let sub: ReturnType<typeof createBusSubscriber>;
const hosts: ExtensionHost[] = [];
const fx = (n: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${n}/index.ts`, import.meta.url));
const quiet = { info() {}, warn() {}, error() {} };

beforeAll(async () => {
  [pg, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await prepareHostTestDb(pg.url, ["hooks-a", "hooks-drain", "hooky"]);
  redis = new Redis(rd.url);
  sub = createBusSubscriber(() => new Redis(rd.url));
  deps = {
    db: createDb(pg.url, 5),
    dbUrl: pg.url,
    redis,
    locks: new LockService(redis, createLogger("error")),
    busSubscriber: sub,
    redisUrl: rd.url,
    keyring: createKeyring(Buffer.alloc(32, 1), []),
    embedTokens: new EmbedTickets(createKeyring(Buffer.alloc(32, 1), [])),
    hooks: undefined,
    shares: undefined,
    runWorkers: false,
    log: quiet,
  };
});
beforeEach(async () => {
  await redis.flushdb();
});
afterAll(async () => {
  await Promise.all(hosts.map((h) => h.close()));
  await sub.close();
  redis.disconnect();
  await deps.db.destroy();
  await Promise.all([pg.stop(), rd.stop()]);
});

const scope = {
  orgId: "org-1",
  accountId: "acc-1",
  agentId: "agent-1",
  agentVersion: 1,
  conversationId: "conv-1",
  runId: "run-1",
};
const toolPre = (input: unknown = { x: 1 }): ToolPreHookPayload => ({
  ...scope,
  step: 1,
  callId: "call-1",
  toolKey: "todo_add",
  specHash: "h1",
  input,
});
const modelReq = (): ModelRequestHookPayload => ({
  ...scope,
  purpose: "step",
  step: 1,
  attempt: 1,
  provider: "p",
  model: "m",
  request: { model: "m", system: [], messages: [], tools: [], maxOutputTokens: 10, params: {} },
});

/** A fake plugin instance: hooks and an in-flight tracker. */
class Src implements HookSource {
  readonly hooks: RegisteredHook[] = [];
  readonly inflight: InflightTracker;
  constructor(readonly name: string) {
    this.inflight = new InflightTracker(name);
  }
  on<K extends AvailableHook>(mount: K, handler: HookHandler<K>, opts: HookOptions): this {
    this.hooks.push({ mount, handler: handler as HookHandler<AvailableHook>, mode: opts.mode });
    return this;
  }
}

function setup(
  opts: {
    enabled?: string[] | (() => Promise<Set<string>>);
    timeoutMs?: number;
    log?: KernelDeps["log"];
    /** Deployment state: plugin → mounts with policy hooks (M-1). */
    expected?: Record<string, string[]>;
    /** Effective configs (default: `{ of: <plugin> }` for every org). */
    effective?: (orgId: string, plugin: string) => Promise<EffectiveConfig>;
  } = {},
) {
  const sources: Src[] = [];
  const current = new Map<string, Src>();
  const enabled = opts.enabled;
  const locks = new LockService(redis, createLogger("error"));
  const r = new HookRegistry({
    instances: () => sources,
    current: (p) => current.get(p),
    expectedPolicy: (mount) =>
      Object.entries(opts.expected ?? {}).flatMap(([p, ms]) => (ms.includes(mount) ? [p] : [])),
    enabledPlugins:
      typeof enabled === "function"
        ? enabled
        : async () => new Set(enabled ?? ["alpha", "beta", "zeta"]),
    effectiveConfig:
      opts.effective ?? (async (_o, p) => ({ ok: true, config: { of: p }, source: "platform" })),
    locks,
    config: () => ({ hooks: { timeoutMs: opts.timeoutMs ?? 1000 } }),
    log: opts.log ?? quiet,
  });
  const plugin = (name: string) => {
    const s = new Src(name);
    sources.push(s);
    current.set(name, s);
    return s;
  };
  const remove = (s: Src) => {
    sources.splice(sources.indexOf(s), 1);
    if (current.get(s.name) === s) current.delete(s.name);
  };
  return { r, plugin, remove, current, sources, locks };
}

/** Resolves once no observe call of `r` is in flight (dispatch is synchronous within run()). */
const observeSettled = (r: HookRegistry) =>
  vi.waitFor(() =>
    expect((r as unknown as { observing: Map<string, number> }).observing.size).toBe(0),
  );

const signal = () => new AbortController().signal;
const warnSpy = () => {
  const warn = vi.fn();
  return { warn, log: { ...quiet, warn } };
};

describe("local title hook diagnostics", () => {
  const excerpt = "private-exchange-sentinel";
  const title = {
    orgId: scope.orgId,
    accountId: scope.accountId,
    conversationId: scope.conversationId,
    conversationKind: "local",
    runId: "",
    purpose: "title",
    step: 0,
    attempt: 1,
    provider: "p",
    model: "m",
  } as const;
  const request = {
    ...title,
    request: { model: "m", system: [], messages: [], tools: [], maxOutputTokens: 10, params: {} },
  };
  const fail = () => {
    throw new Error(excerpt);
  };

  it("preserves native title policy diagnostics", async () => {
    const { warn, log } = warnSpy();
    const { r, plugin } = setup({ log });
    plugin("alpha").on("model.request", fail, { mode: "policy" });
    const { conversationKind: _kind, ...fields } = request;
    const native = { ...scope, ...fields };
    const denial = await r.run("model.request", native, signal());
    expect(denial).toMatchObject({ allowed: false, detail: excerpt });
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ error: excerpt }),
    );
  });

  it("keeps policy and observer errors out of logs and the denial detail", async () => {
    const { warn, log } = warnSpy();
    const { r, plugin } = setup({ log });
    plugin("alpha")
      .on("model.request", fail, { mode: "policy" })
      .on("model.request", fail, { mode: "observe" })
      .on("model.response", fail, { mode: "observe" });
    const denial = await r.run("model.request", request, signal());
    expect(denial).toMatchObject({ allowed: false, cause: "hook_error" });
    await r.run(
      "model.response",
      { ...title, outcome: "ok", content: [], stopReason: null, usage: null, latencyMs: 1 },
      signal(),
    );
    await observeSettled(r);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(JSON.stringify([warn.mock.calls, denial])).not.toContain(excerpt);
  });

  it("keeps preparation failures out of logs and the denial detail", async () => {
    const { warn, log } = warnSpy();
    const { r, plugin } = setup({ log, enabled: fail });
    plugin("alpha").on("model.request", fail, { mode: "policy" });
    const denial = await r.run("model.request", request, signal());
    expect(denial).toMatchObject({ allowed: false, preflight: true });
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify([warn.mock.calls, denial])).not.toContain(excerpt);
  });

  it("keeps observer cancellation reasons out of logs", async () => {
    const info = vi.fn();
    const { r, plugin } = setup({ log: { ...quiet, info } });
    const controller = new AbortController();
    plugin("alpha").on("model.request", () => controller.abort(new Error(excerpt)), {
      mode: "observe",
    });
    await r.run("model.request", request, controller.signal);
    await observeSettled(r);
    expect(info).toHaveBeenCalledOnce();
    expect(JSON.stringify(info.mock.calls)).not.toContain(excerpt);
  });

  it("keeps private text out of explicit policy denials", async () => {
    const { r, plugin } = setup();
    plugin("alpha").on("model.request", () => ({ deny: excerpt }), { mode: "policy" });
    const denial = await r.run("model.request", request, signal());
    expect(denial).toMatchObject({ allowed: false, cause: "deny" });
    expect(JSON.stringify(denial)).not.toContain(excerpt);
  });
});

describe("HookRegistry.run: policy hooks", () => {
  it("run serially by plugin name; the first deny stops the chain", async () => {
    const { r, plugin } = setup();
    const calls: string[] = [];
    plugin("zeta").on("tool.preExecute", () => void calls.push("zeta"), { mode: "policy" });
    plugin("alpha").on(
      "tool.preExecute",
      () => {
        calls.push("alpha");
        return { deny: "x" };
      },
      { mode: "policy" },
    );
    expect(await r.run("tool.preExecute", toolPre(), signal())).toEqual({
      allowed: false,
      plugin: "alpha",
      reason: "x",
      cause: "deny",
    });
    expect(calls).toEqual(["alpha"]);
  });

  it("all allow: every hook runs, by plugin name, registration order within a plugin", async () => {
    const { r, plugin } = setup();
    const calls: string[] = [];
    const rec = (s: string) => () => void calls.push(s);
    plugin("zeta").on("tool.preExecute", rec("zeta"), { mode: "policy" });
    plugin("alpha")
      .on("tool.preExecute", rec("alpha-1"), { mode: "policy" })
      .on("tool.preExecute", rec("alpha-2"), { mode: "policy" });
    plugin("beta").on("tool.preExecute", rec("beta"), { mode: "policy" });
    expect(await r.run("tool.preExecute", toolPre(), signal())).toEqual({ allowed: true });
    expect(calls).toEqual(["alpha-1", "alpha-2", "beta", "zeta"]);
  });

  it("a throwing policy hook denies with a generic reason; the raw error is only in detail and the log", async () => {
    const { warn, log } = warnSpy();
    const { r, plugin } = setup({ log });
    plugin("alpha").on(
      "model.request",
      () => {
        throw new Error("secret internals");
      },
      { mode: "policy" },
    );
    const out = await r.run("model.request", modelReq(), signal());
    expect(out).toEqual({
      allowed: false,
      plugin: "alpha",
      reason: "The alpha policy check failed",
      cause: "hook_error",
      detail: "secret internals",
    });
    expect(JSON.stringify(warn.mock.calls)).toContain("secret internals");
  });

  it("a policy hook past hooks.timeoutMs denies (timeout, generic reason) and its signal aborts", async () => {
    const { r, plugin } = setup({ timeoutMs: 50 });
    let aborted = false;
    plugin("alpha").on(
      "tool.preExecute",
      (_p, s) =>
        new Promise<void>((resolve) => {
          s.addEventListener("abort", () => {
            aborted = true;
            resolve();
          });
        }),
      { mode: "policy" },
    );
    const out = await r.run("tool.preExecute", toolPre(), signal());
    expect(out).toMatchObject({
      allowed: false,
      plugin: "alpha",
      cause: "timeout",
      reason: "The alpha policy check did not respond in time",
    });
    expect(aborted).toBe(true);
  });

  it("deny reasons are sanitized for the model", async () => {
    const { r, plugin } = setup();
    plugin("alpha").on("tool.preExecute", () => ({ deny: "  no\n\tway\u0007 \u0000 here " }), {
      mode: "policy",
    });
    expect(await r.run("tool.preExecute", toolPre(), signal())).toMatchObject({
      reason: "no way here",
      cause: "deny",
    });
  });

  it("a plugin the organization has not enabled is not called", async () => {
    const { r, plugin } = setup({ enabled: ["zeta"] });
    const alpha = vi.fn(() => ({ deny: "x" }));
    plugin("alpha").on("tool.preExecute", alpha, { mode: "policy" });
    expect(await r.run("tool.preExecute", toolPre(), signal())).toEqual({ allowed: true });
    expect(alpha).not.toHaveBeenCalled();
  });

  it("the payload is a deep-frozen copy: mutating it is a hook_error", async () => {
    const original = toolPre({ nested: { x: 1 } });
    const { r, plugin } = setup();
    plugin("alpha").on(
      "tool.preExecute",
      (p) => {
        (p.input as { nested: { x: number } }).nested.x = 2;
      },
      { mode: "policy" },
    );
    expect(await r.run("tool.preExecute", original, signal())).toMatchObject({
      allowed: false,
      cause: "hook_error",
    });
    expect(original.input).toEqual({ nested: { x: 1 } });
    expect(Object.isFrozen(original)).toBe(false);
  });

  it("cancelling a freeze reopens policy groups without replaying the group in progress", async () => {
    const { r, plugin } = setup();
    const src = plugin("alpha");
    const freeze = new AbortController();
    let finish!: () => void;
    const first = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const log: string[] = [];
    src.on(
      "tool.preExecute",
      async () => {
        log.push("one");
        if (log.length === 1) await first;
      },
      { mode: "policy" },
    );
    src.on(
      "tool.preExecute",
      () => {
        log.push("two");
      },
      { mode: "policy" },
    );
    const run = () => r.run("tool.preExecute", toolPre(), signal());
    const running = run();
    await vi.waitFor(() => expect(log).toEqual(["one"]));
    const pause = r.pausePolicyGroups(src, freeze.signal);
    const waiting = run();
    freeze.abort(new Error("attempt expired"));
    await expect(pause).rejects.toThrow("attempt expired");
    expect(await waiting).toEqual({ allowed: true });
    expect(log).toEqual(["one", "one", "two"]);
    finish();
    expect(await running).toEqual({ allowed: true });
    expect(log).toEqual(["one", "one", "two", "two"]);
  });

  it.each(["commit", "abort", "crossing"])(
    "bounds policy release across a frozen burst on %s",
    async (mode) => {
      const { r, plugin, remove } = setup();
      const old = plugin("alpha");
      const decision = gate(),
        finish = gate();
      const source = {};
      const seen: number[] = [];
      let running = 0,
        peak = 0,
        arrived = 0;
      const handle = async (event: ToolPreHookPayload) => {
        seen.push((event.input as { n: number }).n);
        peak = Math.max(peak, ++running);
        await finish.promise;
        running--;
      };
      const crossing = async () => {
        arrived++;
        await decision.promise;
        throw new SupersededBeforeAdmission(source);
      };
      old.on("tool.preExecute", mode === "crossing" ? crossing : handle, { mode: "policy" });
      const barrier = {
        source,
        config: async () => 1,
        wait: async () => {
          arrived++;
          await decision.promise;
          if (mode === "commit") throw new SupersededBeforeAdmission(source);
        },
      };
      if (mode !== "crossing") old.inflight.installGate = barrier;
      const run = (n: number, s = signal()) => r.run("tool.preExecute", toolPre({ n }), s);
      const burst = Array.from({ length: 10 }, (_, i) => run(i));
      await vi.waitFor(() => expect(arrived).toBeGreaterThanOrEqual(mode === "crossing" ? 10 : 6));
      if (mode !== "abort") {
        remove(old);
        const next = plugin("alpha").on("tool.preExecute", handle, { mode: "policy" });
        old.inflight.installGate = { ...barrier, target: new WeakRef(next.inflight) };
      } else delete old.inflight.installGate;
      decision.open();
      await vi.waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(6));
      const next = run(10);
      const cancel = new AbortController();
      const cancelled = run(11, cancel.signal);
      cancel.abort(new Error("withdrawn"));
      await expect(cancelled).rejects.toThrow("withdrawn");
      finish.open();
      expect(await Promise.all([...burst, next])).toEqual(Array(11).fill({ allowed: true }));
      expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 11 }, (_, i) => i));
      expect(peak).toBe(6);
    },
  );

  it("paces frozen policy groups independently for each org", async () => {
    const { r, plugin } = setup({ timeoutMs: 5000 });
    const a = gate(),
      b = gate();
    const seen: string[] = [];
    const src = plugin("alpha").on(
      "tool.preExecute",
      async ({ orgId }) => {
        seen.push(orgId);
        await (orgId === "a" ? a : b).promise;
      },
      { mode: "policy" },
    );
    src.inflight.installGate = { source: {}, config: async () => 1, wait: async () => {} };
    const burst = (orgId: string) =>
      Promise.all(
        Array.from({ length: 8 }, () =>
          r.run("tool.preExecute", { ...toolPre(), orgId }, signal()),
        ),
      );
    const count = (org: string) => seen.filter((x) => x === org).length;
    const first = burst("a");
    try {
      await vi.waitFor(() => expect(count("a")).toBe(6));
      const second = burst("b");
      await vi.waitFor(() => expect([count("a"), count("b")]).toEqual([6, 6]));
      b.open();
      expect(await second).toEqual(Array(8).fill({ allowed: true }));
      expect(count("a")).toBe(6);
    } finally {
      a.open();
      b.open();
    }
    expect(await first).toEqual(Array(8).fill({ allowed: true }));
  });

  it("denies a queued policy group at its own deadline without invoking the hook", async () => {
    const options = { timeoutMs: 5000 };
    const { r, plugin } = setup(options);
    const finish = gate();
    const handler = vi.fn(() => finish.promise);
    const src = plugin("alpha").on("tool.preExecute", handler, { mode: "policy" });
    src.inflight.installGate = { source: {}, config: async () => 1, wait: async () => {} };
    const run = () => r.run("tool.preExecute", toolPre(), signal());
    const busy = Array.from({ length: 6 }, run);
    try {
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(6));
      options.timeoutMs = 100;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const settled = vi.fn();
      const queued = run().then(settled);
      await vi.advanceTimersByTimeAsync(60);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(40);
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ allowed: false, plugin: "alpha", cause: "timeout" }),
      );
      await queued;
    } finally {
      vi.useRealTimers();
      finish.open();
    }
    expect(await Promise.all(busy)).toEqual(Array(6).fill({ allowed: true }));
    expect(handler).toHaveBeenCalledTimes(6);
  });

  it("buffers a full org lane queue during a freeze and reports overflow separately", async () => {
    const { r, plugin } = setup({ timeoutMs: 5000 });
    const decision = gate();
    const handler = vi.fn(() => {});
    const src = plugin("alpha").on("tool.preExecute", handler, { mode: "policy" });
    const wait = vi.fn(() => decision.promise);
    src.inflight.installGate = { source: {}, config: async () => 1, wait };
    const run = () => r.run("tool.preExecute", toolPre(), signal());
    const pending = Array.from({ length: 6 + 256 }, run);
    try {
      await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(6));
      const denied = await run();
      expect
        .soft(denied)
        .toMatchObject({ allowed: false, plugin: "alpha", cause: "release_queue_full" });
      expect(
        ConversationEventSchema.safeParse({
          type: "hook_denied",
          payload: { ...denied, mount: "tool.preExecute", step: 1 },
        }).success,
      ).toBe(true);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      decision.open();
    }
    const outcomes = await Promise.all(pending);
    expect(outcomes.filter((o) => o.allowed)).toHaveLength(262);
    expect(handler).toHaveBeenCalledTimes(262);
  });

  it("charges a policy group pause to the original hook deadline", async () => {
    const { r, plugin } = setup({ timeoutMs: 50 });
    const first = vi.fn();
    const src = plugin("alpha")
      .on("tool.preExecute", first, { mode: "policy" })
      .on("tool.preExecute", () => {}, { mode: "policy" });
    const resume = await r.pausePolicyGroups(src, signal());
    try {
      expect(await r.run("tool.preExecute", toolPre(), signal())).toMatchObject({
        allowed: false,
        cause: "timeout",
      });
      expect(first).not.toHaveBeenCalled();
    } finally {
      resume();
    }
    expect(await r.run("tool.preExecute", toolPre(), signal())).toEqual({ allowed: true });
    expect(first).toHaveBeenCalledOnce();
  });

  it.each([
    "commit",
    "disabled",
    "expired",
    "already admitted",
    "wire",
    "wrong source",
    "second switch",
    "missing policy",
  ] as const)(
    "checks the replacement policy and never replays an admitted call (%s)",
    async (mode) => {
      let generation = 1;
      const { r, plugin, remove } = setup({
        enabled: async () => new Set(mode === "disabled" && generation === 2 ? [] : ["alpha"]),
        effective: async () => ({ ok: true, config: generation, source: "platform" }),
      });
      const old = plugin("alpha");
      const invoked = vi.fn();
      const source = {};
      old.on(
        "tool.preExecute",
        () => {
          remove(old);
          generation++;
          const next = plugin("alpha");
          old.inflight.installGate = {
            source,
            target: new WeakRef(next.inflight),
            wait: async () => {},
            config: async () => 2,
          };
          if (mode !== "missing policy")
            next.on(
              "tool.preExecute",
              (_event, _signal, config) => {
                invoked(config?.config);
                if (mode === "second switch") {
                  remove(next);
                  const third = plugin("alpha");
                  third.on(
                    "tool.preExecute",
                    () => {
                      invoked(3);
                    },
                    { mode: "policy" },
                  );
                  next.inflight.installGate = {
                    source,
                    target: new WeakRef(third.inflight),
                    wait: async () => {},
                    config: async () => 3,
                  };
                  throw new SupersededBeforeAdmission(source);
                }
              },
              { mode: "policy" },
            );
          if (mode === "already admitted") throw new LocalLaneDrain();
          if (mode === "wire") throw new IsolatedRpcError("draining");
          throw new SupersededBeforeAdmission(
            mode === "wrong source" ? {} : source,
            mode === "expired" ? 0 : undefined,
          );
        },
        { mode: "policy" },
      );
      const result = await r.run("tool.preExecute", toolPre(), signal());
      expect(result.allowed).toBe(mode === "commit");
      expect(invoked.mock.calls).toEqual(
        mode === "commit" || mode === "second switch" ? [[2]] : [],
      );
    },
  );

  it("denies a revoked decision even when a replacement generation is ready", async () => {
    const { r, plugin, current, remove } = setup();
    const old = plugin("alpha");
    old.on("tool.preExecute", () => new Promise<void>(() => {}), { mode: "policy" });
    const running = r.run("tool.preExecute", toolPre(), signal());
    await vi.waitFor(() => expect(old.inflight.size).toBe(1));
    // upgrade: the new generation replaces the old one, which is then aborted
    remove(old);
    const next = plugin("alpha");
    next.on("tool.preExecute", () => ({ deny: "from the new generation" }), { mode: "policy" });
    expect(current.get("alpha")).toBe(next);
    old.inflight.abort();
    expect(await running).toMatchObject({ allowed: false, cause: "hook_error" });
  });

  it("a hook cut off by revocation with no current generation denies", async () => {
    const { r, plugin, remove } = setup();
    const old = plugin("alpha");
    old.on("tool.preExecute", () => new Promise<void>(() => {}), { mode: "policy" });
    const running = r.run("tool.preExecute", toolPre(), signal());
    await vi.waitFor(() => expect(old.inflight.size).toBe(1));
    remove(old);
    old.inflight.abort();
    expect(await running).toMatchObject({
      allowed: false,
      plugin: "alpha",
      cause: "hook_error",
      reason: "The alpha policy check failed",
    });
  });
});

describe("HookRegistry.run: observe hooks", () => {
  it("policy-only dispatch skips observation and its config lookup", async () => {
    const effective = vi.fn(
      async (_org: string, plugin: string): Promise<EffectiveConfig> => ({
        ok: true,
        config: { plugin },
        source: "platform",
      }),
    );
    const { r, plugin } = setup({ effective });
    const observe = vi.fn();
    plugin("alpha").on("model.request", observe, { mode: "observe" });
    plugin("beta").on("model.request", () => ({ deny: "no" }), { mode: "policy" });

    const out = await r.run("model.request", modelReq(), signal(), { policyOnly: true });
    expect(out).toMatchObject({ allowed: false, plugin: "beta" });
    expect(effective.mock.calls.map(([, name]) => name)).toEqual(["beta"]);
    expect(observe).not.toHaveBeenCalled();
  });

  it("are fire-and-forget: run never waits for them, and they run even when the call is denied", async () => {
    const { r, plugin } = setup();
    let release: () => void = () => {};
    const observed: string[] = [];
    plugin("alpha").on(
      "tool.preExecute",
      () =>
        new Promise<void>((resolve) => {
          observed.push("alpha");
          release = resolve;
        }),
      { mode: "observe" },
    );
    plugin("beta").on("tool.preExecute", () => ({ deny: "no" }), { mode: "policy" });
    plugin("zeta").on("tool.preExecute", () => ({ deny: "ignored" }), { mode: "observe" });
    const out = await r.run("tool.preExecute", toolPre(), signal());
    expect(out).toMatchObject({ allowed: false, plugin: "beta", reason: "no" });
    await vi.waitFor(() => expect(observed).toEqual(["alpha"]));
    release();
  });

  it("a throwing observe hook warns once per plugin and mount per minute (Redis TTL)", async () => {
    const { warn, log } = warnSpy();
    const { r, plugin } = setup({ log });
    const boom = () => {
      throw new Error("observe failed");
    };
    plugin("alpha")
      .on("tool.preExecute", boom, { mode: "observe" })
      .on("tool.postExecute", boom, { mode: "observe" });
    for (let i = 0; i < 3; i++) {
      expect(await r.run("tool.preExecute", toolPre(), signal())).toEqual({ allowed: true });
    }
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ plugin: "alpha", mount: "tool.preExecute" });
    await r.run(
      "tool.postExecute",
      { ...toolPre(), isError: false, content: "ok", durationMs: 1 },
      signal(),
    );
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    const keys = await redis.keys("*hook-warn*");
    expect(keys.length).toBe(2);
    for (const k of keys) {
      const ttl = await redis.pttl(k);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60_000);
    }
  });

  it("an observe hook past hooks.timeoutMs is aborted and warned about", async () => {
    const { warn, log } = warnSpy();
    const { r, plugin } = setup({ timeoutMs: 30, log });
    let aborted = false;
    plugin("alpha").on(
      "tool.preExecute",
      (_p, s) =>
        new Promise<void>((resolve) => {
          s.addEventListener("abort", () => {
            aborted = true;
            resolve();
          });
        }),
      { mode: "observe" },
    );
    expect(await r.run("tool.preExecute", toolPre(), signal())).toEqual({ allowed: true });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(aborted).toBe(true);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ error: "timed out after 30 ms" });
  });

  it("mutating the payload in an observe hook is ignored", async () => {
    const { r, plugin } = setup();
    plugin("alpha").on(
      "tool.preExecute",
      (p) => {
        (p.input as { x: number }).x = 2;
      },
      { mode: "observe" },
    );
    const original = toolPre({ x: 1 });
    expect(await r.run("tool.preExecute", original, signal())).toEqual({ allowed: true });
    expect(original.input).toEqual({ x: 1 });
  });

  it(`at most ${OBSERVE_INFLIGHT_MAX} observe calls per plugin are in flight; overflow is dropped with a warning`, async () => {
    const { warn, log } = warnSpy();
    const { r, plugin } = setup({ timeoutMs: 10_000, log });
    let started = 0;
    const releases: (() => void)[] = [];
    const alpha = plugin("alpha").on(
      "tool.preExecute",
      () =>
        new Promise<void>((resolve) => {
          started += 1;
          releases.push(resolve);
        }),
      { mode: "observe" },
    );
    for (let i = 0; i < OBSERVE_INFLIGHT_MAX + 3; i++) {
      await r.run("tool.preExecute", toolPre(), signal());
    }
    await vi.waitFor(() => expect(started).toBe(OBSERVE_INFLIGHT_MAX));
    expect(alpha.inflight.size).toBe(OBSERVE_INFLIGHT_MAX);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(String(warn.mock.calls[0]?.[0])).toContain("dropped");
    for (const f of releases) f();
    await vi.waitFor(() => expect(alpha.inflight.size).toBe(0));
    // capacity is back
    await r.run("tool.preExecute", toolPre(), signal());
    await vi.waitFor(() => expect(started).toBe(OBSERVE_INFLIGHT_MAX + 1));
    for (const f of releases) f();
  });
});

describe("HookRegistry.run: failures before the hooks run (Ruling R10)", () => {
  const failingEnablement = async (): Promise<Set<string>> => {
    throw new Error("pg down");
  };

  it("enablement lookup throws with a policy hook on the mount: deny, generic reason", async () => {
    const { warn, log } = warnSpy();
    const { r, plugin } = setup({ enabled: failingEnablement, log });
    plugin("zeta").on("tool.preExecute", () => {}, { mode: "policy" });
    plugin("alpha").on("tool.preExecute", () => {}, { mode: "observe" });
    const out = await r.run("tool.preExecute", toolPre(), signal());
    expect(out).toMatchObject({
      allowed: false,
      plugin: "zeta",
      reason: "The zeta policy check failed",
      cause: "hook_error",
      preflight: true,
    });
    // the audit text must not claim zeta caused the failure
    const detail = (out.allowed === false && out.detail) || "";
    expect(detail).toContain("before any plugin was called");
    expect(detail).toContain("named only as the first policy plugin");
    expect(detail).toContain("pg down");
    expect(JSON.stringify(warn.mock.calls)).toContain("pg down");
  });

  it("enablement lookup throws with only observe hooks: allow and warn", async () => {
    const { warn, log } = warnSpy();
    const { r, plugin } = setup({ enabled: failingEnablement, log });
    const alpha = vi.fn();
    plugin("alpha").on("tool.preExecute", alpha, { mode: "observe" });
    expect(await r.run("tool.preExecute", toolPre(), signal())).toEqual({ allowed: true });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(alpha).not.toHaveBeenCalled();
  });

  it("an uncloneable payload with a policy hook: deny; with only observe hooks: allow", async () => {
    const bad = toolPre({ fn: () => 1 });
    const policy = setup();
    policy.plugin("alpha").on("tool.preExecute", () => {}, { mode: "policy" });
    expect(await policy.r.run("tool.preExecute", bad, signal())).toMatchObject({
      allowed: false,
      cause: "hook_error",
      reason: "The alpha policy check failed",
    });
    const observe = setup();
    observe.plugin("alpha").on("tool.preExecute", () => {}, { mode: "observe" });
    expect(await observe.r.run("tool.preExecute", bad, signal())).toEqual({ allowed: true });
  });
});

describe("HookRegistry.run: the caller's abort", () => {
  it("an already aborted signal throws its reason", async () => {
    const { r, plugin } = setup();
    const hook = vi.fn();
    plugin("alpha").on("tool.preExecute", hook, { mode: "policy" });
    const ac = new AbortController();
    const reason = new Error("caller gave up");
    ac.abort(reason);
    await expect(r.run("tool.preExecute", toolPre(), ac.signal)).rejects.toBe(reason);
    expect(hook).not.toHaveBeenCalled();
  });

  it("an abort while a policy hook runs throws the reason, never a deny; later hooks don't run", async () => {
    const { r, plugin } = setup({ timeoutMs: 10_000 });
    const ac = new AbortController();
    const reason = new Error("caller gave up");
    plugin("alpha").on(
      "tool.preExecute",
      () => {
        queueMicrotask(() => ac.abort(reason));
        return new Promise<void>(() => {});
      },
      { mode: "policy" },
    );
    const zeta = vi.fn();
    plugin("zeta").on("tool.preExecute", zeta, { mode: "policy" });
    await expect(r.run("tool.preExecute", toolPre(), ac.signal)).rejects.toBe(reason);
    expect(zeta).not.toHaveBeenCalled();
  });
});

describe("HookRegistry: listeners and detail", () => {
  it("many runs on one signal leave no abort listeners behind", async () => {
    const { r, plugin } = setup();
    plugin("alpha").on("tool.preExecute", () => {}, { mode: "policy" });
    plugin("beta").on("tool.preExecute", () => ({ deny: "no" }), { mode: "policy" });
    const ac = new AbortController();
    const before = getEventListeners(ac.signal, "abort").length;
    for (let i = 0; i < 50; i++) await r.run("tool.preExecute", toolPre(), ac.signal);
    expect(getEventListeners(ac.signal, "abort").length).toBe(before);
  });

  it(`detail is clipped to ${HOOK_DETAIL_MAX_CHARS} characters`, async () => {
    const { r, plugin } = setup();
    plugin("alpha").on(
      "tool.preExecute",
      () => {
        throw new Error("e".repeat(10_000));
      },
      { mode: "policy" },
    );
    const out = await r.run("tool.preExecute", toolPre(), signal());
    expect(out.allowed === false && out.detail?.length).toBe(HOOK_DETAIL_MAX_CHARS);
  });
});

describe("HookRegistry.run: a policy plugin not loaded on this replica (M-1)", () => {
  it("fails closed: generic reason, notLoaded, a throttled warning naming the plugin; no hook runs", async () => {
    const { warn, log } = warnSpy();
    const { r, plugin, locks } = setup({ expected: { beta: ["tool.preExecute"] }, log });
    const alpha = vi.fn();
    const observed = vi.fn();
    plugin("alpha").on("tool.preExecute", alpha, { mode: "policy" });
    plugin("zeta").on("tool.preExecute", observed, { mode: "observe" });
    expect(await r.run("tool.preExecute", toolPre(), signal())).toMatchObject({
      allowed: false,
      plugin: "beta",
      reason: "The beta policy check is unavailable",
      cause: "hook_error",
      notLoaded: true,
      detail: expect.stringContaining("not loaded on this replica"),
    });
    expect(alpha).not.toHaveBeenCalled();
    // observe hooks still see the denied call
    await vi.waitFor(() => expect(observed).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("policy extension not loaded"),
        expect.objectContaining({ plugin: "beta", mount: "tool.preExecute" }),
      ),
    );
    // a warning is logged only after its throttle lease resolves; the run starts the lease
    // synchronously, so awaiting the leases it started settles any duplicate warning
    const leases: Promise<unknown>[] = [];
    const lease = locks.lease.bind(locks);
    vi.spyOn(locks, "lease").mockImplementation((...a) => {
      const p = lease(...a);
      leases.push(p);
      return p;
    });
    await r.run("tool.preExecute", toolPre(), signal());
    expect(leases.length).toBeGreaterThan(0);
    await Promise.allSettled(leases);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("not loaded"))).toHaveLength(1);
  });

  it("has() is true with no local hooks; denies without any local instance", async () => {
    const { r } = setup({ expected: { beta: ["model.request"] } });
    expect(r.has("model.request")).toBe(true);
    expect(r.has("tool.preExecute")).toBe(false);
    expect(r.has("model.response")).toBe(false);
    expect(await r.run("model.request", modelReq(), signal())).toMatchObject({
      allowed: false,
      plugin: "beta",
      notLoaded: true,
    });
  });

  it("an organization that has not enabled the plugin is not affected", async () => {
    const { r } = setup({ expected: { beta: ["tool.preExecute"] }, enabled: ["alpha"] });
    expect(await r.run("tool.preExecute", toolPre(), signal())).toEqual({ allowed: true });
  });

  it("a loaded observer cannot replace an expected policy", async () => {
    const { r, plugin } = setup({ expected: { beta: ["tool.preExecute"] } });
    plugin("beta").on("tool.preExecute", () => {}, { mode: "observe" });
    expect(await r.run("tool.preExecute", toolPre(), signal())).toMatchObject({
      allowed: false,
      notLoaded: true,
    });
  });
});

describe("HookRegistry: the effective config per organization (layering spec A §6)", () => {
  /** org-a needs configuration for `guard`; org-b has a copy whose `baseUrl` is "org-b". */
  const effective = async (orgId: string, plugin: string): Promise<EffectiveConfig> => {
    if (plugin === "guard" && orgId === "org-a") {
      return { ok: false, issues: [{ path: "baseUrl", segments: ["baseUrl"], message: "x" }] };
    }
    return {
      ok: true,
      config: { baseUrl: orgId === "org-b" ? "org-b" : "platform" },
      source: orgId === "org-b" ? "copy" : "platform",
    };
  };
  const inOrg = (orgId: string): ModelRequestHookPayload => ({ ...modelReq(), orgId });

  it("passes each hook its plugin's effective config for the payload's org", async () => {
    const { r, plugin } = setup({ enabled: ["guard", "zeta"], effective });
    const policy = vi.fn();
    const observe = vi.fn();
    plugin("guard").on("model.request", policy, { mode: "policy" });
    plugin("zeta").on("model.request", observe, { mode: "observe" });
    expect(await r.run("model.request", inOrg("org-b"), signal())).toEqual({ allowed: true });
    expect(policy.mock.calls[0]?.[2]).toEqual({ config: { baseUrl: "org-b" } });
    await vi.waitFor(() => expect(observe).toHaveBeenCalledOnce());
    expect(observe.mock.calls[0]?.[2]).toEqual({ config: { baseUrl: "org-b" } });
    await r.run("model.request", inOrg("org-c"), signal());
    expect(policy.mock.calls[1]?.[2]).toEqual({ config: { baseUrl: "platform" } });
  });

  it("a policy hook of a plugin needing configuration in the org denies there without running", async () => {
    const { r, plugin } = setup({ enabled: ["guard", "zeta"], effective });
    const policy = vi.fn();
    const other = vi.fn();
    const observe = vi.fn();
    plugin("guard").on("model.request", policy, { mode: "policy" });
    plugin("zeta")
      .on("model.request", other, { mode: "policy" })
      .on("model.request", observe, { mode: "observe" });
    expect(await r.run("model.request", inOrg("org-a"), signal())).toMatchObject({
      allowed: false,
      plugin: "guard",
      reason: "The guard policy check is unavailable",
      cause: "hook_error",
      needsConfig: true,
      detail: expect.stringContaining("needs configuration in this organization"),
    });
    expect(policy).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
    // other plugins' observe hooks still see the denied call
    await vi.waitFor(() => expect(observe).toHaveBeenCalledOnce());
    expect(await r.run("model.request", inOrg("org-b"), signal())).toEqual({ allowed: true });
    expect(policy).toHaveBeenCalledOnce();
  });

  it("an observe hook of a plugin needing configuration in the org is skipped there", async () => {
    const { r, plugin } = setup({ enabled: ["guard"], effective });
    const observe = vi.fn();
    plugin("guard").on("model.request", observe, { mode: "observe" });
    expect(await r.run("model.request", inOrg("org-a"), signal())).toEqual({ allowed: true });
    await observeSettled(r);
    expect(observe).not.toHaveBeenCalled();
    await r.run("model.request", inOrg("org-b"), signal());
    await vi.waitFor(() => expect(observe).toHaveBeenCalledOnce());
  });

  it("a config read that fails denies with a policy hook (R10) and skips observe-only", async () => {
    const failing = async (): Promise<EffectiveConfig> => {
      throw new Error("redis down");
    };
    const policyOnly = setup({ enabled: ["guard"], effective: failing });
    const policy = vi.fn();
    policyOnly.plugin("guard").on("model.request", policy, { mode: "policy" });
    expect(await policyOnly.r.run("model.request", inOrg("org-b"), signal())).toMatchObject({
      allowed: false,
      plugin: "guard",
      cause: "hook_error",
      preflight: true,
    });
    expect(policy).not.toHaveBeenCalled();
    const observeOnly = setup({ enabled: ["guard"], effective: failing });
    const observe = vi.fn();
    observeOnly.plugin("guard").on("model.request", observe, { mode: "observe" });
    expect(await observeOnly.r.run("model.request", inOrg("org-b"), signal())).toEqual({
      allowed: true,
    });
    await observeSettled(observeOnly.r);
    expect(observe).not.toHaveBeenCalled();
  });

  it("usage.report handlers get the config, and are not called where it is not valid", async () => {
    const { r, plugin } = setup({ enabled: ["guard"], effective });
    const handler = vi.fn();
    plugin("guard").on("usage.report", handler, { mode: "observe" });
    const [h] = r.handlers("usage.report");
    const payload = (orgId: string) => ({ orgId }) as HookPayloads["usage.report"];
    await h?.handler(payload("org-b"), signal());
    expect(handler.mock.calls[0]?.[2]).toEqual({ config: { baseUrl: "org-b" } });
    await expect(h?.handler(payload("org-a"), signal())).rejects.toBeInstanceOf(
      HookNeedsConfigError,
    );
    expect(handler).toHaveBeenCalledOnce();
  });
});

describe("HookRegistry: has / handlers", () => {
  it("no handlers: has() is false and run allows without querying the organization", async () => {
    const enabledPlugins = vi.fn(async () => new Set<string>());
    const { r } = setup({ enabled: enabledPlugins });
    expect(r.has("tool.preExecute")).toBe(false);
    expect(await r.run("tool.preExecute", toolPre(), signal())).toEqual({ allowed: true });
    expect(enabledPlugins).not.toHaveBeenCalled();
  });

  it("has() follows the active instances", () => {
    const { r, plugin, remove } = setup();
    const a = plugin("alpha").on("tool.preExecute", () => {}, { mode: "observe" });
    expect(r.has("tool.preExecute")).toBe(true);
    expect(r.has("model.request")).toBe(false);
    remove(a);
    expect(r.has("tool.preExecute")).toBe(false);
  });

  it("handlers('usage.report') lists handlers by plugin name, tracked as in-flight calls", async () => {
    const { r, plugin } = setup();
    let inflight = -1;
    const zeta = plugin("zeta");
    zeta.on(
      "usage.report",
      async () => {
        inflight = zeta.inflight.size;
      },
      { mode: "observe" },
    );
    plugin("alpha").on("usage.report", async () => {}, { mode: "observe" });
    const hs = r.handlers("usage.report");
    expect(hs.map((x) => x.plugin)).toEqual(["alpha", "zeta"]);
    await hs[1]?.handler({} as HookPayloads["usage.report"], signal());
    expect(inflight).toBe(1);
  });
});

describe("helpers", () => {
  it("sanitizeDenyReason: control characters, whitespace, clipping by code point, empty", () => {
    expect(sanitizeDenyReason("a\u0000b\r\nc\u009fd")).toBe("a b c d");
    expect(sanitizeDenyReason(" \n\t ")).toBe(EMPTY_DENY_REASON);
    expect(sanitizeDenyReason("")).toBe(EMPTY_DENY_REASON);
    const long = sanitizeDenyReason("x".repeat(1000));
    expect(long.length).toBe(HOOK_REASON_MAX_CHARS);
    // the clip point falls inside an astral character: it is dropped whole, never split
    const emoji = sanitizeDenyReason(`${"x".repeat(HOOK_REASON_MAX_CHARS - 2)}${"😀".repeat(10)}`);
    expect(emoji.length).toBeLessThanOrEqual(HOOK_REASON_MAX_CHARS);
    expect(emoji.endsWith("x…")).toBe(true);
    expect(emoji).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it("errMsg survives a throwing toString / message", () => {
    const evil = {
      toString() {
        throw new Error("nope");
      },
    };
    expect(errMsg(evil)).toBe("unprintable error");
    const e = new Error("x");
    Object.defineProperty(e, "message", {
      get() {
        throw new Error("nope");
      },
    });
    expect(errMsg(e)).toBe("unprintable error");
  });
});

const manifest = (): ExtensionManifest =>
  defineExtension({
    name: "hooky",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: {
      hooks: ["tool.preExecute", "model.request", "model.response", "session.start"],
      policyHooks: ["tool.preExecute"],
    },
    setup() {},
  });

describe("ctx.hooks.on", () => {
  it("keeps the hook on the ctx and in the ledger; closing the ctx revokes it", async () => {
    const ctx = createExtensionContext(deps, manifest(), undefined);
    ctx.hooks.on("tool.preExecute", () => {}, { mode: "policy" });
    ctx.sealTools();
    expect(ctx.ledger.list().map((x) => `${x.kind}:${x.key}`)).toEqual(["hook:tool.preExecute"]);
    expect(ctx.registeredHooks.map((h) => `${h.mount}/${h.mode}`)).toEqual([
      "tool.preExecute/policy",
    ]);
    await ctx.close();
    expect(ctx.registeredHooks).toEqual([]);
  });

  it("rejects an allow when the policy lease cannot be confirmed after dispatch", async () => {
    let confirmed = true;
    const lease = {
      check: vi.fn(async () => confirmed),
      refusalOf: () => "unconfirmed",
      onRefused() {},
      detach() {},
      close() {},
    };
    const ctx = createExtensionContext(
      { ...deps, leases: { open: () => lease as never } },
      manifest(),
      undefined,
    );
    try {
      ctx.hooks.on(
        "tool.preExecute",
        () => {
          confirmed = false;
        },
        { mode: "policy" },
      );
      const [hook] = ctx.registeredHooks;
      if (!hook) throw new Error("missing policy hook");
      await expect(hook.handler(toolPre(), signal(), { config: {} })).rejects.toThrow(
        ExtensionPermissionError,
      );
      expect(lease.check).toHaveBeenCalledTimes(3);
    } finally {
      await ctx.close();
    }
  });

  it("throws for the four illegal uses", async () => {
    const ctx = createExtensionContext(deps, manifest(), undefined);
    try {
      // not declared in permissions.hooks
      expect(() => ctx.hooks.on("tool.postExecute", () => {}, { mode: "observe" })).toThrow(
        ExtensionPermissionError,
      );
      // declared, but reserved (not in HOOKS_AVAILABLE)
      const reserved = () =>
        ctx.hooks.on("session.start" as "model.request", () => {}, { mode: "observe" });
      expect(reserved).toThrow(/not available/);
      expect(reserved).not.toThrow(ExtensionPermissionError);
      // policy on a mount point that cannot deny
      expect(() => ctx.hooks.on("model.response", () => {}, { mode: "policy" })).toThrow(/policy/);
      // policy on a mount point missing from permissions.policyHooks (M-1)
      expect(() => ctx.hooks.on("model.request", () => {}, { mode: "policy" })).toThrow(
        ExtensionPermissionError,
      );
      ctx.sealTools();
      // outside setup
      expect(() => ctx.hooks.on("tool.preExecute", () => {}, { mode: "observe" })).toThrow(
        /only allowed during setup/,
      );
      expect(ctx.registeredHooks).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});

describe("plugin host", () => {
  const drainState = () => {
    const g = globalThis as { __hooksDrain?: HooksDrainState };
    g.__hooksDrain = { setups: 0, calls: [], gate: undefined };
    let release: () => void = () => {};
    g.__hooksDrain.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { s: g.__hooksDrain, release };
  };

  it("unload and reload revoke the instance's hooks through the ledger", async () => {
    const h = testHost(deps, {}, { registry: new ExtensionRegistry(), autoApprove: true });
    hosts.push(h);
    await h.load([fx("hooks-a")]);
    vi.spyOn(h, "enabledPlugins").mockResolvedValue(new Set(["hooks-a"]));
    expect(h.hooks.has("tool.preExecute")).toBe(true);
    expect(h.hooks.has("model.response")).toBe(true);
    const first = h.current("hooks-a");
    expect(first?.registrations().map((x) => `${x.kind}:${x.key}`)).toEqual([
      "hook:tool.preExecute",
      "hook:model.response",
    ]);

    await h.reload("hooks-a", { drainMs: 0 });
    expect(first?.hooks).toEqual([]);
    expect(await h.hooks.run("tool.preExecute", toolPre({ deny: true }), signal())).toEqual({
      allowed: false,
      plugin: "hooks-a",
      reason: "blocked by hooks-a",
      cause: "deny",
    });

    await h.unload("hooks-a", { drainMs: 0 });
    expect(h.hooks.has("model.response")).toBe(false);
    // M-1: deployment state still expects its policy hook (approved snapshot), so calls fail closed
    expect(h.expectedPolicy("tool.preExecute")).toEqual(["hooks-a"]);
    expect(h.hooks.has("tool.preExecute")).toBe(true);
    expect(await h.hooks.run("tool.preExecute", toolPre(), signal())).toMatchObject({
      allowed: false,
      plugin: "hooks-a",
      notLoaded: true,
    });
  });

  it("during an upgrade's drain window each hook fires exactly once, and the old call is drained", async () => {
    const { s, release } = drainState();
    const h = testHost(deps, {}, { registry: new ExtensionRegistry(), autoApprove: true });
    hosts.push(h);
    await h.load([fx("hooks-drain")]);
    vi.spyOn(h, "enabledPlugins").mockResolvedValue(new Set(["hooks-drain"]));
    const old = h.current("hooks-drain");
    // call A is held inside generation 1's policy hook
    const a = h.hooks.run("tool.preExecute", toolPre({ hold: 1 }), signal());
    await vi.waitFor(() => expect(s.calls).toEqual(["policy:1"]));
    const reloading = h.reload("hooks-drain", { drainMs: 10_000 });
    await vi.waitFor(() => expect(h.current("hooks-drain")).not.toBe(old));
    // call B during the drain window: only generation 2 fires
    expect(await h.hooks.run("tool.preExecute", toolPre(), signal())).toMatchObject({
      reason: "generation 2",
    });
    expect(old?.inflight.size).toBe(1);
    release();
    // A finishes on generation 1 (drained, not aborted); the reload then completes
    expect(await a).toMatchObject({ reason: "generation 1", cause: "deny" });
    await reloading;
    await vi.waitFor(() => expect(s.calls.filter((c) => c.startsWith("observe")).length).toBe(2));
    expect([...s.calls].sort()).toEqual(["observe:2", "observe:2", "policy:1", "policy:2"]);
  });

  it("a policy hook cut off at the end of the drain denies without retrying", async () => {
    const { s, release } = drainState();
    const h = testHost(deps, {}, { registry: new ExtensionRegistry(), autoApprove: true });
    hosts.push(h);
    await h.load([fx("hooks-drain")]);
    vi.spyOn(h, "enabledPlugins").mockResolvedValue(new Set(["hooks-drain"]));
    const a = h.hooks.run("tool.preExecute", toolPre({ hold: 1 }), signal());
    await vi.waitFor(() => expect(s.calls).toEqual(["policy:1"]));
    await h.reload("hooks-drain", { drainMs: 50 });
    expect(await a).toMatchObject({ allowed: false, cause: "hook_error" });
    expect(s.calls.filter((c) => c.startsWith("policy"))).toEqual(["policy:1"]);
    release();
  });
});
