import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CleanupGuard, CleanupOwners } from "../../src/extensions/isolated/cleanup-guard.js";
import {
  CleanupFenceError,
  CleanupReservation,
} from "../../src/extensions/storage-cleanup-policy.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}
function fixture(limit = 2, release: () => Promise<void> = async () => {}) {
  const profile = new AbortController();
  let fresh = true;
  const notice = new EventTarget();
  const subscribe = vi.fn(async () => {});
  const owners = new CleanupOwners(
    profile.signal,
    () => {
      if (!fresh) throw Error("expired");
    },
    () => limit,
    () => ({ events: notice, ready: subscribe(), close: async () => {} }),
  );
  const verify = vi.fn(async (_claim: boolean) => {});
  const register = vi.fn(async () => {});
  const recheck = vi.fn(async () => {});
  const reservation = new CleanupReservation(verify, release, null, register, recheck);
  const guard = new CleanupGuard(
    owners,
    reservation,
    60000,
    () => true,
    () => {},
  );
  return {
    guard,
    owners,
    verify,
    register,
    recheck,
    notice,
    profile,
    subscribe,
    expire: () => {
      fresh = false;
    },
  };
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
it("leaves only 100ms after 4.9s of response ownership and never resets cancellation", async () => {
  const { guard, verify } = fixture();
  await guard.start();
  guard.cancel();
  await vi.advanceTimersByTimeAsync(4900);
  await guard.read();
  guard.cancel();
  await guard.before("DELETE");
  expect(verify).toHaveBeenCalledWith(true);
  await vi.advanceTimersByTimeAsync(99);
  expect(guard.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(guard.signal.aborted).toBe(true);
  expect(() => guard.ready("DELETE")).toThrow();
  guard.finish(true);
});
it.each(["timer", "late reply", "shorter shutdown"] as const)(
  "bounds release by the original deadline on %s",
  async (kind) => {
    const reply = gate();
    const release = vi.fn(() => reply.promise);
    const { guard, owners } = fixture(1, release);
    await guard.start();
    guard.cancel();
    await vi.advanceTimersByTimeAsync(4900);
    await guard.before("DELETE");
    const settled = vi.fn();
    const finished = guard.settle().then(
      () => settled(true),
      () => settled(false),
    );
    if (kind === "shorter shutdown") guard.shutdown(30);
    const remaining = kind === "shorter shutdown" ? 30 : 100;
    await vi.advanceTimersByTimeAsync(remaining - 1);
    expect(settled).not.toHaveBeenCalled();
    expect(owners.size).toBe(1);
    if (kind === "late reply") {
      vi.setSystemTime(Date.now() + 2);
      reply.resolve();
    } else await vi.advanceTimersByTimeAsync(1);
    await finished;
    expect(settled.mock.calls).toEqual([[false]]);
    guard.finish(false);
    reply.resolve();
    expect(await owners.drain(100)).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  },
);
it.each(["lost", "profile", "suspended"] as const)(
  "fences a pending reader on %s",
  async (kind) => {
    const f = fixture();
    await f.guard.start();
    f.guard.cancel();
    await f.guard.read();
    const held = gate();
    f.verify.mockImplementation(() => held.promise);
    if (kind === "lost") f.notice.dispatchEvent(new Event("lost"));
    if (kind === "profile") f.profile.abort();
    if (kind === "suspended") {
      vi.setSystemTime(Date.now() + 5100);
      expect(() => f.guard.ready("DELETE")).toThrow();
    }
    expect(f.guard.signal.aborted).toBe(true);
    held.resolve();
    await expect(f.guard.read()).rejects.toThrow();
    f.guard.finish(true);
  },
);
it.each(["stall", "notification"] as const)(
  "holds an unclaimed cleanup on a %s and resumes only on new evidence",
  async (kind) => {
    const f = fixture();
    await f.guard.start();
    f.guard.cancel();
    await f.guard.read();
    const held = gate();
    f.verify.mockImplementation((claim) => (claim ? Promise.resolve() : held.promise));
    if (kind === "notification") f.notice.dispatchEvent(new Event("change"));
    await vi.advanceTimersByTimeAsync(300);
    expect(f.guard.signal.aborted).toBe(false);
    expect(() => f.guard.ready("DELETE")).toThrow();
    const sending = f.guard.before("DELETE");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.verify).not.toHaveBeenCalledWith(true);
    // The held answer is older than 100 ms, so it only leads to another read.
    const reads = f.verify.mock.calls.length;
    const next = gate();
    f.verify.mockImplementation((claim) => (claim ? Promise.resolve() : next.promise));
    held.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.verify).toHaveBeenCalledTimes(reads + 1);
    expect(f.verify).not.toHaveBeenCalledWith(true);
    next.resolve();
    await sending;
    expect(() => f.guard.ready("DELETE")).not.toThrow();
    expect(f.verify.mock.calls.filter(([claim]) => claim)).toHaveLength(1);
    f.guard.finish(true);
  },
);
it("ends an unclaimed cleanup when the read refuses or the budget runs out", async () => {
  const refused = fixture();
  await refused.guard.start();
  refused.guard.cancel();
  await refused.guard.read();
  refused.verify.mockRejectedValue(Error("withdrawn"));
  await vi.advanceTimersByTimeAsync(100);
  expect(refused.guard.signal.aborted).toBe(true);
  refused.guard.finish(true);

  const stalled = fixture();
  await stalled.guard.start();
  stalled.guard.cancel();
  stalled.verify.mockImplementation(() => gate().promise);
  await vi.advanceTimersByTimeAsync(4999);
  expect(stalled.guard.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(stalled.guard.signal.aborted).toBe(true);
  expect(stalled.guard.expired).toBe(true);
  stalled.guard.finish(true);
});
it("never reopens a claim that answered late, or an exchange whose evidence lapsed", async () => {
  const late = fixture();
  await late.guard.start();
  late.guard.cancel();
  await late.guard.read();
  const answer = gate();
  late.verify.mockImplementation((claim) => (claim ? answer.promise : Promise.resolve()));
  const claiming = late.guard.before("DELETE").catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(100);
  answer.resolve();
  expect(await claiming).toBeInstanceOf(Error);
  await expect(late.guard.before("DELETE")).rejects.toThrow();
  expect(late.verify.mock.calls.filter(([claim]) => claim)).toHaveLength(1);
  late.guard.finish(true);

  const sent = fixture();
  await sent.guard.start();
  sent.guard.cancel();
  await sent.guard.before("DELETE");
  sent.verify.mockImplementation(() => gate().promise);
  await vi.advanceTimersByTimeAsync(100);
  expect(sent.guard.signal.aborted).toBe(true);
  sent.guard.finish(true);
});
it("reads again for a notice that arrives after the claim, without ending the exchange", async () => {
  const f = fixture();
  await f.guard.start();
  f.guard.cancel();
  await f.guard.before("DELETE");
  f.notice.dispatchEvent(new Event("change"));
  expect(() => f.guard.ready("DELETE")).toThrow();
  await f.guard.read();
  expect(f.guard.signal.aborted).toBe(false);
  f.guard.finish(true);
});
it("refuses a claim reply after a notice and never renews a spent intent", async () => {
  const f = fixture();
  await f.guard.start();
  f.guard.cancel();
  await f.guard.read();
  const entered = gate(),
    held = gate();
  f.verify.mockImplementation(async (claim) => {
    if (claim) {
      entered.resolve();
      await held.promise;
    }
  });
  const claiming = f.guard.before("DELETE");
  await entered.promise;
  f.notice.dispatchEvent(new Event("change"));
  held.resolve();
  await expect(claiming).rejects.toThrow();
  await expect(f.guard.before("DELETE")).rejects.toThrow();
  expect(f.verify.mock.calls.filter(([claim]) => claim)).toHaveLength(1);
  f.guard.finish(true);
});
it("bounds the process across revisions and fences late shutdown", async () => {
  const f = fixture(1);
  await f.guard.start();
  expect(
    () =>
      new CleanupGuard(
        f.owners,
        new CleanupReservation(
          async () => {},
          async () => {},
        ),
        60000,
        () => true,
        () => {},
      ),
  ).toThrow();
  const stop = f.owners.drain(80);
  await vi.advanceTimersByTimeAsync(80);
  expect(f.guard.signal.aborted).toBe(true);
  expect(await stop).toBe(false);
  f.guard.finish(true);
  expect(f.owners.size).toBe(0);
});

it.each(["renew", "watchdog", "shutdown"] as const)(
  "tracks the real profile fence through %s",
  async (kind) => {
    const { DeploymentProfileLease } = await import("../../src/extensions/deployment-profile.js");
    const release = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const profile = new DeploymentProfileLease({
      acquire: async () => "1",
      renew: kind === "watchdog" ? () => gate().promise : async () => {},
      release,
      cleanupCapacity: () => 2,
      watchCleanup: () => ({ events: new EventTarget(), ready: Promise.resolve(), close }),
    } as never);
    const pin = {
      npm: "store",
      version: "1",
      integrity: "sri",
      entry: "index.js",
      sha256: "a",
      treeDigest: "b",
    };
    await profile.start("personal_storage:store:1:sri");
    const owners = profile.bindStorage(pin, 1, "api", {
      serving: () => true,
      checkGrant: async () => true,
    }).owners;
    if (!owners) throw Error("Missing owner registry");
    const guard = new CleanupGuard(
      owners,
      new CleanupReservation(
        async () => {},
        async () => {},
      ),
      60000,
      () => true,
      () => {},
    );
    await guard.start();
    guard.cancel();
    if (kind === "shutdown") {
      const stopping = profile.drainStorage(30);
      await vi.advanceTimersByTimeAsync(30);
      expect(await stopping).toBe(false);
    } else {
      await vi.advanceTimersByTimeAsync(kind === "renew" ? 4900 : 4000);
      expect(profile.signal.aborted).toBe(kind === "watchdog");
    }
    expect(guard.signal.aborted).toBe(kind !== "renew");
    guard.finish(true);
    await profile.stop(true);
    expect(release).toHaveBeenCalledTimes(kind === "renew" ? 1 : 0);
    expect(close).toHaveBeenCalledOnce();
  },
);

it("does not regress a newer claim proof when an earlier refresh resolves late", async () => {
  const f = fixture();
  await f.guard.start();
  const slowRefresh = gate();
  const nextRefresh = gate();
  let checkCount = 0;
  f.verify.mockImplementation(async (claim: boolean) => {
    if (claim) return;
    checkCount++;
    if (checkCount === 2) await slowRefresh.promise;
    else if (checkCount >= 3) await nextRefresh.promise;
  });
  f.guard.cancel();
  await f.guard.read();
  await vi.advanceTimersByTimeAsync(50);
  expect(checkCount).toBe(2);
  await vi.advanceTimersByTimeAsync(25);
  await f.guard.before("DELETE");
  slowRefresh.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(80);
  expect(f.guard.signal.aborted).toBe(false);
  expect(() => f.guard.ready("DELETE")).not.toThrow();
  await vi.advanceTimersByTimeAsync(20);
  expect(f.guard.signal.aborted).toBe(true);
  f.guard.finish(true);
  nextRefresh.resolve();
});

const slow = (ms: number) => () => new Promise<void>((resolve) => setTimeout(resolve, ms));
it("registers a Create again when only its evidence lapsed, after a new recheck", async () => {
  const f = fixture();
  await f.guard.start();
  f.register.mockImplementationOnce(slow(150)).mockImplementationOnce(slow(100));
  const checkSocket = vi.fn();
  const sending = f.guard.before("POST", checkSocket);
  await vi.advanceTimersByTimeAsync(250);
  await sending;
  expect(f.register).toHaveBeenCalledTimes(3);
  expect(f.recheck).toHaveBeenCalledTimes(3);
  expect(checkSocket).toHaveBeenCalledTimes(3);
  expect(f.guard.createStep).toBe("registered");
  // The evidence is the last registration's own 100 ms, not a longer one.
  await vi.advanceTimersByTimeAsync(99);
  expect(() => f.guard.ready("POST")).not.toThrow();
  await vi.advanceTimersByTimeAsync(1);
  expect(() => f.guard.ready("POST")).toThrow();
  f.guard.finish(true);
});
it("starts no registration once five seconds have passed since the first", async () => {
  const f = fixture();
  await f.guard.start();
  f.register.mockImplementation(slow(150));
  const sending = f.guard.before("POST").catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(4950);
  expect(f.register).toHaveBeenCalledTimes(34);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await sending).toBeInstanceOf(CleanupFenceError);
  expect(f.register).toHaveBeenCalledTimes(34);
  expect(f.guard.createStep).toBe("expired");
  f.guard.finish(true);
});
it("starts no registration after a repeated recheck that outlasts the five seconds", async () => {
  const f = fixture();
  await f.guard.start();
  f.register.mockImplementationOnce(slow(150));
  f.recheck.mockResolvedValueOnce().mockImplementationOnce(slow(5000));
  const sending = f.guard.before("POST").catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(5150);
  expect(await sending).toBeInstanceOf(CleanupFenceError);
  expect(f.register).toHaveBeenCalledTimes(1);
  f.guard.finish(true);
});
it.each(["notice", "notice in recheck", "refusal", "recheck", "socket", "cancel"] as const)(
  "does not register a Create again after a %s",
  async (kind) => {
    const f = fixture();
    await f.guard.start();
    const notify = () => f.notice.dispatchEvent(new Event("change"));
    f.register.mockImplementationOnce(async () => {
      await slow(150)();
      if (kind === "notice") notify();
      if (kind === "refusal") throw Error("refused");
      if (kind === "cancel") f.guard.cancel();
    });
    f.recheck.mockResolvedValueOnce().mockImplementationOnce(async () => {
      if (kind === "notice in recheck") notify();
      if (kind === "recheck") throw Error("stale");
    });
    let checks = 0;
    const sending = f.guard
      .before("POST", () => {
        if (kind === "socket" && ++checks > 1) throw Error("closed");
      })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(150);
    expect(await sending).toBeInstanceOf(Error);
    expect(f.register).toHaveBeenCalledTimes(1);
    f.guard.finish(true);
  },
);
