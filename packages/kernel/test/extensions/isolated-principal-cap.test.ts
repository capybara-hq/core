import { describe, expect, it } from "vitest";
import { LOOP_WINDOW_MS, LoopSaturation } from "../../src/extensions/isolated/loop-saturation.js";
import {
  AdaptivePrincipalCap,
  CAP_FLOOR,
  RECENT_PRINCIPALS,
  RECENT_WINDOWS,
} from "../../src/extensions/isolated/principal-cap.js";

/** A cap on a manual clock and utilization, with a 60% target and a queued weight. */
function harness(queuedWeight?: () => number) {
  let now = 0;
  let utilization = 0;
  const saturation = new LoopSaturation({
    target: () => 0.6,
    now: () => now,
    utilization: () => utilization,
  });
  const cap = new AdaptivePrincipalCap(saturation, queuedWeight);
  return {
    cap,
    load: (value: number) => {
      utilization = value;
    },
    nextWindow: () => {
      now += LOOP_WINDOW_MS;
    },
  };
}

describe("saturation-adaptive principal cap", () => {
  it("leaves every principal at the base cap while the loop is below its target", () => {
    const { cap, load, nextWindow } = harness();
    load(0.5);
    nextWindow();
    expect(cap.limit("heavy", 8, 8, 9)).toBe(8);
    expect(cap.active).toBe(false);
  });

  it("lowers only the dominant principal's cap, window by window, down to the floor", () => {
    const { cap, load, nextWindow } = harness();
    load(0.9);
    const limits: number[] = [];
    for (let window = 0; window < 7; window++) {
      nextWindow();
      // The heavy principal holds 6 of the 8 reserved calls; a member holds 1.
      expect(cap.limit("member", 8, 1, 8)).toBe(8);
      limits.push(cap.limit("heavy", 8, 6, 8));
    }
    // 8 × 0.75^n rounded: 6, 4.5 → 5, 3.4 → 3, 2.5 → 3, then the factor's floor of 0.25 → 2.
    expect(limits).toEqual([6, 5, 3, 3, 2, 2, 2]);
    expect(Math.min(...limits)).toBe(CAP_FLOOR);
  });

  it("keeps a capped principal capped through the next window when its calls dip", () => {
    const { cap, load, nextWindow } = harness();
    load(0.9);
    nextWindow();
    cap.limit("member", 8, 1, 8);
    expect(cap.limit("heavy", 8, 6, 8)).toBe(6);
    // Windows close as admission runs (a lazy sample), one per call past a window's end.
    nextWindow();
    cap.limit("member", 8, 1, 8);
    expect(cap.limit("heavy", 8, 6, 8)).toBe(5);
    // Its calls fall under its lowered cap and below half of the reserved calls: still capped
    // in this window and the next, so the cap does not jump back to 8 and oscillate.
    expect(cap.limit("heavy", 8, 1, 4)).toBe(5);
    nextWindow();
    expect(cap.limit("heavy", 8, 1, 4)).toBe(3);
    // A full window later without dominance, it is an ordinary principal again.
    nextWindow();
    expect(cap.limit("heavy", 8, 1, 4)).toBe(8);
  });

  it("recovers in steps once utilization falls and stops when the loop cools", () => {
    const { cap, load, nextWindow } = harness();
    load(0.9);
    for (let window = 0; window < 3; window++) {
      nextWindow();
      cap.limit("member", 8, 1, 8);
      cap.limit("heavy", 8, 6, 8);
    }
    expect(cap.limit("heavy", 8, 6, 8)).toBe(3);
    // Between 60% of the target (0.36) and the target: +0.125 per window.
    load(0.5);
    nextWindow();
    cap.limit("member", 8, 1, 8);
    expect(cap.limit("heavy", 8, 6, 8)).toBe(4);
    nextWindow();
    cap.limit("member", 8, 1, 8);
    expect(cap.limit("heavy", 8, 6, 8)).toBe(5);
    // Below 60% of the target: control stops and the base cap returns at once.
    load(0.2);
    nextWindow();
    expect(cap.limit("heavy", 8, 6, 8)).toBe(8);
    expect(cap.active).toBe(false);
  });

  it("leaves a principal alone on the extension at the base cap while saturated", () => {
    const { cap, load, nextWindow } = harness();
    load(0.9);
    for (let window = 0; window < 3; window++) {
      nextWindow();
      // It holds every reserved call: there is no other principal here to protect.
      expect(cap.limit("solo", 8, 6, 6)).toBe(8);
    }
    // Once another principal uses the extension, the same principal is dominant.
    cap.limit("member", 8, 1, 7);
    expect(cap.limit("solo", 8, 6, 7)).toBeLessThan(8);
  });

  it("caps the heavy principal when a member used the extension in the previous window", () => {
    const { cap, load, nextWindow } = harness();
    load(0.9);
    nextWindow();
    // A short member call in this window; it has finished by the next one.
    cap.limit("member", 8, 1, 3);
    nextWindow();
    // The heavy principal holds every reserved call now, but a member used the extension in
    // the previous window: it is dominant.
    expect(cap.limit("heavy", 8, 6, 6)).toBeLessThan(8);
  });

  it("restores the full cap once no other principal used the extension for 2 s", () => {
    const { cap, load, nextWindow } = harness();
    load(0.9);
    nextWindow();
    cap.limit("member", 8, 1, 3);
    // The member's use counts for RECENT_WINDOWS windows, its own included; the debounce holds
    // the cap through one more.
    for (let window = 0; window < RECENT_WINDOWS; window++) {
      nextWindow();
      expect(cap.limit("heavy", 8, 6, 6)).toBeLessThan(8);
    }
    nextWindow();
    expect(cap.limit("heavy", 8, 6, 6)).toBe(8);
  });

  it("counts others as present once more principals use the extension than it remembers", () => {
    const { cap, load, nextWindow } = harness();
    load(0.9);
    nextWindow();
    for (let index = 0; index < RECENT_PRINCIPALS; index++) cap.limit(`member-${index}`, 8, 0, 6);
    // The heavy principal is not among the remembered ones; the set is full, so others count.
    expect(cap.limit("heavy", 8, 6, 6)).toBeLessThan(8);
  });

  it("does not count a principal with one call as dominant", () => {
    const { cap, load, nextWindow } = harness();
    load(0.9);
    nextWindow();
    expect(cap.limit("lone", 8, 1, 1)).toBe(8);
  });

  describe("queued weight (adaptiveCapQueuedWeightPercent, plan task 2.7b)", () => {
    /** Every (reserved, totalReserved, queued, totalQueued) with small counts, consistent. */
    const cases: [number, number, number, number][] = [];
    for (let reserved = 0; reserved <= 8; reserved++)
      for (let others = 0; others <= 8; others++)
        for (let queued = 0; queued <= 6; queued++)
          for (let otherQueued = 0; otherQueued <= 6; otherQueued += 3)
            cases.push([reserved, reserved + others, queued, queued + otherQueued]);

    /** The limits a cap returns for every case, over saturated windows. */
    const run = (cap: AdaptivePrincipalCap, nextWindow: () => void, withQueued: boolean) => {
      const out: number[] = [];
      for (const [reserved, totalReserved, queued, totalQueued] of cases) {
        nextWindow();
        cap.limit("member", 8, 1, totalReserved);
        out.push(
          withQueued
            ? cap.limit("heavy", 8, reserved, totalReserved, queued, totalQueued)
            : cap.limit("heavy", 8, reserved, totalReserved),
        );
      }
      return out;
    };

    it("at 0 behaves exactly as without it, whatever is queued", () => {
      const before = harness();
      before.load(0.9);
      const withoutQueued = run(before.cap, before.nextWindow, false);
      const zero = harness(() => 0);
      zero.load(0.9);
      expect(run(zero.cap, zero.nextWindow, true)).toEqual(withoutQueued);
      // and the default (no weight given) is 0
      const unset = harness();
      unset.load(0.9);
      expect(run(unset.cap, unset.nextWindow, true)).toEqual(withoutQueued);
      expect(cases.length).toBeGreaterThan(1_000);
    });

    it("at 100% judges dominance on reserved plus queued calls (demand)", () => {
      const reservedOnly = harness(() => 0);
      const demand = harness(() => 1);
      for (const h of [reservedOnly, demand]) {
        h.load(0.9);
        h.nextWindow();
        h.cap.limit("member", 8, 1, 8);
      }
      // The heavy principal holds 3 of 8 reserved calls but 10 of the 12 queued: under half by
      // reserved calls, dominant by demand (13 of 20).
      expect(reservedOnly.cap.limit("heavy", 8, 3, 8, 10, 12)).toBe(8);
      expect(demand.cap.limit("heavy", 8, 3, 8, 10, 12)).toBe(6);
      // A principal with a large reserved share but nothing queued while others queue a lot is
      // not dominant by demand: 4 of 8 reserved, 0 of 12 queued → 4 of 20.
      const other = harness(() => 1);
      other.load(0.9);
      other.nextWindow();
      other.cap.limit("member", 8, 1, 8);
      expect(other.cap.limit("heavy", 8, 4, 8, 0, 12)).toBe(8);
    });

    it("clamps a weight outside 0 to 1", () => {
      const over = harness(() => 7);
      const one = harness(() => 1);
      for (const h of [over, one]) h.load(0.9);
      expect(run(over.cap, over.nextWindow, true)).toEqual(run(one.cap, one.nextWindow, true));
    });
  });
});
