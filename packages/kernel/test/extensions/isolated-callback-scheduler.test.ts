import { channel } from "node:diagnostics_channel";
import { describe, expect, it } from "vitest";
import {
  CALLBACK_MAX_WAIT_MS,
  CALLBACK_QUEUE_PER_PRINCIPAL,
  CALLBACK_WINDOW_MS,
  type CallbackAdmission,
  CallbackScheduler,
  fairShare,
} from "../../src/extensions/isolated/callback-scheduler.js";
import {
  callbackPressure,
  ISOLATED_PRESSURE_DIAGNOSTICS,
} from "../../src/extensions/isolated/diagnostics.js";

/** A scheduler on a manual clock, utilization and timer. */
function harness(hardLimit = 32, target = 0.6, principalLimit?: () => number) {
  let now = 0;
  let utilization = 0;
  let timer: (() => void) | undefined;
  const scheduler = new CallbackScheduler({
    hardLimit,
    ...(principalLimit && { principalLimit }),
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
    expect(() => scheduler.admit("c")).toThrow(
      expect.objectContaining({ code: "overloaded", source: "hard_limit" }),
    );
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
    await expect(expiring).rejects.toMatchObject({ code: "overloaded", source: "queue_timeout" });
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
    expect(() => scheduler.admit("heavy")).toThrow(
      expect.objectContaining({ code: "overloaded", source: "principal_queue" }),
    );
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

describe("per-principal callback permits (#1519)", () => {
  const H = 4;
  /** Below the rate trigger: the heavy principal holds all H permits (its calls on two lanes). */
  function saturatedPrincipal() {
    const h = harness(32, 0.6, () => H);
    h.load(0.1);
    const held = Array.from({ length: H }, () => immediate(h.scheduler.admit("org\u0000heavy")));
    expect(h.scheduler.controlled).toBe(false);
    return { ...h, held };
  }

  /** Settles once the promise does, recording only that it did. */
  function track<T>(pending: T | Promise<T>) {
    const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
    void Promise.resolve(pending).then(
      (value) => Object.assign(state, { settled: true, value }),
      (error) => Object.assign(state, { settled: true, error }),
    );
    return state;
  }

  it("holds the principal's next callback, admits a member at once and resumes one per release", async () => {
    const { scheduler, held } = saturatedPrincipal();
    const next = scheduler.admit("org\u0000heavy");
    const after = scheduler.admit("org\u0000heavy");
    expect(next).toBeInstanceOf(Promise);
    expect(after).toBeInstanceOf(Promise);
    const first = track(next);
    const second = track(after);
    // The extension still has room: a member with no permit in flight starts at once.
    const member = immediate(scheduler.admit("org\u0000member"));
    expect(member.waitedMs).toBe(0);
    await Promise.resolve();
    expect(first.settled).toBe(false);
    held[0]?.release();
    // Releasing twice frees one permit only.
    held[0]?.release();
    await Promise.resolve();
    expect(first.settled).toBe(true);
    expect(second.settled).toBe(false);
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(H);
    expect(scheduler.waiting).toBe(1);
    member.release();
    await Promise.resolve();
    // A member's release does not give the heavy principal a permit over its limit.
    expect(second.settled).toBe(false);
    held[1]?.release();
    await Promise.resolve();
    expect(second.settled).toBe(true);
    expect(scheduler.waiting).toBe(0);
  });

  it("unlinks an aborted wait so a later release resumes no one", async () => {
    const { scheduler, held } = saturatedPrincipal();
    const controller = new AbortController();
    const waiting = scheduler.admit("org\u0000heavy", [controller.signal]);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
    expect(scheduler.waiting).toBe(0);
    held[0]?.release();
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(H - 1);
    // The freed permit is the principal's again.
    expect(immediate(scheduler.admit("org\u0000heavy")).waitedMs).toBe(0);
  });

  it("refuses a wait at its deadline without taking a permit", async () => {
    const { scheduler, held, advance, fire } = saturatedPrincipal();
    const waiting = scheduler.admit("org\u0000heavy", [], 50);
    advance(50);
    fire();
    await expect(waiting).rejects.toMatchObject({ code: "overloaded", source: "queue_timeout" });
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(H);
    for (const admission of held) admission.release();
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(0);
  });

  it("frees every permit once on teardown, and a waiter on the lane's end signal leaves", async () => {
    const { scheduler, held } = saturatedPrincipal();
    const end = new AbortController();
    const request = new AbortController();
    const waiting = scheduler.admit("org\u0000heavy", [request.signal, end.signal]);
    // The lane ends: its waits are cancelled, and each held callback releases in its finally.
    end.abort();
    await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
    for (const admission of held) {
      admission.release();
      admission.release();
    }
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(0);
    expect(scheduler.waiting).toBe(0);
    // A new lane's callbacks get the full allowance back.
    for (let index = 0; index < H; index++) immediate(scheduler.admit("org\u0000heavy"));
    expect(scheduler.admit("org\u0000heavy")).toBeInstanceOf(Promise);
    // The extension's hard limit still refuses at once.
    const hard = harness(H + 1, 0.6, () => H);
    for (let index = 0; index < H; index++) immediate(hard.scheduler.admit("org\u0000heavy"));
    immediate(hard.scheduler.admit("org\u0000member"));
    expect(() => hard.scheduler.admit("org\u0000other")).toThrow(
      expect.objectContaining({ code: "overloaded", source: "hard_limit" }),
    );
  });

  it("keeps principals of different orgs apart and reads the limit at each admission", () => {
    let limit = 1;
    const { scheduler, load } = harness(32, 0.6, () => limit);
    load(0.1);
    immediate(scheduler.admit("a\u0000account:1"));
    immediate(scheduler.admit("b\u0000account:1"));
    expect(scheduler.admit("a\u0000account:1")).toBeInstanceOf(Promise);
    limit = 3;
    expect(immediate(scheduler.admit("b\u0000account:1")).waitedMs).toBe(0);
  });
});

it("reports bounded method classes even for untrusted callback names", () => {
  const events: unknown[] = [];
  const sink = (value: unknown) => events.push(value);
  const stream = channel(ISOLATED_PRESSURE_DIAGNOSTICS);
  stream.subscribe(sink);
  try {
    callbackPressure("fixture", "broker.net.read", "hard_limit");
    callbackPressure("fixture", "broker.net.fetch", "budget");
    callbackPressure("fixture", "untrusted.method", "in_flight");
  } finally {
    stream.unsubscribe(sink);
  }
  expect(events).toEqual([
    { plugin: "fixture", method: "net.read", source: "hard_limit" },
    { plugin: "fixture", method: "net.fetch", source: "budget" },
    { plugin: "fixture", method: "other", source: "in_flight" },
  ]);
});
