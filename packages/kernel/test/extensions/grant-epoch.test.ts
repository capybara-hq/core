import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  FENCE_DEADLINE_MS,
  GrantEpoch,
  REVOCATION_BOUND_MS,
} from "../../src/extensions/grant-epoch.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const never = () => new Promise<string>(() => {});

/** A grant epoch whose reads follow `script` (a value, an error, or a read that never settles). */
function epochOf(script: (string | Error | typeof never)[], maxAgeMs = 3_000) {
  const read = vi.fn(() => {
    const next = script.length > 1 ? script.shift() : script[0];
    if (next === never) return never();
    if (next instanceof Error) return Promise.reject(next);
    if (typeof next !== "string") throw new Error("No epoch value scripted");
    return Promise.resolve(next);
  });
  const onChange = vi.fn();
  const onUnchanged = vi.fn();
  const onSettleDeadline = vi.fn();
  const onExpired = vi.fn();
  const onFault = vi.fn();
  const epoch = new GrantEpoch({
    read,
    maxAgeMs,
    onChange,
    onUnchanged,
    onSettleDeadline,
    onExpired,
    onFault,
    now: () => Date.now(),
  });
  return { epoch, read, onChange, onUnchanged, onSettleDeadline, onExpired, onFault };
}

it("trusts a successful read only for the configured age", async () => {
  const { epoch, read } = epochOf(["7"]);
  expect(epoch.fresh()).toBeUndefined();
  await expect(epoch.ensureFresh()).resolves.toBe("7");
  vi.advanceTimersByTime(2_999);
  expect(epoch.fresh()).toBe("7");
  vi.advanceTimersByTime(1);
  expect(epoch.fresh()).toBeUndefined();
  await expect(epoch.ensureFresh()).resolves.toBe("7");
  expect(read).toHaveBeenCalledTimes(2);
});

it("fails closed when the epoch cannot be read", async () => {
  const { epoch, onFault } = epochOf(["7", new Error("PostgreSQL unavailable")]);
  await epoch.ensureFresh();
  vi.advanceTimersByTime(3_000);
  await expect(epoch.ensureFresh()).resolves.toBeUndefined();
  expect(epoch.fresh()).toBeUndefined();
  expect(onFault).toHaveBeenCalledOnce();
});

it("gives up on a read that never settles after maxAge minus the poll interval", async () => {
  const { epoch, onFault } = epochOf([never]);
  const pending = epoch.ensureFresh();
  let settled: string | undefined | "open" = "open";
  void pending.then((value) => {
    settled = value;
  });
  await vi.advanceTimersByTimeAsync(1_999);
  expect(settled).toBe("open");
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toBeUndefined();
  expect(onFault).toHaveBeenCalledOnce();
});

it("reports a changed epoch and arms the settle deadline 4 s after the last old-epoch read", async () => {
  const { epoch, onChange, onSettleDeadline } = epochOf(["7", "7", "8"]);
  epoch.start();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onChange).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onChange).toHaveBeenCalledExactlyOnceWith("8");
  // The last read that saw "7" started at 1 s: the deadline is 1 s + 4 s = 5 s.
  await vi.advanceTimersByTimeAsync(2_999);
  expect(onSettleDeadline).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onSettleDeadline).toHaveBeenCalledExactlyOnceWith("7");
  epoch.stop();
});

it("fences by the deadline, with the slack left under the 5 s bound, when reads are slow", async () => {
  // Each read settles just under the 2 s timeout: the ticks in between reuse the read in flight.
  const resolvers: ((epoch: string) => void)[] = [];
  const read = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        resolvers.push(resolve);
      }),
  );
  const onSettleDeadline = vi.fn();
  const onChange = vi.fn();
  const epoch = new GrantEpoch({
    read,
    maxAgeMs: 3_000,
    onChange,
    onSettleDeadline,
    onExpired: () => {},
    now: () => Date.now(),
  });
  const start = Date.now();
  const settleAt = async (offset: number, value: string) => {
    await vi.advanceTimersByTimeAsync(start + offset - Date.now());
    resolvers.at(-1)?.(value);
    await vi.advanceTimersByTimeAsync(0);
  };
  epoch.start();
  await settleAt(1_999, "7");
  // The read starting at 2 s sees the old epoch; the revocation commits just after it starts.
  await settleAt(3_999, "7");
  await settleAt(5_999, "8");
  expect(read).toHaveBeenCalledTimes(3);
  expect(onChange).toHaveBeenCalledExactlyOnceWith("8");
  const commitAfter = start + 2_000;
  await vi.advanceTimersByTimeAsync(commitAfter + FENCE_DEADLINE_MS - Date.now());
  expect(onSettleDeadline).toHaveBeenCalledExactlyOnceWith("7");
  // fenced by commit + 4 s: the remaining second absorbs timer and event-loop lag
  expect(Date.now()).toBeLessThanOrEqual(commitAfter + REVOCATION_BOUND_MS - 1_000);
  epoch.stop();
});

