import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  DeploymentProfileLease,
  type ProfileStore,
} from "../../src/extensions/deployment-profile.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { InflightTracker } from "../../src/extensions/inflight.js";
import { markIsolatedPoint } from "../../src/extensions/isolated/cold-start.js";
import {
  LocalLaneDrain,
  SupersededBeforeAdmission,
} from "../../src/extensions/isolated/rpc-frame.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { HealthController } from "../../src/infra/health/health.controller.js";
import { GracefulShutdown } from "../../src/infra/lifecycle/graceful-shutdown.service.js";
import { KernelLifecycle } from "../../src/lifecycle/kernel-lifecycle.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { noRowsDb } from "../helpers/disabled-tools.js";

const plugin = "cutover-fixture";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(source: "config" | "install") {
  const manifest = {
    provides: [],
    name: plugin,
    config: { deployment: z.object({ endpoint: z.string() }) },
  };
  type Spec = NonNullable<Parameters<ExtensionHost["prepareReload"]>[1]>;
  const spec = {
    manifest,
    source,
    isolated: {},
    sha256: source === "install" ? "old-sha" : null,
    config: { endpoint: "original" },
  } as unknown as Spec;
  const instance = () => ({
    name: plugin,
    source,
    manifest,
    sha256: spec.sha256,
    isolated: true,
    signal: new AbortController().signal,
    config: spec.config,
    confirmedForCutover: () => true,
  });
  const previous = instance();
  let current: ReturnType<typeof instance> | undefined = previous;
  const warmTargets = vi.fn(() => [{ mode: "deployment", count: 1 }]);
  const checkOld = vi.fn(async () => true);
  const dispose = vi.fn(async () => {});
  const oldAuthority = new AbortController();
  const log = { info: vi.fn(), error: vi.fn() };
  const registry = {
    current: () => current,
    all: () => (current ? [current] : []),
    deactivate: vi.fn(() => {
      current = undefined;
    }),
  };
  const isolatedLanes = new WeakMap<object, unknown>([[previous, { warmTargets }]]);
  const rawConfigOf = vi.fn();
  const setup = vi.fn();
  const retire = vi.fn();
  const host = Object.create(ExtensionHost.prototype) as ExtensionHost;
  Object.assign(host, {
    registry,
    closed: false,
    lifecycle: Promise.resolve(),
    abort: new AbortController(),
    isolatedCutovers: new Map(),
    isolatedAuthority: new WeakMap([[previous, oldAuthority]]),
    isolatedLanes,
    isolatedWarmChecks: new WeakMap([[previous, checkOld]]),
    withdrawnCutovers: new Map(),
    specs: new Map([[plugin, spec]]),
    configValidity: new Map(),
    log,
    rawConfigOf,
    reportSecrets: vi.fn(),
    assertCurrentInstall: vi.fn(),
    assertDeclaredAdmitted: vi.fn(),
    drainMs: () => 0,
    reloadSetupTimeoutMs: () => 10_000,
    setup,
    retire,
    disposeQuietly: dispose,
  });
  return {
    host,
    spec,
    instance,
    previous,
    warmTargets,
    checkOld,
    oldAuthority,
    log,
    dispose,
    registry,
    rawConfigOf,
    setup,
    retire,
    isolatedLanes,
  };
}

it("reports superseded and cancelled configuration reloads as interrupted", async () => {
  const { host, instance, previous, log, dispose, registry, rawConfigOf, setup, isolatedLanes } =
    fixture("config");
  rawConfigOf
    .mockResolvedValueOnce({ endpoint: "first" })
    .mockResolvedValueOnce({ endpoint: "second" });
  const firstReady = gate();
  const secondReady = gate();
  const first = instance();
  const second = instance();
  for (const [candidate, ready] of [
    [first, firstReady],
    [second, secondReady],
  ] as const) {
    setup.mockResolvedValueOnce(candidate);
    isolatedLanes.set(candidate, {
      prewarm: (_targets: unknown, signal: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          signal.addEventListener("abort", () => resolve(false), { once: true });
          ready.resolve();
        }),
      revokeOrg: vi.fn(),
    });
  }

  const superseded = host.applyDeploymentConfig(plugin);
  await firstReady.promise;
  const cancelled = host.applyDeploymentConfig(plugin);
  await secondReady.promise;
  expect(registry.current()).toBe(previous);
  host.withdrawDisabledCutover(plugin);

  const outcomes = await Promise.all([superseded, cancelled]);
  expect(outcomes).toEqual(["reload_interrupted", "reload_interrupted"]);
  expect(log.error).not.toHaveBeenCalled();
  expect(log.info).toHaveBeenCalledTimes(2);
  expect(dispose).toHaveBeenCalledWith(first, 0);
  expect(dispose).toHaveBeenCalledWith(second, 0);
});

