import { NET_IDLE_TIMEOUT_DEFAULT_MS, NET_IDLE_TIMEOUT_MAX_MS } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import {
  ambientModelStreamIdle,
  effectiveIdleTimeout,
  idleTimeoutRefusal,
  modelStreamTransportIdle,
  withModelStreamIdle,
} from "../../src/net/idle-bound.js";

// ctx.net.fetch's response body idle bound (#2295): stated, else the model stream's, else 300 s.

it("defaults to 300 s when nothing states a bound", () => {
  expect(NET_IDLE_TIMEOUT_DEFAULT_MS).toBe(300_000);
  expect(effectiveIdleTimeout(undefined)).toBe(300_000);
});

it("refuses 0 without a signal, with an actionable message", () => {
  expect(idleTimeoutRefusal(0, false)).toMatch(/needs an init\.signal/);
  expect(idleTimeoutRefusal(0, true)).toBeUndefined();
  expect(idleTimeoutRefusal(undefined, false)).toBeUndefined();
  expect(idleTimeoutRefusal(1, false)).toBeUndefined();
  expect(idleTimeoutRefusal(NET_IDLE_TIMEOUT_MAX_MS, false)).toBeUndefined();
});

it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, NET_IDLE_TIMEOUT_MAX_MS + 1, "5", null])(
  "refuses the malformed bound %s",
  (value) => {
    expect(idleTimeoutRefusal(value, true)).toMatch(/must be an integer from 0/);
  },
);

it("gives a model stream step the model's bound plus the watchdog margin; a stated bound wins", () => {
  expect(ambientModelStreamIdle()).toBeUndefined();
  withModelStreamIdle(60_000, () => {
    expect(effectiveIdleTimeout(undefined)).toBe(65_000);
    expect(effectiveIdleTimeout(1_000)).toBe(1_000);
    expect(effectiveIdleTimeout(0)).toBe(0);
  });
  expect(ambientModelStreamIdle()).toBeUndefined();
  expect(modelStreamTransportIdle(NET_IDLE_TIMEOUT_MAX_MS)).toBe(NET_IDLE_TIMEOUT_MAX_MS);
});
