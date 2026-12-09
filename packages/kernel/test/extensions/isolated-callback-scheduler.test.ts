import { describe, expect, it } from "vitest";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import {
  CALLBACK_MAX_WAIT_MS,
  CALLBACK_QUEUE_PER_PRINCIPAL,
  CALLBACK_WINDOW_MS,
  type CallbackAdmission,
  CallbackScheduler,
  fairShare,
} from "../../src/extensions/isolated/callback-scheduler.js";
import {
  IsolatedExtensionQuota,
  IsolatedRejection,
  preflightHeadroom,
} from "../../src/extensions/isolated/lanes.js";

/** A scheduler on a manual clock, utilization and timer. */
function harness(hardLimit = 32, target = 0.6) {
  let now = 0;
  let utilization = 0;
  let timer: (() => void) | undefined;
  const scheduler = new CallbackScheduler({
    hardLimit,
    target: () => target,
    now: () => now,
    utilization: () => utilization,
    setTimer: (run) => {
      timer = run;
      return run;
    },
    clearTimer: () => {
      timer = undefined;
    },
  });
  return {
    scheduler,
    load: (value: number) => {
      utilization = value;
    },
    /** Moves to the next window and fires the queue timer if one is armed. */
    nextWindow: () => {
      now += CALLBACK_WINDOW_MS;
      const run = timer;
      timer = undefined;
      run?.();
    },
    advance: (ms: number) => {
      now += ms;
    },
    fire: () => {
      const run = timer;
      timer = undefined;
      run?.();
    },
    armed: () => timer !== undefined,
  };
}

const immediate = (admission: CallbackAdmission | Promise<CallbackAdmission>) => {
  if (admission instanceof Promise) throw new Error("Expected an immediate admission");
  return admission;
};

/** Dispatches and releases `count` callbacks of `principal` at once. */
function burst(scheduler: CallbackScheduler, principal: string, count: number) {
  for (let index = 0; index < count; index++) immediate(scheduler.admit(principal)).release();
}