it("withdraws an installed revision as soon as its replacement SHA differs", async () => {
  const {
    host,
    spec,
    instance,
    previous,
    warmTargets,
    checkOld,
    oldAuthority,
    registry,
    setup,
    retire,
  } = fixture("install");
  const replacement = { ...spec, sha256: "new-sha" };
  const candidate = { ...instance(), sha256: replacement.sha256 };
  setup.mockImplementationOnce(async () => {
    expect(registry.current()).toBeUndefined();
    expect(oldAuthority.signal.aborted).toBe(true);
    return candidate;
  });

  const result = await host["prepareReload"](plugin, replacement, true);

  expect(result.instance).toBe(candidate);
  expect(result.cutover).toBeUndefined();
  expect(retire).toHaveBeenCalledWith(previous);
  expect(warmTargets).not.toHaveBeenCalled();
  expect(checkOld).not.toHaveBeenCalled();
});

it("skips startup launches when the post-commit epoch read fails despite a fresh cache", async () => {
  const { host, previous, isolatedLanes, checkOld } = fixture("install");
  const warn = vi.fn();
  const prewarm = vi.fn(async () => true);
  Object.assign(host, {
    startupPending: new Set([previous]),
    startupWarmMs: 5000,
    capacity: () => ({ servingLanes: 1 }),
    grantEpoch: { ensureFresh: async () => "1", refreshAfterCommit: async () => undefined },
    log: { warn },
    refreshDemandReplicaCount: async () => {},
    orgLabels: { label: () => "other" },
    laneDemand: { read: async () => [{ orgId: "a", demand: { unary: 1, stream: 0 } }] },
  });
  isolatedLanes.set(previous, {
    startupWarmTargets: () => [{ mode: "org", orgId: "a", count: 1 }],
    prewarm,
    warmStatus: () => 0,
  });
  await host.warmBeforeServing(new AbortController().signal);
  expect(checkOld).not.toHaveBeenCalled();
  expect(prewarm).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith(
    "Isolated startup prewarm degraded",
    expect.objectContaining({ reason: "read_failed", ready: 0 }),
  );
});

