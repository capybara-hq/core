import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CleanupGuard, CleanupOwners } from "../../src/extensions/isolated/cleanup-guard.js";
import { CleanupReservation } from "../../src/extensions/storage-cleanup-policy.js";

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
  const reservation = new CleanupReservation(verify, release, null, async () => {});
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
it.each(["lost", "notification", "stall", "profile", "suspended"] as const)(
  "fences a pending reader on %s",
  async (kind) => {
    const f = fixture();
    await f.guard.start();
    f.guard.cancel();
    await f.guard.read();
    const held = gate();
    f.verify.mockImplementation(() => held.promise);
    if (kind === "lost") f.notice.dispatchEvent(new Event("lost"));
    if (kind === "notification") {
      f.notice.dispatchEvent(new Event("change"));
      expect(() => f.guard.ready("DELETE")).toThrow();
    }
    if (kind === "profile") f.profile.abort();
    if (kind === "suspended") {
      vi.setSystemTime(Date.now() + 5100);
      expect(() => f.guard.ready("DELETE")).toThrow();
    }
    if (kind === "stall" || kind === "notification") await vi.advanceTimersByTimeAsync(100);
    expect(f.guard.signal.aborted).toBe(true);
    held.resolve();
    await expect(f.guard.read()).rejects.toThrow();
    f.guard.finish(true);
  },
);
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
