import { describe, expect, it } from "vitest";
import { LOOP_WINDOW_MS, LoopSaturation } from "../../src/extensions/isolated/loop-saturation.js";
import {
  AdaptivePrincipalCap,
  CAP_FLOOR,
  RECENT_PRINCIPALS,
} from "../../src/extensions/isolated/principal-cap.js";

/** A cap on a manual clock and utilization, with a 60% target. */
function harness() {
  let now = 0;
  let utilization = 0;
  const saturation = new LoopSaturation({
    target: () => 0.6,
    now: () => now,
    utilization: () => utilization,
  });
  const cap = new AdaptivePrincipalCap(saturation);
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

  it("restores the full cap after two windows in which no other principal used the extension", () => {
    const { cap, load, nextWindow } = harness();
    load(0.9);
    nextWindow();
    cap.limit("member", 8, 1, 3);
    nextWindow();
    expect(cap.limit("heavy", 8, 6, 6)).toBeLessThan(8);
    // No other principal in this window or the one before it: no new dominance, but the
    // debounce still holds the cap through this window.
    nextWindow();
    expect(cap.limit("heavy", 8, 6, 6)).toBeLessThan(8);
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
});