it.each(["timeout", "read_failed", "shortfall"])(
  "completes the startup gate with observable degraded counts on %s",
  async (reason) => {
    const { host, previous, isolatedLanes } = fixture("install");
    const warn = vi.fn();
    const sample = { mode: "org", orgId: "test", demand: { unary: 2, stream: 0 } };
    const pending = new Set([previous]);
    const started = gate();
    const store = {
      read: async () => {
        if (reason === "read_failed") throw new Error("advisory storage unavailable");
        return [sample];
      },
      policyOrgs: async () => ["test"],
    };
    Object.assign(previous, { revisionKey: "fixture", hooks: [{ mode: "policy" }] });
    Object.assign(previous.manifest, { permissions: { policyHooks: ["tool.preExecute"] } });
    Object.assign(host, {
      startupPending: pending,
      startupWarmMs: reason === "timeout" ? 100 : 120_000,
      log: { warn },
      effective: { get: async () => ({ ok: true }) },
      laneDemand: store,
      grantEpoch: { refreshAfterCommit: async () => "1" },
      capacity: () => ({ servingLanes: 2 }),
      refreshDemandReplicaCount: async () => {},
      orgLabels: { label: () => "other" },
    });
    isolatedLanes.set(previous, {
      startupWarmTargets: (samples: (typeof sample)[]) => samples.map((s) => ({ ...s, count: 1 })),
      warmStatus: () => 0,
      prewarm: async (_targets: unknown, signal: AbortSignal) => {
        started.resolve();
        if (reason === "timeout" && !signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        return false;
      },
    });
    const warming = host.warmBeforeServing(new AbortController().signal);
    await started.promise;
    await warming;
    expect(pending.size).toBe(0);
    expect(warn).toHaveBeenCalledWith(
      "Isolated startup prewarm degraded",
      expect.objectContaining({ reason, requested: 1, ready: 0, skipped: 0, groups: 1 }),
    );
  },
);

it.each(["lost", "starting", "timeout", "rejected", "sync", "tracked", "clean"])(
  "stops the replica and releases only a fully drained profile (%s)",
  async (mode) => {
    vi.useFakeTimers();
    try {
      const log = { warn: vi.fn(), error: vi.fn() };
      const shutdown = new GracefulShutdown(log as never);
      const release = vi.fn(async () => {});
      const renew = vi.fn(async () => {
        if (mode === "lost" || mode === "starting") throw new Error("lost");
      });
      const profile = new DeploymentProfileLease({
        acquire: async () => "1",
        renew,
        release,
      } as unknown as ProfileStore);
      await profile.start("not_configured");
      const stop = async () => {};
      const inflight = new InflightTracker(plugin);
      const host = {
        revokeIsolatedInvocations: vi.fn(),
        drainReplica: vi.fn(stop),
        close: vi.fn(() => {
          if (mode === "timeout") return gate().promise;
          if (mode === "rejected") return Promise.reject(new Error("close"));
          if (mode === "sync") throw new Error("close");
          return stop();
        }),
      };
      const http = { abortPluginRequests: vi.fn(), finishPluginDrain: vi.fn(), close: vi.fn(stop) };
      const worker = {
        stopSchedules: vi.fn(stop),
        drainRuns: stop,
        drainEvals: stop,
        closeMaintenance: stop,
      };
      const gateway = {
        unwatch: vi.fn(),
        unsubscribe: stop,
        stopDevices: stop,
        stopSupervisor: vi.fn(stop),
      };
      const lifecycle = Object.create(KernelLifecycle.prototype);
      const closeApp = vi.fn(() => lifecycle.stop());
      Object.assign(lifecycle, {
        log,
        shutdown,
        profile,
        host,
        httpApp: http,
        worker,
        gateway,
        closeApp,
        registry: { all: () => [{ inflight }] },
        presence: { stop },
        extensionLifecycle: { stop },
        revocations: { stop },
        titles: { stop },
        suggestions: { stop },
        usageReport: { stop },
        channelJobs: { close: stop },
        channelOutbound: { close: stop },
        replicaStatus: { removeAll: stop },
      });
      if (mode !== "starting") lifecycle.startupComplete = true;
      if (mode === "tracked") shutdown.trackInFlight(gate().promise);
      lifecycle.watchProfile();
      if (mode === "lost" || mode === "starting") {
        await expect(profile.renew()).rejects.toThrow("lost");
        expect(shutdown.signal.aborted).toBe(true);
        expect(inflight.signal.aborted).toBe(true);
        expect(host.revokeIsolatedInvocations).toHaveBeenCalledWith({});
        expect(host.drainReplica).toHaveBeenCalledWith(0);
      } else void lifecycle.stop();
      await vi.advanceTimersByTimeAsync(6000);
      await lifecycle.stop();
      expect(closeApp).toHaveBeenCalledTimes(mode === "lost" ? 1 : 0);
      expect(worker.stopSchedules).toHaveBeenCalledOnce();
      expect(gateway.stopSupervisor).toHaveBeenCalledOnce();
      expect(http.close).toHaveBeenCalledOnce();
      expect(host.close).toHaveBeenCalledOnce();
      expect(profile.signal.aborted).toBe(true);
      expect(release).toHaveBeenCalledTimes(mode === "clean" ? 1 : 0);
      const count = renew.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(renew).toHaveBeenCalledTimes(count);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("runs ordinary stop alongside leased requests and leaves two seconds for infra", async () => {
  vi.useFakeTimers();
  try {
    const log = { warn: vi.fn(), error: vi.fn() };
    const shutdown = new GracefulShutdown(log as never);
    const stop = vi.fn(async () => {});
    const blocked = () => new Promise<void>(() => {});
    const http = {
      finishPluginDrain: vi.fn(),
      abortPluginRequests: vi.fn(),
      close: vi.fn(blocked),
      closeAllConnections: vi.fn(),
    };
    const worker = {
      stopSchedules: stop,
      drainRuns: vi.fn((_ms: number) => blocked()),
      drainEvals: stop,
      closeMaintenance: stop,
    };
    const gateway = {
      unwatch: vi.fn(),
      unsubscribe: stop,
      stopDevices: stop,
      stopSupervisor: vi.fn(stop),
    };
    const leased = gate();
    const host = {
      drainReplica: () => leased.promise,
      close: vi.fn(blocked),
    };
    const lifecycle = Object.create(KernelLifecycle.prototype);
    Object.assign(lifecycle, {
      log,
      shutdown,
      host,
      httpApp: http,
      worker,
      gateway,
      listenStarted: true,
      presence: { stop },
      profile: { stop, signal: new AbortController().signal, drainStorage: async () => true },
      extensionLifecycle: { stop },
      revocations: { stop },
      titles: { stop },
      suggestions: { stop },
      usageReport: { stop },
      channelJobs: { close: stop },
      channelOutbound: { close: stop },
      replicaStatus: { removeAll: stop },
    });
    const done = vi.fn();
    void lifecycle.stop().then(done);
    await vi.advanceTimersByTimeAsync(1);
    expect(http.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10000);
    expect(http.closeAllConnections).toHaveBeenCalled();
    expect(worker.drainRuns).toHaveBeenCalledWith(expect.any(Number));
    expect(worker.drainRuns.mock.calls[0]?.[0]).toBeGreaterThan(0);
    expect(gateway.stopSupervisor).toHaveBeenCalled();
    expect(host.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(17998);
    leased.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledOnce();
    expect(shutdown.remainingMs()).toBe(2000);
  } finally {
    vi.useRealTimers();
  }
});

it("rejects pending readiness on either side of dependency checks with stop taking precedence", async () => {
  let pending = true;
  let stop = false;
  const check = vi.fn(async () => {
    pending = true;
    return { details: {} };
  });
  const controller = new HealthController(
    { check } as never,
    {} as never,
    {},
    { isShuttingDown: () => stop, isStartupPending: () => pending } as never,
    {} as never,
  );
  const reply = { code: vi.fn() };
  expect(await controller.readyz(reply as never)).toEqual({ ok: false });
  expect(check).not.toHaveBeenCalled();
  pending = false;
  expect(await controller.readyz(reply as never)).toEqual({ ok: false });
  expect(reply.code).toHaveBeenLastCalledWith(503);
  stop = true;
  expect(await controller.readyz(reply as never)).toEqual({ ok: false, stopping: true });
});

it("freezes cross-revision policy priority and pages past invalid config before allocation", async () => {
  const { host, previous, instance, isolatedLanes, checkOld } = fixture("install");
  const policy = {
    ...instance(),
    name: "z-policy",
    hooks: [{ mode: "policy" }],
    manifest: { permissions: { policyHooks: ["tool.preExecute"] } },
  };
  const list = [previous, policy];
  const seen: string[] = [];
  const warn = vi.fn();
  const discovery = gate();
  const entered = gate();
  const checks = new WeakMap<object, unknown>([
    [previous, checkOld],
    [policy, async () => true],
  ]);
  Object.assign(host, {
    registry: { current: (n: string) => list.find((x) => x.name === n) },
    isolatedWarmChecks: checks,
    startupPending: new Set(list),
    startupWarmMs: 5000,
    capacity: () => ({ servingLanes: 1 }),
    grantEpoch: { refreshAfterCommit: async () => "1" },
    log: { warn },
    refreshDemandReplicaCount: async () => {},
    orgLabels: { label: () => "other" },
    effective: { get: async (org: string) => ({ ok: org === "good" }) },
    laneDemand: {
      read: async (n: string) =>
        n === previous.name ? [{ orgId: "ordinary", demand: { unary: 1, stream: 0 } }] : [],
      policyOrgs: async (_n: string, limit: number, after?: string) => {
        entered.resolve();
        await discovery.promise;
        return after ? ["good"] : Array.from({ length: limit }, (_, i) => `bad${i}`);
      },
    },
  });
  for (const inst of list)
    isolatedLanes.set(inst, {
      startupWarmTargets: (rows: { orgId: string }[]) =>
        rows.map((row) => ({ ...row, mode: "org", count: 1 })),
      prewarm: async (rows: { orgId: string }[]) => {
        seen.push(...rows.map((r) => r.orgId));
        return true;
      },
      warmStatus: (rows: unknown[]) => rows.length,
    });
  const pass = host.warmBeforeServing(new AbortController().signal);
  await entered.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  discovery.resolve();
  await pass;
  expect(seen).toEqual(["good"]);
  expect(warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ plugin: previous.name, reason: "shortfall", ready: 0 }),
  );
});

it("recounts first-pass lanes at the shared gate and refuses late startup after shutdown", async () => {
  const { host, previous, isolatedLanes } = fixture("install");
  const warn = vi.fn();
  let ready = 1;
  const run = vi.fn();
  Object.assign(host, {
    startupPending: new Set([previous]),
    pendingWorkers: [run],
    startupWarmMs: 120000,
    capacity: () => ({ servingLanes: 1 }),
    grantEpoch: { refreshAfterCommit: async () => "1" },
    log: { warn },
    refreshDemandReplicaCount: async () => {},
    orgLabels: { label: () => "other" },
    laneDemand: { read: async () => [{ orgId: "a", demand: { unary: 1, stream: 0 } }] },
  });
  isolatedLanes.set(previous, {
    startupWarmTargets: () => [{ mode: "org", orgId: "a", count: 1 }],
    prewarm: async () => true,
    warmStatus: () => ready,
  });
  host.holdWorkers();
  const stop = new AbortController();
  await host.warmBeforeServing(stop.signal);
  ready = 0;
  await host.warmBeforeServing(stop.signal);
  host.openWorkers();
  expect(warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ reason: "shortfall", ready: 0, requested: 1 }),
  );
  expect(run).toHaveBeenCalledOnce();
  const late = fixture("install").host;
  Object.assign(late, { stopping: true, pendingWorkers: [run] });
  late.holdWorkers();
  late.openWorkers();
  expect(run).toHaveBeenCalledOnce();
});

it.each([
  { limit: 2, recent: false, expected: ["b1", "a1"] },
  { limit: 2, recent: true, expected: ["a1", "b1"] },
  { limit: 6, recent: true, expected: ["a1", "b1", "a2", "seed", "hot", "deployment"] },
])(
  "shares the first $limit slots by policy origin and revision, recent A = $recent",
  async ({ limit, recent, expected }) => {
    const { host, instance, isolatedLanes } = fixture("install");
    const list = ["a", "b", "c"].map((name) => ({
      ...instance(),
      name,
      hooks: name === "c" ? [] : [{ mode: "policy" }],
      manifest: { permissions: { policyHooks: name === "c" ? [] : ["tool.preExecute"] } },
    }));
    const seen: string[] = [];
    const row = (orgId: string | undefined, unary: number) => ({
      orgId,
      mode: orgId ? "org" : "deployment",
      demand: { unary, stream: 0 },
    });
    Object.assign(host, {
      registry: { current: (name: string) => list.find((x) => x.name === name) },
      isolatedWarmChecks: new WeakMap(list.map((p) => [p, async () => true])),
      startupPending: new Set(list),
      startupWarmMs: 5000,
      capacity: () => ({ servingLanes: limit }),
      grantEpoch: { refreshAfterCommit: async () => "1" },
      log: { warn: vi.fn() },
      refreshDemandReplicaCount: async () => {},
      orgLabels: { label: () => "other" },
      effective: { get: async () => ({ ok: true }) },
      laneDemand: {
        read: async (name: string) =>
          name === "a"
            ? [...(recent ? [row("a1", 8), row("a2", 7)] : []), row(undefined, 6)]
            : name === "b"
              ? [row("b1", 1)]
              : [row("hot", 100)],
        policyOrgs: async (name: string) => (name === "a" ? ["a1", "a2"] : ["b1", "seed"]),
      },
    });
    for (const inst of list)
      isolatedLanes.set(inst, {
        startupWarmTargets: (rows: unknown[]) => rows.map((r) => ({ ...(r as object), count: 1 })),
        prewarm: async (rows: { orgId?: string }[]) => {
          seen.push(...rows.map((r) => r.orgId ?? "deployment"));
          return true;
        },
        warmStatus: (rows: unknown[]) => rows.length,
      });
    await host.warmBeforeServing(new AbortController().signal);
    expect(seen).toEqual(expected);
  },
);

it.each(["published", "admitted", "cancelled", "disabled"] as const)(
  "selects the new tool once only before admission (%s)",
  async (mode) => {
    const source = {};
    const caller = new AbortController();
    const handler = vi.fn(async () => ({ content: [] }));
    const a = new InflightTracker(plugin),
      b = new InflightTracker(plugin);
    const spec = { name: "echo", description: "Echo the input.", inputSchema: { type: "object" } };
    const next = { plugin, spec, inflight: b, handler, isCurrent: () => true, generation: 2 };
    const old = {
      ...next,
      inflight: a,
      handler: vi.fn(async () => {
        throw new LocalLaneDrain();
      }),
    };
    let selected: typeof old | typeof next = old;
    const registry = new ToolRegistry(
      noRowsDb(),
      { tools: () => [selected] as never, enabledPlugins: async () => new Set([plugin]) },
      { list: () => [] },
      { list: () => [] },
      { get: async () => ({ ok: true, config: "new", source: "platform" }) },
      {
        offKeys: async () => new Set(mode === "disabled" ? ["plugin__cutover-fixture__echo"] : []),
      },
      { orgInputs: async () => new Map() },
    );
    const run = registry.handler({ kind: "plugin", plugin, name: "echo" });
    if (!run) throw new Error("Expected registered tool");
    a.installGate = {
      source,
      config: async () => {},
      wait: async () => {
        selected = next;
        if (mode === "cancelled") caller.abort();
        if (mode === "admitted") throw new LocalLaneDrain();
        throw new SupersededBeforeAdmission(source);
      },
      target: new WeakRef(b),
    };
    const result = run({}, { signal: caller.signal, orgId: "org", config: "old" } as never);
    if (mode === "published") {
      await result;
      expect(handler).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ config: "new", orgId: "org" }),
      );
    } else await expect(result).rejects.toMatchObject({ code: "draining" });
    expect(handler).toHaveBeenCalledTimes(mode === "published" ? 1 : 0);
    expect(old.handler).not.toHaveBeenCalled();
  },
);