describe("brokered callback scheduler", () => {
  it("dispatches at once below the utilization target and keeps the hard limit", () => {
    const { scheduler, load, nextWindow } = harness(2);
    load(0.3);
    const first = immediate(scheduler.admit("a"));
    immediate(scheduler.admit("b"));
    expect(() => scheduler.admit("c")).toThrow(expect.objectContaining({ code: "overloaded" }));
    first.release();
    first.release();
    expect(immediate(scheduler.admit("c")).waitedMs).toBe(0);
    nextWindow();
    expect(scheduler.controlled).toBe(false);
  });

  it("lets a light principal through at once while a saturating one waits its turn", async () => {
    const { scheduler, load, nextWindow } = harness();
    load(0.9);
    burst(scheduler, "heavy", 20);
    nextWindow();
    // The window closed above the target (checked at the next arrival): 80% of the 20
    // dispatched, all of it heavy's share.
    burst(scheduler, "heavy", 16);
    expect(scheduler.controlled).toBe(true);
    const waiting = scheduler.admit("heavy");
    expect(waiting).toBeInstanceOf(Promise);
    expect(scheduler.waiting).toBe(1);
    // A member asks far less than the fair share: it uses the window's headroom at once.
    expect(immediate(scheduler.admit("member")).waitedMs).toBe(0);
    nextWindow();
    const admitted = await waiting;
    expect(admitted.waitedMs).toBe(CALLBACK_WINDOW_MS);
    admitted.release();
    expect(scheduler.waiting).toBe(0);
  });

  it("drains waiting principals round robin", async () => {
    const { scheduler, load, nextWindow } = harness();
    load(0.9);
    burst(scheduler, "a", 4);
    burst(scheduler, "b", 4);
    // Next window: rate 6 (80% of 8), a fair share of 3 each. Both use it up, then queue.
    nextWindow();
    burst(scheduler, "a", 3);
    burst(scheduler, "b", 3);
    const order: string[] = [];
    for (const principal of ["a", "a", "a", "b", "b"]) {
      const pending = scheduler.admit(principal);
      expect(pending).toBeInstanceOf(Promise);
      void Promise.resolve(pending).then((admission) => {
        order.push(principal);
        admission.release();
      });
    }
    // Still saturated: rate 4 (80% of 6), share 2, taken in turn from each queue.
    nextWindow();
    await Promise.resolve();
    expect(order).toEqual(["a", "b", "a", "b"]);
    nextWindow();
    await Promise.resolve();
    expect(order.slice(4)).toEqual(["a"]);
  });

  it("lowers the rate while the loop stays saturated and stops controlling once it cools", async () => {
    const { scheduler, load, nextWindow } = harness();
    load(0.9);
    burst(scheduler, "heavy", 100);
    nextWindow();
    burst(scheduler, "heavy", 80);
    const waiting = scheduler.admit("heavy");
    expect(waiting).toBeInstanceOf(Promise);
    nextWindow();
    (await waiting).release();
    // Still saturated: the next window admits only 80% of 80.
    burst(scheduler, "heavy", 63);
    expect(scheduler.admit("heavy")).toBeInstanceOf(Promise);
    // Utilization falls under 60% of the target: control stops and the queue drains.
    load(0.2);
    nextWindow();
    expect(scheduler.controlled).toBe(false);
    expect(scheduler.waiting).toBe(0);
  });

  it("never holds back a principal within its share and keeps half the starting rate", async () => {
    const { scheduler, load, nextWindow } = harness();
    // Utilization stays above the target whatever the callbacks do (other work on the loop).
    load(0.9);
    burst(scheduler, "heavy", 100);
    let admitted = 100;
    for (let window = 0; window < 8; window++) {
      nextWindow();
      admitted = 0;
      for (;;) {
        const next = scheduler.admit("heavy");
        if (next instanceof Promise) {
          void next.then((admission) => admission.release());
          break;
        }
        next.release();
        admitted++;
      }
      // The heavy principal has used up the window, yet members still go through at once.
      for (const member of ["m1", "m2", "m3"]) {
        for (let index = 0; index < 5; index++) {
          const admission = immediate(scheduler.admit(member));
          expect(admission.waitedMs).toBe(0);
          admission.release();
        }
      }
      // Its waiting callback goes first in the next window.
      nextWindow();
    }
    // AIMD stopped at half of the 100 per window control started from.
    expect(admitted).toBeGreaterThanOrEqual(49);
  });

  it("refuses a callback past its deadline and drops a cancelled one", async () => {
    const { scheduler, load, nextWindow, advance, fire } = harness();
    load(0.9);
    burst(scheduler, "heavy", 10);
    nextWindow();
    burst(scheduler, "heavy", 8);
    const expiring = scheduler.admit("heavy", [], 100);
    const controller = new AbortController();
    const cancelled = scheduler.admit("heavy", [undefined, controller.signal]);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "cancelled" });
    expect(scheduler.waiting).toBe(1);
    advance(50);
    fire();
    await expect(expiring).rejects.toMatchObject({ code: "overloaded" });
    expect(scheduler.waiting).toBe(0);
    expect(() => scheduler.admit("heavy", [controller.signal])).toThrow(
      expect.objectContaining({ code: "cancelled" }),
    );
  });

  it("bounds the wait and the queue of one principal", async () => {
    const { scheduler, load, nextWindow, advance, fire } = harness();
    load(0.9);
    burst(scheduler, "heavy", 10);
    nextWindow();
    burst(scheduler, "heavy", 8);
    const queued = Array.from({ length: CALLBACK_QUEUE_PER_PRINCIPAL }, () =>
      scheduler.admit("heavy"),
    );
    for (const pending of queued) void Promise.resolve(pending).catch(() => {});
    expect(() => scheduler.admit("heavy")).toThrow(expect.objectContaining({ code: "overloaded" }));
    // Still saturated, so each window admits a few; the rest give up at the maximum wait.
    advance(CALLBACK_MAX_WAIT_MS);
    fire();
    const settled = await Promise.allSettled(queued);
    expect(settled.some((result) => result.status === "rejected")).toBe(true);
    expect(scheduler.waiting).toBe(0);
  });

  it("splits a rate max-min between principals", () => {
    expect(fairShare(new Map([["heavy", 90]]), 60)).toBe(60);
    expect(
      fairShare(
        new Map([
          ["heavy", 90],
          ["a", 5],
          ["b", 5],
        ]),
        60,
      ),
    ).toBe(50);
    expect(fairShare(new Map([["a", 5]]), 60)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("preflight headroom per principal", () => {
  const quota = (preflightsPerOrg: number) =>
    new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, preflightsPerOrg }));

  it("keeps a quarter of an org's preflights free of any one principal", () => {
    expect(preflightHeadroom(8)).toBe(2);
    expect(preflightHeadroom(1)).toBe(1);
    const limits = quota(8);
    const held = Array.from({ length: 6 }, () =>
      limits.admitPreflight("org", "api", false, "account:heavy"),
    );
    let refusal: unknown;
    try {
      limits.admitPreflight("org", "api", false, "account:heavy");
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(IsolatedRejection);
    expect(refusal).toMatchObject({ reason: "preflight_limit", limit: "principal" });
    // Another principal still finds a slot, and once all eight are held the org is full.
    const member = limits.admitPreflight("org", "api", false, "account:member");
    limits.admitPreflight("org", "api", false, "account:other");
    expect(() => limits.admitPreflight("org", "api", false, "account:third")).toThrow(
      expect.objectContaining({ reason: "preflight_limit", limit: "org" }),
    );
    // A release counts once for the org and once for the principal.
    member();
    member();
    held[0]?.();
    expect(() => limits.admitPreflight("org", "api", false, "account:heavy")).not.toThrow();
    // Another org has its own slots.
    expect(() => limits.admitPreflight("other-org", "api", false, "account:heavy")).not.toThrow();
  });

  it("follows the hot limit and leaves setup checks and unattributed calls alone", () => {
    let preflightsPerOrg = 4;
    const limits = new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, preflightsPerOrg }));
    for (let index = 0; index < 3; index++) limits.admitPreflight("org", "api", false, "service");
    expect(() => limits.admitPreflight("org", "api", false, "service")).toThrow(
      expect.objectContaining({ limit: "principal" }),
    );
    preflightsPerOrg = 16;
    // 16 - 4 = 12 for one principal now.
    for (let index = 0; index < 9; index++) limits.admitPreflight("org", "api", false, "service");
    expect(() => limits.admitPreflight("org", "api", false, "service")).toThrow(
      expect.objectContaining({ limit: "principal" }),
    );
    // Without a principal the old per-org limit alone applies.
    for (let index = 0; index < 4; index++) limits.admitPreflight("org", "api");
    expect(() => limits.admitPreflight("org", "api")).toThrow(
      expect.objectContaining({ limit: "org" }),
    );
    expect(() => limits.admitPreflight(undefined, undefined, true)).not.toThrow();
  });
});
