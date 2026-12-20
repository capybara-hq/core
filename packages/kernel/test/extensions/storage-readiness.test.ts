import { ExtensionPointUnavailableError } from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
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