it("publishes the registry before draining and resolves frozen routes and points on the successor", async () => {
  const registry = new ExtensionRegistry();
  const host = Object.create(ExtensionHost.prototype) as ExtensionHost;
  Object.assign(host, { registry });
  const old = new InflightTracker(plugin),
    next = new InflightTracker(plugin);
  const search = vi.fn(async () => "new");
  const stale = vi.fn(async () => "old");
  const instance = (inflight: InflightTracker, method: typeof search) => ({
    name: plugin,
    inflight,
    provided: new Map([["web-search@1", markIsolatedPoint({ search: method })]]),
  });
  const a = instance(old, stale),
    b = instance(next, search);
  registry.activate(a as never);
  const point = registry.list("web-search")[0]?.impl as { search(args: unknown): Promise<string> };
  const source = {},
    held = gate();
  old.installGate = {
    source,
    config: async (org) => ({ org, version: "new" }),
    wait: async () => {
      await held.promise;
      throw new SupersededBeforeAdmission(source);
    },
  };
  const route = host.routeTable().unavailable(plugin);
  const result = point.search({ orgId: "org", config: "old" });
  expect(stale).not.toHaveBeenCalled();
  let fenced = false;
  registry.onChange(() => {
    fenced = Object.is(registry.current(plugin), b) && old.installGate?.target?.deref() === next;
  });
  registry.activate(b as never, () => {
    expect(registry.current(plugin)).toBe(b);
    if (old.installGate) old.installGate.target = new WeakRef(next);
    held.resolve();
  });
  expect(fenced).toBe(true);
  expect(await route).toBe(false);
  expect(await result).toBe("new");
  expect(search).toHaveBeenCalledExactlyOnceWith({
    orgId: "org",
    config: { org: "org", version: "new" },
  });
  expect(stale).not.toHaveBeenCalled();
});

