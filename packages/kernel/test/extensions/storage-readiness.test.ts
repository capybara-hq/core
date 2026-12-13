import { describe, expect, it, vi } from "vitest";
import {
  loadStorageFirst,
  StorageReadiness,
} from "../../src/extensions/isolated/storage-readiness.js";

function fixture() {
  const lifetime = new AbortController();
  const gate = new StorageReadiness(lifetime.signal);
  const config = { value: {} };
  const lanes = { prewarm: vi.fn(async () => true), activate: vi.fn(), warmStatus: vi.fn(() => 1) };
  const check = vi.fn(async () => true);
  const probe = vi.fn(async (signal: AbortSignal) => {
    expect(gate.isProbe(signal)).toBe(true);
    expect(gate.isProbe(lifetime.signal)).toBe(false);
    expect(lanes.activate).toHaveBeenCalled();
  });
  gate.bind(probe, () => config.value);
  const verify = () => gate.verify(lanes, check, 3000);
  return { gate, config, lanes, check, probe, verify, lifetime };
}
describe("replica storage readiness", () => {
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
    await expect(f.verify()).rejects.toThrow("generation");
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
    await expect(f.verify()).rejects.toThrow("grant changed");
    f.probe.mockRejectedValueOnce(new Error("SECRET-CANARY"));
    await expect(f.verify()).rejects.toThrow(/^Object storage readiness failed during backend$/);
    expect(f.gate.ready()).toBe(false);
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
