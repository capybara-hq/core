import { describe, expect, it } from "vitest";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import { IsolatedExtensionQuota, IsolatedRejection } from "../../src/extensions/isolated/lanes.js";
import {
  PREFLIGHT_WAIT_MS,
  PREFLIGHT_WAITERS_PER_ORG,
  PreflightSlots,
  preflightHeadroom,
} from "../../src/extensions/isolated/preflight-slots.js";

/** Slots on a manual clock and timers: `expire()` fires every pending wait timeout. */
function harness(limit = 8) {
  let now = 0;
  const timers = new Set<() => void>();
  const slots = new PreflightSlots(
    (blocked) => new IsolatedRejection("preflight_limit", 1, blocked),
    {
      now: () => now,
      setTimer: (run) => {
        timers.add(run);
        return run;
      },
      clearTimer: (timer) => {
        timers.delete(timer as () => void);
      },
    },
  );
  const take = (principal: string, signal?: AbortSignal, deadlineAt?: number) =>
    slots.acquire("org", principal, () => limit, signal, deadlineAt);
  const now_ = (principal: string) => {
    const slot = take(principal);
    if (slot instanceof Promise) throw new Error(`Expected a slot for ${principal} at once`);
    return slot;
  };
  return {
    slots,
    take,
    held: (principal: string) => now_(principal),
    expire: () => {
      for (const run of [...timers]) run();
    },
    timers: () => timers.size,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("preflight slots per org", () => {
  it("keeps a single slot occupied through handoff to the last waiter", async () => {
    const { slots, take, held } = harness(1);
    const release = held("service");
    const next = take("service");
    release();
    const done = await next;
    expect(slots.held("org")).toBe(1);
    done();
    expect(slots.held("org")).toBe(0);
  });

  it("keeps the last quarter of the slots for principals holding none", () => {
    expect(preflightHeadroom(8)).toBe(2);
    expect(preflightHeadroom(1)).toBe(1);
    const { slots, take, held } = harness();
    for (let index = 0; index < 6; index++) held("heavy");
    // The heavy principal alone stops at 6 of 8: it waits rather than taking the last two.
    expect(take("heavy")).toBeInstanceOf(Promise);
    // Principals holding none still find them at once.
    held("member-a");
    held("member-b");
    expect(slots.held("org")).toBe(8);
  });

  it("hands a freed slot to a waiting member ahead of a heavy burst, one waiter per release", async () => {
    const { slots, take, held } = harness();
    const heavy = Array.from({ length: 6 }, () => held("heavy"));
    held("other-a");
    held("other-b");
    // The org is full. The heavy principal queues a burst first, then a member arrives.
    const burst = Array.from({ length: 4 }, () => take("heavy"));
    const member = take("member");
    expect(slots.waiting("org")).toBe(5);
    // One release wakes exactly one waiter: the heavy principal holds 5 + 3 others = 8 - 1,
    // above its share, so the member's turn comes first.
    heavy[0]?.();
    const release = await member;
    expect(slots.waiting("org")).toBe(4);
    expect(slots.held("org")).toBe(8);
    release();
    for (const pending of burst) void Promise.resolve(pending).catch(() => {});
  });

  it("refuses a waiter once its wait or its deadline runs out", async () => {
    const { slots, take, held, expire } = harness(1);
    const holder = held("holder");
    const waiting = take("member");
    expire();
    await expect(waiting).rejects.toMatchObject({ code: "overloaded", reason: "preflight_limit" });
    // A deadline already reached refuses at once, without a wait.
    expect(() => take("member", undefined, 0)).toThrow(
      expect.objectContaining({ reason: "preflight_limit", limit: "org" }),
    );
    expect(slots.waiting("org")).toBe(0);
    holder();
    expect(slots.held("org")).toBe(0);
  });

  it("drops a cancelled waiter at once and leaves no timer behind", async () => {
    const { slots, take, held, timers } = harness(1);
    const holder = held("holder");
    const controller = new AbortController();
    const waiting = take("member", controller.signal);
    expect(timers()).toBe(1);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: "cancelled" });
    expect(slots.waiting("org")).toBe(0);
    expect(timers()).toBe(0);
    // The released slot is free for the next call: nothing was reserved for the cancelled one.
    holder();
    expect(slots.held("org")).toBe(0);
    expect(() => take("member", controller.signal)).toThrow(
      expect.objectContaining({ code: "cancelled" }),
    );
  });

  it("refuses at once when the org's wait queue is full", () => {
    const { slots, take, held } = harness(1);
    held("holder");
    const waiters = Array.from({ length: PREFLIGHT_WAITERS_PER_ORG }, (_, index) =>
      take(`waiter-${index}`),
    );
    for (const pending of waiters) void Promise.resolve(pending).catch(() => {});
    expect(() => take("late")).toThrow(expect.objectContaining({ reason: "preflight_limit" }));
    expect(slots.waiting("org")).toBe(PREFLIGHT_WAITERS_PER_ORG);
  });

  it("waits at most the fixed bound, and less with an earlier deadline", () => {
    let waitedFor: number | undefined;
    const slots = new PreflightSlots(
      (blocked) => new IsolatedRejection("preflight_limit", 1, blocked),
      {
        now: () => 100,
        setTimer: (run, ms) => {
          waitedFor = ms;
          return run;
        },
        clearTimer: () => {},
      },
    );
    const limit = () => 1;
    slots.acquire("org", "holder", limit);
    void Promise.resolve(slots.acquire("org", "a", limit)).catch(() => {});
    expect(waitedFor).toBe(PREFLIGHT_WAIT_MS);
    void Promise.resolve(slots.acquire("org", "b", limit, undefined, 110)).catch(() => {});
    expect(waitedFor).toBe(10);
  });
});

describe("serving preflight admission", () => {
  it("keeps the last blocker and decision internal on serving refusals", async () => {
    const quota = new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, preflightsPerOrg: 8 }));
    const controller = new AbortController();
    const take = (principal: string, deadline?: number) =>
      quota.admitPreflight("org", "api", false, principal, controller.signal, deadline);
    const releases = [];
    for (let i = 0; i < 6; i++) releases.push(await take("heavy"));
    const check = (principal: string, limit: string, preflightCause: string, deadline?: number) => {
      try {
        take(principal, deadline);
      } catch (error) {
        expect(error).toMatchObject({
          code: "overloaded",
          reason: "preflight_limit",
          limit,
          preflightCause,
        });
        expect(JSON.stringify(error)).toEqual(JSON.stringify(new IsolatedRejection("queue_full")));
        return;
      }
      throw new Error("Expected a synchronous preflight refusal");
    };
    check("heavy", "principal", "timeout", -1);
    releases.push(await take("member-a"), await take("member-b"));
    check("late", "org", "timeout", -1);
    const pending = Array.from({ length: PREFLIGHT_WAITERS_PER_ORG }, (_, i) => take(String(i)));
    try {
      check("late", "org", "full");
    } finally {
      controller.abort();
      await Promise.allSettled(pending);
      for (const release of releases) release();
    }
  });

  it("waits for a slot through the quota and keeps setup checks immediate", async () => {
    const quota = new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, preflightsPerOrg: 1 }));
    const holder = quota.admitPreflight("org", "api", false, "account:heavy");
    if (holder instanceof Promise) throw new Error("Expected the first slot at once");
    const waiting = quota.admitPreflight("org", "api", false, "account:member");
    expect(waiting).toBeInstanceOf(Promise);
    holder();
    const release = await waiting;
    release();
    expect(() => quota.admitPreflight(undefined, undefined, true)).not.toThrow();
  });
});