it.each(["readLocalCommands", "readLocalGoal"] as const)(
  "keeps %s evidence with the resolved revision through install cutover",
  async (method) => {
    const registry = new ExtensionRegistry();
    const old = new InflightTracker(plugin),
      next = new InflightTracker(plugin);
    const original = vi.fn(async () => "original");
    const successor = vi.fn(async () => "successor");
    const instance = (inflight: InflightTracker, read: typeof original) => ({
      name: plugin,
      inflight,
      provided: new Map([["conversation-target@1", markIsolatedPoint({ [method]: read })]]),
    });
    registry.activate(instance(old, original) as never);
    const point = registry.list("conversation-target")[0]?.impl as Record<
      typeof method,
      (args: unknown) => Promise<string>
    >;
    const args = { orgId: "org", config: "old", observation: { evidence: "private" } };
    const source = {},
      held = gate();
    const config = vi.fn(async () => "new");
    old.installGate = {
      source,
      config,
      wait: async () => {
        await held.promise;
        throw new SupersededBeforeAdmission(source);
      },
    };
    const result = point[method](args);
    expect(original).not.toHaveBeenCalled();
    registry.activate(instance(next, successor) as never, () => {
      if (old.installGate) old.installGate.target = new WeakRef(next);
      held.resolve();
    });
    await expect(result).rejects.toBeInstanceOf(SupersededBeforeAdmission);
    await expect(point[method](args)).rejects.toBeInstanceOf(LocalLaneDrain);
    expect(original).not.toHaveBeenCalled();
    expect(successor).not.toHaveBeenCalled();
    expect(config).not.toHaveBeenCalled();
  },
);