it("does not use an in-flight pre-approval poll as the cutover snapshot", async () => {
  const { epoch, read } = epochOf(["7", "8"]);
  const prior = epoch.refresh();
  expect(await epoch.refreshAfterCommit()).toBe("8");
  expect(await prior).toBe("7");
  expect(read).toHaveBeenCalledTimes(2);
});

it("never falls back to a fresh cached epoch on a failed cutover read", async () => {
  const { epoch } = epochOf(["7", new Error("unavailable")]);
  await epoch.refresh();
  expect(await epoch.refreshAfterCommit()).toBeUndefined();
  expect(epoch.fresh()).toBe("7");
});

it("shares one read between concurrent callers", async () => {
  const { epoch, read } = epochOf(["7"]);
  const results = await Promise.all([epoch.ensureFresh(), epoch.ensureFresh(), epoch.refresh()]);
  expect(results).toEqual(["7", "7", "7"]);
  expect(read).toHaveBeenCalledOnce();
});

it("fences exactly at the revocation bound when reads hang, and keeps polling", async () => {
  const { epoch, read, onExpired } = epochOf(["7", never]);
  epoch.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(epoch.fresh()).toBe("7");
  await vi.advanceTimersByTimeAsync(FENCE_DEADLINE_MS - 1);
  expect(onExpired).not.toHaveBeenCalled();
  // Hung reads time out and the next ticks read again instead of waiting forever.
  expect(read.mock.calls.length).toBeGreaterThanOrEqual(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(onExpired).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(FENCE_DEADLINE_MS);
  expect(onExpired).toHaveBeenCalledOnce();
  epoch.stop();
});

it("re-arms the expiry on each successful read", async () => {
  const { epoch, onExpired } = epochOf(["7"]);
  epoch.start();
  await vi.advanceTimersByTimeAsync(3 * FENCE_DEADLINE_MS);
  expect(onExpired).not.toHaveBeenCalled();
  epoch.stop();
});

it("polls every second once started and stops on stop", async () => {
  const { epoch, read } = epochOf(["1"]);
  epoch.start();
  epoch.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(read).toHaveBeenCalledTimes(4);
  epoch.stop();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(read).toHaveBeenCalledTimes(4);
});

it("runs its timers outside the context of the call that started polling", async () => {
  const storage = new AsyncLocalStorage<string>();
  const seen: (string | undefined)[] = [];
  const epoch = new GrantEpoch({
    read: async () => {
      seen.push(storage.getStore());
      return "1";
    },
    maxAgeMs: 3_000,
    onChange: () => {},
    onSettleDeadline: () => {},
    onExpired: () => {},
  });
  storage.run("org scope of the first caller", () => epoch.start());
  await vi.advanceTimersByTimeAsync(2_000);
  expect(seen.length).toBeGreaterThanOrEqual(2);
  expect(seen.slice(1)).toEqual(seen.slice(1).map(() => undefined));
  epoch.stop();
});

it("refuses a maximum age that is not between the poll interval and the revocation bound", () => {
  const options = {
    read: async () => "1",
    onChange: () => {},
    onSettleDeadline: () => {},
    onExpired: () => {},
  };
  expect(() => new GrantEpoch({ ...options, maxAgeMs: 1_000 })).toThrow(RangeError);
  expect(() => new GrantEpoch({ ...options, maxAgeMs: FENCE_DEADLINE_MS })).toThrow(RangeError);
  expect(FENCE_DEADLINE_MS).toBeLessThan(REVOCATION_BOUND_MS);
});

it("answers a caller waiting on a hung read by the fence deadline of the last successful read", async () => {
  // The CI timeline of #1492: the last good read starts at t = 0; the next read hangs. A caller
  // that misses `fresh()` just after maxAge joins a read that would only time out at t = 5 s.
  const { epoch, read } = epochOf(["7", never]);
  epoch.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(epoch.fresh()).toBe("7");
  await vi.advanceTimersByTimeAsync(3_000);
  expect(epoch.fresh()).toBeUndefined();
  let settled: string | undefined | "open" = "open";
  void epoch.ensureFresh().then((value) => {
    settled = value;
  });
  await vi.advanceTimersByTimeAsync(FENCE_DEADLINE_MS - 3_000 - 1);
  expect(settled).toBe("open");
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toBeUndefined();
  expect(read.mock.calls.length).toBeGreaterThan(1);
  epoch.stop();
});

it("refuses at once past the fence deadline, still starting a read so it recovers", async () => {
  const script: (string | Error | typeof never)[] = ["7", never];
  const { epoch, read } = epochOf(script);
  await epoch.ensureFresh();
  vi.advanceTimersByTime(FENCE_DEADLINE_MS);
  const calls = read.mock.calls.length;
  let settled: string | undefined | "open" = "open";
  void epoch.ensureFresh().then((value) => {
    settled = value;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(calls + 1);
  // once PostgreSQL answers again, the read a refused caller starts lands at once, and the next
  // caller sees the epoch without waiting for a poll
  await vi.advanceTimersByTimeAsync(2_000);
  script.splice(0, script.length, "7");
  await expect(epoch.ensureFresh()).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(epoch.fresh()).toBe("7");
  await expect(epoch.ensureFresh()).resolves.toBe("7");
});

it("reports an unchanged epoch with its read start time, never on first read, change, failure or hang", async () => {
  const start = Date.now();
  const { epoch, onChange, onUnchanged } = epochOf([
    "7",
    "7",
    new Error("transient db error"),
    never,
    "8",
    "8",
  ]);
  epoch.start();
  await vi.advanceTimersByTimeAsync(0);
  // First read: establishes the initial epoch, not an unchanged poll.
  expect(onUnchanged).not.toHaveBeenCalled();
  // Second read at t = 1 s: unchanged epoch "7".
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onUnchanged).toHaveBeenCalledExactlyOnceWith("7", start + 1_000);
  // Third read at t = 2 s: fails; fourth read at t = 3 s: hangs and times out at 5 s.
  await vi.advanceTimersByTimeAsync(3_000);
  expect(onUnchanged).toHaveBeenCalledTimes(1);
  // Fifth read at t = 5 s: changed to "8" (onChange only, never onUnchanged).
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onChange).toHaveBeenCalledExactlyOnceWith("8");
  expect(onUnchanged).toHaveBeenCalledTimes(1);
  // Sixth read at t = 6 s: unchanged epoch "8".
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onUnchanged).toHaveBeenCalledTimes(2);
  expect(onUnchanged).toHaveBeenLastCalledWith("8", start + 6_000);
  epoch.stop();
});

it("passes the read start time rather than callback time when an unchanged poll settles slowly", async () => {
  const resolvers: ((epoch: string) => void)[] = [];
  const read = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        resolvers.push(resolve);
      }),
  );
  const onUnchanged = vi.fn();
  const epoch = new GrantEpoch({
    read,
    maxAgeMs: 3_000,
    onChange: () => {},
    onUnchanged,
    onSettleDeadline: () => {},
    onExpired: () => {},
    now: () => Date.now(),
  });
  const start = Date.now();
  epoch.start();
  await vi.advanceTimersByTimeAsync(0);
  resolvers.shift()?.("7");
  await vi.advanceTimersByTimeAsync(0);
  // Next poll starts at t = 1 s and resolves 1.5 s later (at t = 2.5 s).
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.advanceTimersByTimeAsync(1_500);
  resolvers.shift()?.("7");
  await vi.advanceTimersByTimeAsync(0);
  expect(onUnchanged).toHaveBeenCalledExactlyOnceWith("7", start + 1_000);
  epoch.stop();
});
