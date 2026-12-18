import { describe, expect, it } from "vitest";
import { openPathBenches } from "../../src/extensions/isolated/path-bench.js";

// #1519 hardware-derived expectations: every `path` benchmark runs its component's real kernel
// code alone, with its I/O answered in process, and returns a time per sample.

describe("isolation path benchmarks", () => {
  it("runs every component and times each sample", async () => {
    const benches = await openPathBenches();
    try {
      for (const [component, bench] of Object.entries(benches)) {
        for (let index = 0; index < 6; index++) {
          const ms = await bench.sample(index);
          expect(Number.isFinite(ms), component).toBe(true);
          expect(ms, component).toBeGreaterThanOrEqual(0);
        }
      }
    } finally {
      for (const bench of Object.values(benches)) await bench.close();
    }
    expect(Object.keys(benches).sort()).toEqual([
      "admission",
      "config-fingerprint",
      "grant-check",
      "kv-handler",
      "multiplexer-borrow",
      "net-handler",
      "preflight",
      "supervisor-lane-start",
    ]);
  });
});