it.each(["rollback", "cancelled"])(
  "resumes a frozen local read only on live rollback (%s)",
  async (mode) => {
    const registry = new ExtensionRegistry();
    const inflight = new InflightTracker(plugin);
    const readLocalGoal = vi.fn(async (_args: unknown) => "original");
    const impl = markIsolatedPoint({ readLocalGoal });
    registry.activate({
      name: plugin,
      inflight,
      provided: new Map([["conversation-target@1", impl]]),
    } as never);
    const point = registry.list("conversation-target")[0]?.impl as typeof impl;
    const held = gate();
    const wait = vi.fn(() => held.promise);
    inflight.installGate = { source: {}, config: async () => {}, wait };
    const caller = new AbortController();
    const args = { signal: caller.signal, observation: { evidence: "private" } };
    const result = point.readLocalGoal(args);
    expect(wait).toHaveBeenCalledExactlyOnceWith(caller.signal);
    expect(readLocalGoal).not.toHaveBeenCalled();
    if (mode === "cancelled") caller.abort();
    held.resolve();
    if (mode === "cancelled") {
      await expect(result).rejects.toBe(caller.signal.reason);
      expect(readLocalGoal).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toBe("original");
      expect(readLocalGoal).toHaveBeenCalledExactlyOnceWith(args);
    }
  },
);

