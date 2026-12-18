import { channel } from "node:diagnostics_channel";
import { describe, expect, it } from "vitest";
import {
  CALLBACK_MAX_WAIT_MS,
  CALLBACK_MIN_RATE,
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

  it("never holds members' sequential callbacks when few callbacks run (#1519, load2 steady-a)", () => {
    const { scheduler, load, nextWindow } = harness();
    // No heavy principal: two members each make a call of 5 sequential callbacks per window.
    const call = (member: string) => {
      for (let step = 0; step < 5; step++) {
        const admission = immediate(scheduler.admit(`org\u0000${member}`));
        expect(admission.waitedMs).toBe(0);
        admission.release();
      }
    };
    load(0.2);
    call("m1");
    call("m2");
    // Other work (a GC, a lane start) spikes the loop over the target for one window.
    load(0.9);
    nextWindow();
    call("m1");
    // The window closed saturated with only 10 callbacks: they cannot be the cause, so the rate
    // stays uncontrolled and every sequential callback is dispatched at once, never a window later.
    expect(scheduler.controlled).toBe(false);
    call("m2");
    nextWindow();
    call("m1");
    call("m2");
    expect(scheduler.controlled).toBe(false);
    expect(CALLBACK_MIN_RATE).toBeGreaterThan(10);
  });

  it("drains waiting principals round robin", async () => {
    const { scheduler, load, nextWindow } = harness();
    load(0.9);
    burst(scheduler, "a", 20);
    burst(scheduler, "b", 20);
    // Next window: rate 32 (80% of 40), a fair share of 16 each. Both use it up, then queue.
    nextWindow();
    burst(scheduler, "a", 16);
    burst(scheduler, "b", 16);
    const order: string[] = [];
    for (const principal of ["a", "b"]) {
      for (let index = 0; index < 30; index++) {
        const pending = scheduler.admit(principal);
        expect(pending).toBeInstanceOf(Promise);
        void Promise.resolve(pending).then((admission) => {
          order.push(principal);
          admission.release();
        });
      }
    }
    // Still saturated: rate 25 (80% of 32), taken in turn from each queue.
    nextWindow();
    await Promise.resolve();
    expect(order).toHaveLength(25);
    expect(order.every((principal, index) => principal === (index % 2 === 0 ? "a" : "b"))).toBe(
      true,
    );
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
    burst(scheduler, "heavy", 20);
    nextWindow();
    burst(scheduler, "heavy", 16);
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
    burst(scheduler, "heavy", 20);
    nextWindow();
    burst(scheduler, "heavy", 16);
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
  /**
   * Below the rate trigger, on an extension with 12 callbacks: one principal holds its H permits
   * and borrows up to 8 in flight (12 - H stay free for a newcomer).
   */
  function atBorrowBound() {
    const h = harness(12, 0.6, () => H);
    h.load(0.1);
    const held = Array.from({ length: 8 }, () => immediate(h.scheduler.admit("org\u0000heavy")));
    expect(h.scheduler.controlled).toBe(false);
    return { ...h, held };
  }

  /** Records whether the promise settled. */
  function track<T>(pending: T | Promise<T>) {
    const state: { settled: boolean; error?: unknown } = { settled: false };
    void Promise.resolve(pending).then(
      () => Object.assign(state, { settled: true }),
      (error) => Object.assign(state, { settled: true, error }),
    );
    return state;
  }

  it("lets a principal alone borrow up to twice its permits, never more", () => {
    const { scheduler, load } = harness(32, 0.6, () => 8);
    load(0.1);
    for (let index = 0; index < 16; index++) immediate(scheduler.admit("org\u0000service"));
    expect(scheduler.inFlightOf("org\u0000service")).toBe(16);
    expect(scheduler.admit("org\u0000service")).toBeInstanceOf(Promise);
    // The other half of the extension is the others': a member starts at once.
    expect(immediate(scheduler.admit("org\u0000member")).waitedMs).toBe(0);
  });

  it("takes no permit for stream reads, which count against the principal's borrow bound", () => {
    const { scheduler, load } = harness(32, 0.6, () => 8);
    load(0.1);
    for (let index = 0; index < 8; index++)
      immediate(scheduler.admit("org\u0000heavy", [], undefined, { permit: false }));
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(0);
    expect(scheduler.readsOf("org\u0000heavy")).toBe(8);
    // Its kv.get goes at once beside its open streams, up to its 8 permits.
    for (let index = 0; index < 8; index++)
      expect(immediate(scheduler.admit("org\u0000heavy")).waitedMs).toBe(0);
    // Reads and borrowed callbacks share one bound: neither may grow now.
    expect(scheduler.admit("org\u0000heavy", [], undefined, { permit: false })).toBeInstanceOf(
      Promise,
    );
    expect(scheduler.admit("org\u0000heavy")).toBeInstanceOf(Promise);
  });

  it("admits a member at once while a principal holds its bound and open reads", () => {
    const { scheduler, load } = harness(32, 0.6, () => 8);
    load(0.1);
    for (let index = 0; index < 4; index++)
      immediate(scheduler.admit("org\u0000heavy", [], undefined, { permit: false }));
    for (let index = 0; index < 12; index++) immediate(scheduler.admit("org\u0000heavy"));
    expect(scheduler.admit("org\u0000heavy")).toBeInstanceOf(Promise);
    expect(immediate(scheduler.admit("org\u0000member")).waitedMs).toBe(0);
  });

  it("queues members within their permits at a full extension and reclaims borrowed callbacks", async () => {
    const { scheduler, load } = harness(12, 0.6, () => 4);
    load(0.1);
    // The heavy principal borrows to its bound (4 permits + 4 borrowed), two others hold 2 each.
    const heavy = Array.from({ length: 8 }, () => immediate(scheduler.admit("org\u0000heavy")));
    for (const other of ["org\u0000a", "org\u0000b"])
      for (let index = 0; index < 2; index++) immediate(scheduler.admit(other));
    // Full: two members arrive one after the other; neither is refused.
    const first = track(scheduler.admit("org\u0000m1"));
    const second = track(scheduler.admit("org\u0000m2"));
    expect(scheduler.waiting).toBe(2);
    // The heavy principal over its permits is still refused at the full extension.
    expect(() => scheduler.admit("org\u0000heavy")).toThrow(
      expect.objectContaining({ source: "hard_limit" }),
    );
    // Each borrowed callback that ends goes to a waiting member, one per release.
    heavy[0]?.release();
    await Promise.resolve();
    expect(first.settled).toBe(true);
    expect(second.settled).toBe(false);
    heavy[1]?.release();
    await Promise.resolve();
    expect(second.settled).toBe(true);
    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    // With others in flight beside it, the heavy principal cannot borrow the freed room back.
    heavy[2]?.release();
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(5);
  });

  it("holds the principal at its borrow bound, admits a member at once and resumes one per release", async () => {
    const { scheduler, held } = atBorrowBound();
    const first = track(scheduler.admit("org\u0000heavy"));
    const second = track(scheduler.admit("org\u0000heavy"));
    const member = immediate(scheduler.admit("org\u0000member"));
    expect(member.waitedMs).toBe(0);
    await Promise.resolve();
    expect(first.settled).toBe(false);
    // The member now holds one of the extension's callbacks: the heavy principal's own release
    // gives the freed callback back to its queue, one at a time.
    held[0]?.release();
    held[0]?.release();
    await Promise.resolve();
    expect(first.settled).toBe(false);
    member.release();
    await Promise.resolve();
    expect(first.settled).toBe(true);
    expect(second.settled).toBe(false);
    expect(scheduler.waiting).toBe(1);
    held[1]?.release();
    await Promise.resolve();
    expect(second.settled).toBe(true);
    expect(scheduler.waiting).toBe(0);
  });

  it("unlinks an aborted wait so a later release resumes no one", async () => {
    const { scheduler, held } = atBorrowBound();
    const controller = new AbortController();
    const waiting = scheduler.admit("org\u0000heavy", [controller.signal]);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
    expect(scheduler.waiting).toBe(0);
    held[0]?.release();
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(7);
    expect(immediate(scheduler.admit("org\u0000heavy")).waitedMs).toBe(0);
  });

  it("refuses a permit wait at its deadline as principal_limit without taking a permit", async () => {
    const { scheduler, held, advance, fire } = atBorrowBound();
    const waiting = scheduler.admit("org\u0000heavy", [], 50);
    advance(50);
    fire();
    await expect(waiting).rejects.toMatchObject({
      code: "overloaded",
      source: "principal_limit",
    });
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(8);
    for (const admission of held) admission.release();
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(0);
  });

  it("keeps reads of many principals to half the extension, so other calls keep their room", async () => {
    const { scheduler, load, advance, fire } = harness(32, 0.6, () => 8);
    load(0.1);
    const read = (principal: string, deadline?: number) =>
      scheduler.admit(principal, [], deadline, { permit: false });
    expect(scheduler.readQuota).toBe(16);
    // Four principals hold 4 open reads each: the extension's read quota.
    const open = ["a", "b", "c", "d"].flatMap((name) =>
      Array.from({ length: 4 }, () => immediate(read(`org\u0000${name}`))),
    );
    // A fifth principal's read waits; its other calls and everyone else's go at once.
    const waiting = track(read("org\u0000e"));
    expect(immediate(scheduler.admit("org\u0000e")).waitedMs).toBe(0);
    for (let index = 0; index < 8; index++)
      expect(immediate(scheduler.admit("org\u0000member")).waitedMs).toBe(0);
    // A read that ends hands its place to the waiting one.
    open[0]?.release();
    await Promise.resolve();
    expect(waiting.settled).toBe(true);
    expect(waiting.error).toBeUndefined();
    // Past its wait, a read still held back by the quota is refused as read_quota.
    const late = read("org\u0000f", 50);
    advance(50);
    fire();
    await expect(late).rejects.toMatchObject({ code: "overloaded", source: "read_quota" });
    expect(scheduler.waiting).toBe(0);
  });

  it("keeps one principal's reads to half the read quota, beside its other calls", async () => {
    // 12 permits: the borrow bound alone (12) would let one principal hold 12 reads.
    const { scheduler, load } = harness(32, 0.6, () => 12);
    load(0.1);
    for (let index = 0; index < 8; index++)
      immediate(scheduler.admit("org\u0000heavy", [], undefined, { permit: false }));
    const ninth = scheduler.admit("org\u0000heavy", [], undefined, { permit: false });
    expect(ninth).toBeInstanceOf(Promise);
    void Promise.resolve(ninth).catch(() => {});
    expect(immediate(scheduler.admit("org\u0000heavy")).waitedMs).toBe(0);
    expect(
      immediate(scheduler.admit("org\u0000other", [], undefined, { permit: false })).waitedMs,
    ).toBe(0);
  });

  it("lets a principal borrow while the only other waiter is a read held by the read quota", () => {
    const { scheduler, load } = harness(64, 0.6, () => 8);
    load(0.1);
    const read = (principal: string, signals: AbortSignal[] = []) =>
      scheduler.admit(principal, signals, undefined, { permit: false });
    // 32 reads fill the read quota; another principal's read waits for one to end.
    for (const name of ["a", "b", "c", "d"])
      for (let index = 0; index < 8; index++) immediate(read(`org\u0000${name}`));
    void Promise.resolve(read("org\u0000e")).catch(() => {});
    expect(scheduler.waiting).toBe(1);
    // A borrowed callback could never serve that read: the heavy principal still borrows.
    for (let index = 0; index < 9; index++)
      expect(immediate(scheduler.admit("org\u0000heavy")).waitedMs).toBe(0);
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(9);
  });

  it("bounds a principal's waiting callbacks across both its queues", () => {
    const { scheduler, load } = harness(12, 0.6, () => 4);
    load(0.1);
    // At its borrow bound (4 permits + 4 borrowed), every further callback or read waits.
    for (let index = 0; index < 8; index++) immediate(scheduler.admit("org\u0000heavy"));
    const settle = (pending: unknown) => void Promise.resolve(pending).catch(() => {});
    for (let index = 0; index < CALLBACK_QUEUE_PER_PRINCIPAL - 4; index++)
      settle(scheduler.admit("org\u0000heavy"));
    for (let index = 0; index < 4; index++)
      settle(scheduler.admit("org\u0000heavy", [], undefined, { permit: false }));
    expect(scheduler.waiting).toBe(CALLBACK_QUEUE_PER_PRINCIPAL);
    expect(() => scheduler.admit("org\u0000heavy", [], undefined, { permit: false })).toThrow(
      expect.objectContaining({ source: "principal_queue" }),
    );
  });

  it("removes an aborted read from the read queue", async () => {
    const { scheduler, load } = harness(32, 0.6, () => 8);
    load(0.1);
    const read = (principal: string, signals: AbortSignal[] = []) =>
      scheduler.admit(principal, signals, undefined, { permit: false });
    const open = ["a", "b", "c", "d"].flatMap((name) =>
      Array.from({ length: 4 }, () => immediate(read(`org\u0000${name}`))),
    );
    const controller = new AbortController();
    const cancelled = read("org\u0000e", [controller.signal]);
    const next = track(read("org\u0000f"));
    expect(scheduler.waiting).toBe(2);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "cancelled" });
    expect(scheduler.waiting).toBe(1);
    // The freed read goes to the read still waiting, not to the aborted one.
    open[0]?.release();
    await Promise.resolve();
    expect(next.settled).toBe(true);
    expect(scheduler.readsOf("org\u0000e")).toBe(0);
    expect(scheduler.readsOf("org\u0000f")).toBe(1);
    expect(scheduler.waiting).toBe(0);
  });

  it("lets a principal borrow while the only other waiter is held by its own principal's limits", () => {
    // 20 permits on 64 callbacks: a principal's reads stop at 16, its borrowing at 20.
    const { scheduler, load } = harness(64, 0.6, () => 20);
    load(0.1);
    const read = () => scheduler.admit("org\u0000reader", [], undefined, { permit: false });
    for (let index = 0; index < 16; index++) immediate(read());
    // Its 17th read waits for one of its own reads to end: no borrowed callback could serve it.
    void Promise.resolve(read()).catch(() => {});
    expect(scheduler.waiting).toBe(1);
    for (let index = 0; index < 21; index++)
      expect(immediate(scheduler.admit("org\u0000heavy")).waitedMs).toBe(0);
    expect(scheduler.inFlightOf("org\u0000heavy")).toBe(21);
  });

  it("lets a principal borrow while the only other waiter is past its own borrow bound", () => {
    const { scheduler, load } = harness(32, 0.6, () => 4);
    load(0.1);
    // 4 permits and 4 borrowed: the next callback of this principal waits on its own bound.
    for (let index = 0; index < 8; index++) immediate(scheduler.admit("org\u0000bound"));
    void Promise.resolve(scheduler.admit("org\u0000bound")).catch(() => {});
    expect(scheduler.waiting).toBe(1);
    for (let index = 0; index < 5; index++)
      expect(immediate(scheduler.admit("org\u0000heavy")).waitedMs).toBe(0);
  });

  it("keeps principals of different orgs apart", () => {
    const { scheduler, load } = harness(4, 0.6, () => 1);
    load(0.1);
    // One permit plus one borrowed.
    for (let index = 0; index < 2; index++) immediate(scheduler.admit("a\u0000account:1"));
    expect(scheduler.admit("a\u0000account:1")).toBeInstanceOf(Promise);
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
