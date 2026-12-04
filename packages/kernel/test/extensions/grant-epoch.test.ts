import { afterEach, expect, it, vi } from "vitest";
import { GrantEpoch, REVOCATION_BOUND_MS } from "../../src/extensions/grant-epoch.js";

afterEach(() => {
  vi.useRealTimers();
});

function epochOf(values: (string | Error)[], maxAgeMs = 3_000) {
  let clock = 0;
  const read = vi.fn(async () => {
    const next = values.length > 1 ? values.shift() : values[0];
    if (next instanceof Error) throw next;
    if (next === undefined) throw new Error("No epoch value scripted");
    return next;
  });
  const onChange = vi.fn();
  const onExpired = vi.fn();
  const onFault = vi.fn();
  const epoch = new GrantEpoch({
    read,
    maxAgeMs,
    onChange,
    onExpired,
    onFault,
    now: () => clock,
  });
  return {
    epoch,
    read,
    onChange,
    onExpired,
    onFault,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

it("trusts a successful read only for the configured age", async () => {
  const { epoch, read, advance } = epochOf(["7"]);
  expect(epoch.fresh()).toBeUndefined();
  await expect(epoch.ensureFresh()).resolves.toBe("7");
  advance(2_999);
  expect(epoch.fresh()).toBe("7");
  advance(1);
  expect(epoch.fresh()).toBeUndefined();
  await expect(epoch.ensureFresh()).resolves.toBe("7");
  expect(read).toHaveBeenCalledTimes(2);
});

it("fails closed when the epoch cannot be read", async () => {
  const { epoch, onFault, advance } = epochOf(["7", new Error("PostgreSQL unavailable")]);
  await epoch.ensureFresh();
  advance(3_000);
  await expect(epoch.ensureFresh()).resolves.toBeUndefined();
  expect(epoch.fresh()).toBeUndefined();
  expect(onFault).toHaveBeenCalledOnce();
});

it("reports a changed epoch, not the first read or an unchanged one", async () => {
  const { epoch, onChange } = epochOf(["7", "7", "8"]);
  await epoch.refresh();
  await epoch.refresh();
  expect(onChange).not.toHaveBeenCalled();
  await epoch.refresh();
  expect(onChange).toHaveBeenCalledExactlyOnceWith("8");
});

it("shares one read between concurrent callers", async () => {
  const { epoch, read } = epochOf(["7"]);
  const results = await Promise.all([epoch.ensureFresh(), epoch.ensureFresh(), epoch.refresh()]);
  expect(results).toEqual(["7", "7", "7"]);
  expect(read).toHaveBeenCalledOnce();
});

it("expires once per outage after the revocation bound", async () => {
  const { epoch, onExpired, advance } = epochOf([
    "7",
    new Error("down"),
    new Error("down"),
    new Error("down"),
    "7",
    new Error("down"),
  ]);
  await epoch.refresh();
  advance(REVOCATION_BOUND_MS - 1);
  await epoch.refresh();
  expect(onExpired).not.toHaveBeenCalled();
  advance(1);
  await epoch.refresh();
  await epoch.refresh();
  expect(onExpired).toHaveBeenCalledOnce();
  await epoch.refresh();
  advance(REVOCATION_BOUND_MS);
  await epoch.refresh();
  expect(onExpired).toHaveBeenCalledTimes(2);
});

it("polls every second once started and stops on stop", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => "1");
  const epoch = new GrantEpoch({
    read,
    maxAgeMs: 3_000,
    onChange: () => {},
    onExpired: () => {},
  });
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

it("refuses a maximum age that is not between the poll interval and the revocation bound", () => {
  const options = { read: async () => "1", onChange: () => {}, onExpired: () => {} };
  expect(() => new GrantEpoch({ ...options, maxAgeMs: 1_000 })).toThrow(RangeError);
  expect(() => new GrantEpoch({ ...options, maxAgeMs: REVOCATION_BOUND_MS })).toThrow(RangeError);
});