function unloadedWithPublicFile() {
  const { host, registry, spec, rawConfigOf } = fixture("config");
  registry.deactivate();
  const value = { endpoint: "file-canary" };
  rawConfigOf.mockResolvedValue(value);
  Object.assign(host, {
    config: {
      extensionFiles: [`${plugin}.endpoint`],
      get: () => ({ extensionConfig: { [plugin]: value } }),
    },
    declaredInfo: new Map([[plugin, spec]]),
    declaredDisplayNames: new Map(),
  });
  return { host, rawConfigOf };
}

it("reports invalid file input before the first activation attempt", () => {
  const { host } = unloadedWithPublicFile();
  expect(host.declaredPlugins()).toMatchObject([{ name: plugin, configValid: false }]);
});

it("keeps an unloaded plugin invalid on reapply with a public file field", async () => {
  const { host, rawConfigOf } = unloadedWithPublicFile();
  await expect(host.applyDeploymentConfig(plugin)).resolves.toBe("not_loaded");
  expect(host.declaredPlugins()).toMatchObject([{ name: plugin, configValid: false }]);
  expect(rawConfigOf).not.toHaveBeenCalled();
});

it.each([null, "a".repeat(64)])(
  "refuses an unkeyed host archive before activation and reload (package digest %s)",
  async (sha256) => {
    const { host, rawConfigOf } = fixture("config");
    const manifest = {
      name: plugin,
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: [],
      requires: [],
      optional: [],
      config: { deployment: [] },
      permissions: { deviceAccess: { services: ["echo"], hostServices: ["echo"] } },
    };
    const isolated = {
      root: "/fixture",
      section: { manifest, entry: "./index.mjs" },
      grant: { deviceFullAccess: true },
    };
    Object.assign(host, {
      writeStatus: vi.fn(),
      logFailure: vi.fn(),
      reportAdmissionRefusal: vi.fn(),
      pendingActivations: new Map(),
    });
    rawConfigOf.mockRejectedValue(new Error("Admission must precede config reads"));
    const spec = { manifest, isolated, source: "config" as const, sha256 };
    // Simulate a forged declaration flag even if the harness has already stripped it.
    await expect(host["isolatedGrantFor"](spec)).rejects.toThrow(/requires a revision sha512/);
    await expect(
      host["activate"]({ ...spec, decision: { action: "load" }, fatal: true } as never),
    ).rejects.toThrow(/requires a revision sha512/);
    expect(rawConfigOf).not.toHaveBeenCalled();
  },
);

