import { expect, it, vi } from "vitest";
import { z } from "zod";
import { ExtensionHost } from "../../src/extensions/host.js";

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

  // biome-ignore lint/complexity/useLiteralKeys: exercise the private guard before an install reload publishes.
  const result = await host["prepareReload"](plugin, replacement, true);

  expect(result.instance).toBe(candidate);
  expect(result.cutover).toBeUndefined();
  expect(retire).toHaveBeenCalledWith(previous);
  expect(warmTargets).not.toHaveBeenCalled();
  expect(checkOld).not.toHaveBeenCalled();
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
    Object.assign(previous, { revisionKey: "fixture" });
    Object.assign(previous.manifest, { permissions: { policyHooks: ["tool.preExecute"] } });
    Object.assign(host, {
      startupPending: pending,
      startupWarmMs: reason === "timeout" ? 0 : 120_000,
      log: { warn },
      laneDemand: store,
      grantEpoch: { ensureFresh: async () => 1 },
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
