import { PassThrough } from "node:stream";
import {
  ExtensionPointUnavailableError,
  type StaticExtensionManifest,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import type { LaneBackend } from "../../src/extensions/isolated/backend.js";
import type { ServingGroupKey } from "../../src/extensions/isolated/demand.js";
import { IsolatedExtensionQuota, IsolatedLanes } from "../../src/extensions/isolated/lanes.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import {
  loadStorageFirst,
  StorageReadiness,
} from "../../src/extensions/isolated/storage-readiness.js";

function fixture() {
  const lifetime = new AbortController();
  const reconcile = vi.fn();
  const recheck = vi.fn(async () => {
    await verify();
  });
  const gate: StorageReadiness = new StorageReadiness(lifetime.signal, {
    probe: recheck,
    reconcile,
  });
  const config = { value: {} };
  const lanes = { prewarm: vi.fn(async () => true), activate: vi.fn(), warmStatus: vi.fn(() => 1) };
  const check = vi.fn(async () => true);
  const probe = vi.fn(async (signal: AbortSignal) => {
    expect(gate.isProbe(signal)).toBe(true);
    expect(gate.isProbe(lifetime.signal)).toBe(false);
    expect(lanes.activate).toHaveBeenCalled();
  });
  gate.bind(probe, () => config.value);
  const verify = (): Promise<void> => gate.verify(lanes, check, 3000);
  return { gate, reconcile, recheck, config, lanes, check, probe, verify, lifetime };
}
describe("replica storage readiness", () => {
  it("stays ready after concurrent 503s and coalesces a burst into one probe", async () => {
    const f = fixture();
    await f.verify();
    await Promise.all(Array.from({ length: 12 }, async () => f.gate.transient()));
    expect(f.gate.ready()).toBe(true);
    await f.recheck.mock.results[0]?.value;
    expect(f.recheck).toHaveBeenCalledOnce();
    expect(f.probe).toHaveBeenCalledTimes(2);
    expect(f.gate.ready()).toBe(true);
    expect(f.reconcile).not.toHaveBeenCalled();
  });
  it("limits extra probes after a quick success and permits a later check", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      await f.verify();
      f.gate.transient();
      await f.recheck.mock.results[0]?.value;
      await vi.advanceTimersByTimeAsync(999);
      f.gate.transient();
      expect(f.recheck).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      f.gate.transient();
      await f.recheck.mock.results[1]?.value;
      expect(f.recheck).toHaveBeenCalledTimes(2);
      expect(f.gate.ready()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("cannot restore readiness from an in-flight probe after a confirmed denial", async () => {
    const f = fixture();
    await f.verify();
    f.gate.transient();
    f.gate.lost();
    expect(f.gate.ready()).toBe(false);
    await expect(f.recheck.mock.results[0]?.value).rejects.toThrow("gate_epoch_moved");
    expect(f.gate.ready()).toBe(false);
    expect(f.reconcile).toHaveBeenCalledOnce();
  });
  it.each([true, false])(
    "confirms a transient probe failure before fencing (confirmation succeeds %s)",
    async (recovers) => {
      const f = fixture();
      await f.verify();
      const failure = new ExtensionPointUnavailableError("storage.unavailable");
      f.probe.mockRejectedValueOnce(failure).mockImplementationOnce(async () => {
        expect(f.gate.ready()).toBe(true);
        expect(f.reconcile).not.toHaveBeenCalled();
        if (!recovers) throw failure;
      });
      f.gate.transient();
      const check = f.recheck.mock.results[0]?.value;
      if (recovers) await check;
      else await expect(check).rejects.toThrow("backend");
      expect(f.probe).toHaveBeenCalledTimes(3);
      expect(f.gate.ready()).toBe(recovers);
      expect(f.reconcile).toHaveBeenCalledTimes(recovers ? 0 : 1);
      await f.verify();
      expect(f.gate.ready()).toBe(true);
    },
  );
  it("immediately fences a confirmed 403 and hints only once while down", async () => {
    const f = fixture();
    await f.verify();
    f.gate.lost();
    expect(f.gate.ready()).toBe(false);
    f.gate.lost();
    expect(f.recheck).not.toHaveBeenCalled();
    expect(f.reconcile).toHaveBeenCalledOnce();
  });
  it("hints after a failed recheck settles and never starts a recovery loop", async () => {
    const f = fixture();
    await f.verify();
    f.probe.mockRejectedValue(new Error("offline"));
    f.gate.transient();
    await expect(f.recheck.mock.results[0]?.value).rejects.toThrow("backend");
    expect(f.gate.ready()).toBe(false);
    expect(f.reconcile).toHaveBeenCalledOnce();
    await expect(f.verify()).rejects.toThrow("backend");
    expect(f.reconcile).toHaveBeenCalledOnce();
  });
  it("requires a local deployment lane and a read before publication", async () => {
    const a = fixture(),
      b = fixture();
    await a.verify();
    expect(a.lanes.prewarm).toHaveBeenCalledWith(
      [{ mode: "deployment", orgId: undefined, count: 1 }],
      expect.any(AbortSignal),
      "cutover",
    );
    expect(a.probe).toHaveBeenCalledOnce();
    expect(a.check).toHaveBeenCalledTimes(2);
    expect(a.gate.ready()).toBe(true);
    expect(b.gate.ready()).toBe(false);
    expect(a.gate.isProbe(a.probe.mock.calls[0]?.[0])).toBe(false);
    a.lanes.warmStatus.mockReturnValue(0);
    expect(a.gate.ready()).toBe(false);
  });
  it("rejects stale probe completions, coalesces recovery and fences a changed config", async () => {
    const f = fixture();
    f.probe.mockImplementationOnce(async () => f.gate.lost());
    await expect(f.verify()).rejects.toThrow("gate_epoch_moved");
    expect(f.gate.ready()).toBe(false);
    await Promise.all([f.verify(), f.verify()]);
    expect(f.probe).toHaveBeenCalledTimes(2);
    expect(f.gate.ready()).toBe(true);
    f.config.value = {};
    expect(f.gate.ready()).toBe(false);
    await f.verify();
    f.lifetime.abort();
    expect(f.gate.ready()).toBe(false);
  });
  it("refuses warmup failure, grant loss and backend failure without reflecting vendor data", async () => {
    const f = fixture();
    f.lanes.prewarm.mockResolvedValueOnce(false);
    await expect(f.verify()).rejects.toThrow("capacity");
    expect(f.probe).not.toHaveBeenCalled();
    f.check.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(f.verify()).rejects.toThrow("grant_unverified");
    f.probe.mockRejectedValueOnce(new Error("SECRET-CANARY"));
    await expect(f.verify()).rejects.toThrow(/^Object storage readiness failed during backend$/);
    expect(f.gate.ready()).toBe(false);
  });
  it("identifies lane loss and configuration replacement separately", async () => {
    const f = fixture();
    f.lanes.warmStatus.mockReturnValueOnce(0);
    await expect(f.verify()).rejects.toThrow("warm_lanes");
    f.probe.mockImplementationOnce(async () => {
      f.config.value = {};
    });
    await expect(f.verify()).rejects.toThrow("config_identity");
  });
  it("aborts a stalled probe at the deadline", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.probe.mockImplementation(async () => new Promise(() => {}));
      const rejected = expect(f.verify()).rejects.toThrow("timeout");
      await vi.advanceTimersByTimeAsync(3001);
      await rejected;
      expect(f.probe.mock.calls[0]?.[0].aborted).toBe(true);
      expect(f.gate.ready()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("storage startup passes", () => {
  const store = { name: "store", blobStore: "pg" } as const;
  const consumer = { name: "consumer", blobStore: "pg" } as const;
  const archive = { name: "archive", blobStore: "object" } as const;
  it.each([true, false])(
    "probes before PG consumers and object archives (mixed %s)",
    async (mixed) => {
      const events: string[] = [];
      const inventory = mixed ? [consumer, archive, store] : [consumer, store];
      const loaded = new Set<string>();
      await loadStorageFirst(
        inventory,
        [store],
        async (pass) => {
          for (const item of pass)
            if (!loaded.has(item.name)) {
              events.push(item.name);
              loaded.add(item.name);
            }
        },
        () => events.push("ready"),
      );
      expect(events).toEqual([
        "store",
        "ready",
        "consumer",
        "ready",
        ...(mixed ? ["archive", "ready"] : []),
      ]);
    },
  );
  it("turns soft activation failure into a hard boundary before package sync", async () => {
    const load = vi.fn(async () => undefined);
    await expect(
      loadStorageFirst([consumer, store, archive], [store], load, () => {
        throw new Error("unavailable");
      }),
    ).rejects.toThrow("unavailable");
    expect(load).toHaveBeenCalledExactlyOnceWith([store]);
  });
});

function barrier() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, promise };
}

const cutoverStore: StaticExtensionManifest = {
  name: "cutover-store",
  version: "1.0.0",
  sdk: "1.0.0",
  provides: ["object-store@1"],
  requires: [],
  optional: [],
  permissions: {},
  config: { deployment: [] },
};

describe("required deployment storage cutover", () => {
  it.each(["denied", "drain", "capacity", "initializing", "ready"] as const)(
    "distinguishes the prewarm boundary: %s",
    async (scenario) => {
      const lifetime = new AbortController();
      const checking = barrier();
      const grant = barrier();
      const budget = barrier();
      const initializing = barrier();
      const initialized = barrier();
      const started: string[] = [];
      const closed: string[] = [];
      const cleanupFault = vi.fn();
      const backend: LaneBackend = {
        capacity: () => undefined,
        async start({ sandboxId }, { mode }) {
          started.push(mode);
          const input = new PassThrough();
          const output = new PassThrough();
          const stderr = new PassThrough();
          const exit = barrier();
          const peer = new IsolatedRpcPeer(input, output, {
            onClose: exit.open,
            handle: async (method) => {
              if (method !== "initialize") throw new Error("Unexpected storage fixture call");
              if (mode === "deployment") {
                initializing.open();
                await initialized.promise;
              }
              return { nonce: sandboxId, manifest: cutoverStore, callbacks: [] };
            },
          });
          return {
            input,
            output,
            stderr,
            exited: exit.promise,
            async close() {
              closed.push(mode);
              peer.close();
              stderr.end();
            },
          };
        },
      };
      const authorize = vi.fn(async (_group: ServingGroupKey) => {
        checking.open();
        await grant.promise;
        return scenario !== "denied";
      });
      const admits = vi.fn(() => {
        budget.open();
        return scenario !== "capacity";
      });
      const lanes = new IsolatedLanes({
        backend,
        staged: true,
        manifest: cutoverStore,
        entry: "index.js",
        revision: "cutover",
        session: "test",
        package: { root: "/unused", files: new Map() },
        socketDir: "/unused",
        credential: {
          login: "unused",
          url: "postgresql:///unused",
          database: "unused",
          schema: "unused",
          source: {
            current() {
              throw new Error("Unexpected storage database access");
            },
            recover: async () => undefined,
          },
        },
        databaseTimeouts: { statementMs: 60000, idleInTransactionMs: 30000 },
        rls: "enforce",
        signal: lifetime.signal,
        quota: new IsolatedExtensionQuota(),
        demand: { configuredFloor: () => 0, authorize, report() {}, forget() {} },
        nodeBudget: { admits, refresh: async () => {} },
        broker: async () => {
          throw new Error("Unexpected storage broker call");
        },
        cleanupFault,
      });
      const readiness = new StorageReadiness(lifetime.signal);
      const check = vi.fn(async (_signal: AbortSignal) => true);
      const activate = vi.spyOn(lanes, "activate");
      const prewarm = vi.spyOn(lanes, "prewarm");
      const probe = vi.fn(async () => {
        expect(activate).toHaveBeenCalledOnce();
      });
      readiness.bind(probe, () => cutoverStore);
      const target = [{ mode: "deployment", orgId: undefined, count: 1 }] as const;
      let result: Promise<unknown> | undefined;
      try {
        await lanes.register();
        result = readiness.verify(lanes, check, 3000).then(
          () => "ready",
          (error: unknown) => error,
        );
        const completion = result;
        async function reach(point: ReturnType<typeof barrier>) {
          await Promise.race([
            point.promise,
            completion.then(() => {
              throw new Error("Storage verification ended before the expected barrier");
            }),
          ]);
          expect(readiness.ready()).toBe(false);
          expect(lanes.warmStatus(target)).toBe(0);
          expect(activate).not.toHaveBeenCalled();
          expect(probe).not.toHaveBeenCalled();
        }
        await reach(checking);
        expect(check).toHaveBeenCalledOnce();
        expect(prewarm).toHaveBeenCalledWith(target, expect.any(AbortSignal), "cutover");
        expect(authorize).toHaveBeenCalledWith(
          expect.objectContaining({ mode: "deployment" }),
          true,
        );
        const group = authorize.mock.calls[0]?.[0];
        const verifier = check.mock.calls[0]?.[0];
        if (!group || !verifier) throw new Error("Missing warm seed");
        const seed = lanes.storageCutover(group, verifier);
        expect(seed?.current()).toBe(true);
        expect(lanes.storageCutover(group, new AbortController().signal)).toBeUndefined();
        expect(lanes.storageCutover({ ...group }, verifier)).toBeUndefined();
        expect(admits).not.toHaveBeenCalled();
        if (scenario === "drain") {
          await lanes.beginDrain(performance.now());
          // Drain must settle the waiter even while the warm grant is outstanding.
          await result;
        }
        grant.open();
        if (scenario === "capacity") {
          await reach(budget);
          expect(admits).toHaveReturnedWith(false);
          expect(started).toEqual(["registration"]);
          lifetime.abort();
        } else if (scenario === "initializing" || scenario === "ready") {
          await reach(initializing);
          expect(admits).toHaveReturnedWith(true);
          expect(started).toEqual(["registration", "deployment"]);
          if (scenario === "initializing") lifetime.abort();
          else initialized.open();
        }
        const outcome = await result;
        expect(seed?.current()).toBe(false);
        expect(lanes.storageCutover(group, verifier)).toBeUndefined();
        expect(authorize).toHaveBeenCalledOnce();
        await expect(authorize.mock.results[0]?.value).resolves.toBe(scenario !== "denied");
        expect(prewarm).toHaveBeenCalledOnce();
        if (scenario === "ready") {
          expect(outcome).toBe("ready");
          expect(check).toHaveBeenCalledTimes(2);
          expect(probe).toHaveBeenCalledOnce();
          expect(readiness.ready()).toBe(true);
        } else {
          // Only the two waiting controls are deliberately cancelled by the fixture.
          const cancelled = scenario === "capacity" || scenario === "initializing";
          expect(lifetime.signal.aborted).toBe(cancelled);
          const suffix = cancelled ? " (timeout or shutdown)" : "";
          expect(outcome).toBeInstanceOf(Error);
          expect(outcome).toMatchObject({
            message: `Object storage readiness failed during capacity or lane startup${suffix}`,
          });
          expect(check).toHaveBeenCalledOnce();
          expect(activate).not.toHaveBeenCalled();
          expect(probe).not.toHaveBeenCalled();
          expect(readiness.ready()).toBe(false);
          if (scenario === "denied") {
            // Even the exact group and owner do not qualify for ordinary or org warming.
            const excluded: ServingGroupKey[] = [];
            authorize.mockImplementation(async (actual) => {
              if (!lanes.storageCutover(actual, lifetime.signal)) excluded.push(actual);
              return false;
            });
            const org = [{ mode: "org", orgId: "other", count: 1 }] as const;
            expect(await lanes.prewarm(target, lifetime.signal, "prewarm")).toBe(false);
            expect(await lanes.prewarm(org, lifetime.signal, "cutover")).toBe(false);
            expect(excluded.map((g) => g.mode)).toEqual(["deployment", "org"]);
          }
          if (scenario === "drain" || scenario === "denied") {
            expect(admits).not.toHaveBeenCalled();
            expect(started).toEqual(["registration"]);
          }
        }
      } finally {
        lifetime.abort();
        grant.open();
        initialized.open();
        try {
          await result;
          await lanes.close();
        } finally {
          prewarm.mockRestore();
          activate.mockRestore();
        }
      }
      expect(closed).toEqual(started);
      expect(cleanupFault).not.toHaveBeenCalled();
    },
  );
});