function localTarget(isolated: boolean) {
  const registry = new ExtensionRegistry();
  const target = { readLocalGoal: vi.fn(async () => "goal") };
  const raw = isolated ? markIsolatedPoint(target) : target;
  const cap = "conversation-target@1";
  const name = "local-agents";
  const controller = new AbortController();
  const owner = {
    name,
    isolated,
    disposed: false,
    signal: controller.signal,
    inflight: new InflightTracker(name),
    provided: new Map([[cap, raw]]),
  };
  registry.activate(owner as never);
  const list = () => {
    const entry = registry.list("conversation-target").find((point) => point.plugin === name);
    if (!entry) throw new Error("missing local target");
    return entry;
  };
  return { registry, owner, controller, list, cap, raw };
}

it.each([false, true])("binds only the original local read entry (isolated=%s)", (isolated) => {
  const { registry, owner, list, raw, cap } = localTarget(isolated);
  const entry = list();
  expect(entry.impl === raw).toBe(!isolated);
  expect(registry.servingLocalReadInstance(entry)).toBe(owner);
  expect(registry.servingLocalReadInstance({ ...entry })).toBeUndefined();
  expect(Reflect.set(entry, "impl", {})).toBe(false);
  expect(Reflect.set(entry, "plugin", plugin)).toBe(false);
  registry.activate({ ...owner, name: plugin } as never);
  const other = registry.list("conversation-target").find((point) => point.plugin === plugin);
  if (!other) throw new Error("missing other target");
  expect(registry.servingLocalReadInstance(other)).toBeUndefined();
  registry.registrationsChanged(plugin);
  registry.deactivate(plugin);
  registry.registrationsChanged(owner.name);
  expect(registry.servingLocalReadInstance(entry)).toBe(owner);

  owner.provided.set(cap, { ...raw });
  expect(registry.servingLocalReadInstance(entry)).toBeUndefined();
  owner.provided.set(cap, raw);
  expect(registry.servingLocalReadInstance(entry)).toBeUndefined();
  const restored = list();
  owner.provided.delete(cap);
  registry.registrationsChanged(owner.name);
  owner.provided.set(cap, raw);
  expect(registry.servingLocalReadInstance(restored)).toBeUndefined();
  const fresh = list();
  expect(registry.servingLocalReadInstance(fresh)).toBe(owner);
  registry.deactivate(owner.name);
  registry.activate(owner as never);
  expect(registry.servingLocalReadInstance(fresh)).toBeUndefined();
  const current = list();
  registry.activate(owner as never, () => {
    expect(registry.servingLocalReadInstance(current)).toBeUndefined();
  });
});

it.each([false, true])("requires a matching local read realm (isolated=%s)", (isolated) => {
  const { registry, owner, list } = localTarget(isolated);
  owner.isolated = !isolated;
  expect(registry.servingLocalReadInstance(list())).toBeUndefined();
});

it("rejects aborted, disposed or withdrawn local read registrations", () => {
  const { registry, owner, controller, list, cap } = localTarget(false);
  const entry = list();
  owner.disposed = true;
  expect(registry.servingLocalReadInstance(entry)).toBeUndefined();
  owner.disposed = false;
  owner.inflight.withdraw([`provides:${cap}`]);
  expect(registry.servingLocalReadInstance(list())).toBeUndefined();
  owner.inflight = new InflightTracker(owner.name);
  controller.abort();
  expect(registry.servingLocalReadInstance(list())).toBeUndefined();
});

it("does not reuse an isolated local read wrapper across publications of the same point", async () => {
  const { registry, owner, list, raw } = localTarget(true);
  const held = gate();
  owner.inflight.installGate = { source: {}, config: async () => {}, wait: () => held.promise };
  const stale = list();
  const pending = (stale.impl as typeof raw).readLocalGoal();
  registry.activate(owner as never);
  held.resolve();
  await expect(pending).rejects.toBeInstanceOf(LocalLaneDrain);
  expect(raw.readLocalGoal).not.toHaveBeenCalled();
  const next = { ...owner, inflight: new InflightTracker(owner.name) };
  registry.activate(next as never);
  const entry = list();
  expect(registry.servingLocalReadInstance(entry)).toBe(next);
  await expect((entry.impl as typeof raw).readLocalGoal()).resolves.toBe("goal");
});
