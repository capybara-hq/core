import { describe, expect, it } from "vitest";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import type { CallbackAdmission } from "../../src/extensions/isolated/callback-scheduler.js";
import { IsolatedExtensionQuota } from "../../src/extensions/isolated/lanes.js";
import { LOOP_WINDOW_MS, LoopSaturation } from "../../src/extensions/isolated/loop-saturation.js";
import { AdaptivePrincipalCap, CAP_FLOOR } from "../../src/extensions/isolated/principal-cap.js";
import { UnaryPacing } from "../../src/extensions/isolated/unary-pacing.js";

/** Pacing on a manual clock and utilization, behind an adaptive cap with a 40% target. */
function harness() {
  let now = 0;
  let utilization = 0;
  const saturation = new LoopSaturation({
    target: () => 0.4,
    now: () => now,
    utilization: () => utilization,
  });
  const cap = new AdaptivePrincipalCap(saturation);
  const pacing = new UnaryPacing(saturation, (principal) => cap.dominant(principal));
  return {
    cap,
    pacing,
    load: (value: number) => {
      utilization = value;
    },
    at: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/**
 * Over one window, starts `principal` whenever pacing allows, checking each millisecond, and
 * returns the number of starts. The cap's view (heavy holds 6 of 8 reserved) is renewed at
 * each start, as admission does.
 */
function fillWindow(h: ReturnType<typeof harness>, principal: string): number {
  let starts = 0;
  for (let ms = 0; ms < LOOP_WINDOW_MS; ms++) {
    h.cap.limit(principal, 8, 6, 8);
    if (h.pacing.eligibleAt(principal, h.at()) <= h.at()) {
      h.pacing.started(principal, h.at());
      starts++;
    }
    h.advance(1);
  }
  return starts;
}

describe("dominant unary pacing (#1519)", () => {
  it("never paces while the loop is below the adaptive cap's target", () => {
    const h = harness();
    h.load(0.2);
    expect(fillWindow(h, "heavy")).toBe(LOOP_WINDOW_MS);
    expect(h.pacing.nextDue(h.at())).toBe(Number.POSITIVE_INFINITY);
  });

  it("bounds the dominant principal's starts per window and leaves a member eligible at once", () => {
    const h = harness();
    h.load(0.9);
    // A saturated window of unpaced starts: 40 of them.
    for (let index = 0; index < 40; index++) h.pacing.started("heavy", h.at());
    h.advance(LOOP_WINDOW_MS);
    h.cap.limit("member", 8, 1, 8);
    expect(h.cap.limit("heavy", 8, 6, 8)).toBeLessThan(8);
    expect(h.cap.dominant("heavy")).toBe(true);
    const budget = h.pacing.budget("heavy");
    // The previous window's 40 starts plus 12.5%: smoothing at its rate, not shedding.
    expect(budget).toBe(45);
    // The first start of a dominant principal goes at once; the next waits one interval.
    h.pacing.started("heavy", h.at());
    const due = h.pacing.eligibleAt("heavy", h.at());
    expect(due).toBeCloseTo(h.at() + LOOP_WINDOW_MS / budget);
    expect(h.pacing.nextDue(h.at())).toBe(due);
    // A member is never paced, even right after the heavy principal's start.
    expect(h.pacing.eligibleAt("member", h.at())).toBe(h.at());
    h.advance(LOOP_WINDOW_MS - 1);
    // Starts spread evenly: at most the budget per window, however often the queue asks.
    const starts = fillWindow(h, "heavy");
    // Virtual time lets one late slot catch up at the window's edge: at most one over the budget.
    expect(starts).toBeLessThanOrEqual(h.pacing.budget("heavy") + 1);
    expect(starts).toBeGreaterThan(0);
  });

  it("keeps a floor so a dominant principal is paced, never stopped", () => {
    const h = harness();
    h.load(0.9);
    h.advance(LOOP_WINDOW_MS);
    h.cap.limit("member", 8, 1, 8);
    h.cap.limit("heavy", 8, 6, 8);
    expect(h.pacing.budget("heavy")).toBe(CAP_FLOOR);
    for (let window = 0; window < 4; window++) {
      expect(fillWindow(h, "heavy")).toBeGreaterThanOrEqual(CAP_FLOOR);
    }
  });

  it("keeps its budget when its starts fire late, so pacing never ratchets down (review H2)", () => {
    const h = harness();
    h.load(0.9);
    // A saturated window of 40 starts, then the principal becomes dominant.
    for (let index = 0; index < 40; index++) h.pacing.started("heavy", h.at());
    h.advance(LOOP_WINDOW_MS);
    h.cap.limit("member", 8, 1, 8);
    h.cap.limit("heavy", 8, 6, 8);
    const initial = h.pacing.budget("heavy");
    h.pacing.started("heavy", h.at());
    const budgets: number[] = [];
    let windowStart = h.at();
    // Demand persists: the queue asks at once, but every timer fires half an interval late.
    for (let step = 0; step < 50_000 && budgets.length < 10; step++) {
      // A member keeps using the extension, so the heavy principal stays dominant.
      h.cap.limit("member", 8, 1, 8);
      expect(h.cap.dominant("heavy") || step === 0).toBe(true);
      h.cap.limit("heavy", 8, 6, 8);
      const due = h.pacing.eligibleAt("heavy", h.at());
      const late = due + (0.5 * LOOP_WINDOW_MS) / h.pacing.budget("heavy");
      if (due > h.at()) h.advance(late - h.at());
      h.cap.limit("heavy", 8, 6, 8);
      if (h.pacing.eligibleAt("heavy", h.at()) <= h.at()) h.pacing.started("heavy", h.at());
      if (h.at() - windowStart >= LOOP_WINDOW_MS) {
        windowStart = h.at();
        budgets.push(h.pacing.budget("heavy"));
      }
    }
    expect(budgets).toHaveLength(10);
    expect(Math.min(...budgets)).toBeGreaterThanOrEqual(initial);
  });

  it("stops pacing once the principal is no longer dominant", () => {
    const h = harness();
    h.load(0.9);
    h.advance(LOOP_WINDOW_MS);
    h.cap.limit("member", 8, 1, 8);
    h.cap.limit("heavy", 8, 6, 8);
    h.pacing.started("heavy", h.at());
    expect(h.pacing.eligibleAt("heavy", h.at())).toBeGreaterThan(h.at());
    // The loop cools: the cap releases and pacing with it.
    h.load(0.1);
    h.advance(LOOP_WINDOW_MS);
    h.cap.limit("heavy", 8, 6, 8);
    expect(h.pacing.eligibleAt("heavy", h.at())).toBe(h.at());
    expect(h.pacing.nextDue(h.at())).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("isolated extension quota (#1519)", () => {
  function quota(overrides: Partial<typeof STANDARD_CAPACITY> = {}) {
    let now = 0;
    let utilization = 0;
    const timers: (() => void)[] = [];
    const shared = new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, ...overrides }), {
      now: () => now,
      utilization: () => utilization,
      setTimer: (run) => {
        timers.push(run);
        return run;
      },
      clearTimer: () => {},
    });
    return {
      shared,
      load: (value: number) => {
        utilization = value;
      },
      advance: (ms: number) => {
        now += ms;
      },
      at: () => now,
    };
  }

  const immediate = (admission: CallbackAdmission | Promise<CallbackAdmission>) => {
    if (admission instanceof Promise) throw new Error("Expected an immediate admission");
    return admission;
  };

  it("caps a principal's callbacks while controls and members keep their own room", () => {
    const { shared, load } = quota({ callbacksPerPrincipal: 2 });
    load(0.1);
    const end = new AbortController();
    // Two permits, then borrowing up to the extension's 32 minus the 2 kept for a newcomer.
    for (let index = 0; index < 30; index++)
      immediate(shared.servingCallback("org\u0000heavy", [end.signal]));
    expect(shared.callbackPermits("org\u0000heavy")).toBe(30);
    const waiting = shared.servingCallback("org\u0000heavy", [end.signal]);
    expect(waiting).toBeInstanceOf(Promise);
    void Promise.resolve(waiting).catch(() => {});
    expect(shared.waitingCallbacks).toBe(1);
    // A device control takes its reserved preflight, independent of the serving callbacks.
    const control = shared.admitDevicePreflight("device-provider.cancel", "cancel");
    control();
    expect(immediate(shared.servingCallback("org\u0000member")).waitedMs).toBe(0);
    end.abort();
    expect(shared.waitingCallbacks).toBe(0);
  });

  it("paces the dominant principal's unary starts and never a member's", () => {
    const { shared, load, advance, at } = quota();
    const heavy = { org: "org", principal: "account:heavy" };
    const member = { org: "org", principal: "account:member" };
    const reserve = (call: typeof heavy) =>
      shared.admission.reserve({
        ...call,
        conversation: undefined,
        work: "unary",
        policy: undefined,
      });
    for (let index = 0; index < 6; index++) reserve(heavy);
    reserve(member);
    load(0.9);
    advance(LOOP_WINDOW_MS);
    expect(shared.unaryLimit(member, 8)).toBe(8);
    expect(shared.unaryLimit(heavy, 8)).toBeLessThan(8);
    expect(shared.unaryPaced(heavy)).toBe(false);
    shared.unaryStarted(heavy);
    expect(shared.unaryPaced(heavy)).toBe(true);
    const due = shared.nextPacedStart(at());
    expect(due).toBeGreaterThan(at());
    expect(shared.unaryPaced(member)).toBe(false);
    advance(due - at());
    expect(shared.unaryPaced(heavy)).toBe(false);
  });
});
