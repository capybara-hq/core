import { expect, it } from "vitest";
import { InflightTracker, trackCalls } from "../../src/extensions/inflight.js";
import {
  IsolatedLaneColdStart,
  isolatedCallBudget,
  LANE_COLD_START_BUDGET_MS,
  markIsolatedPoint,
} from "../../src/extensions/isolated/cold-start.js";
import { isolatedFailureFields } from "../../src/extensions/isolated/failure-fields.js";
import { IsolatedRejection } from "../../src/extensions/isolated/lanes.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";

// Callers of a tracked point (registry.ts TRACKED_EXTENSION_POINTS, e.g. push-provider) get its
// implementation through the in-flight tracker's Proxy (ExtensionRegistry.list → trackCalls): an
// object other than the one isolated/revision.ts marked.

it("keeps an isolated point's lane start budget through the in-flight tracker's Proxy", () => {
  const tracker = new InflightTracker("isolated-plugin");
  const impl = markIsolatedPoint({ apps: async () => ["com.example.app"] });
  const tracked = trackCalls(impl, tracker, { keys: ["provides:push-provider@1"] });
  expect(tracked).not.toBe(impl);
  expect(isolatedCallBudget(tracked, 2_000)).toBe(2_000 + LANE_COLD_START_BUDGET_MS);
  // the tracker's cache hands out the same Proxy again, still isolated
  expect(trackCalls(impl, tracker, { keys: ["provides:push-provider@1"] })).toBe(tracked);
  // another key set wraps again: that Proxy is isolated too
  const other = trackCalls(impl, tracker, { keys: ["provides:context@1"] });
  expect(isolatedCallBudget(other, 2_000)).toBe(2_000 + LANE_COLD_START_BUDGET_MS);
});

it("gives an in-process point's tracked Proxy only the SDK timeout", () => {
  const tracker = new InflightTracker("in-process-plugin");
  const tracked = trackCalls({ provide: async () => undefined }, tracker, {
    keys: ["provides:context@1"],
  });
  expect(isolatedCallBudget(tracked, 2_000)).toBe(2_000);
});

it("describes an isolated call's failure by closed fields only", () => {
  const at = 1_000;
  expect(isolatedFailureFields(new IsolatedLaneColdStart(), at, { now: 3_000 })).toEqual({
    code: "deadline",
    reason: "lane_cold_start",
    elapsedMs: 2_000,
  });
  expect(isolatedFailureFields(new IsolatedRpcError("deadline"), at, { now: 3_010 })).toEqual({
    code: "deadline",
    elapsedMs: 2_010,
  });
  expect(isolatedFailureFields(new IsolatedRejection("queue_full"), at, { now: at })).toEqual({
    code: "overloaded",
    reason: "queue_full",
    elapsedMs: 0,
  });
  const timeout = new DOMException("The operation timed out", "TimeoutError");
  expect(isolatedFailureFields(timeout, at, { now: at })).toMatchObject({ code: "caller_timeout" });
  const abort = new DOMException("Aborted", "AbortError");
  expect(isolatedFailureFields(abort, at, { now: at })).toMatchObject({ code: "caller_aborted" });
  expect(
    isolatedFailureFields(new Error("x"), at, { now: at, callerTimedOut: true }),
  ).toMatchObject({ code: "caller_timeout" });
  // Anything else, whatever it carries, is `other`, and no text is kept.
  const text = Object.assign(new Error("child-chosen text"), { reason: "queue_full", code: "x" });
  const fields = isolatedFailureFields(text, at, { now: at });
  expect(fields).toEqual({ code: "other", elapsedMs: 0 });
  // A reason outside the closed list is not copied, even on an overloaded error.
  const forged = Object.assign(new IsolatedRpcError("overloaded"), { reason: "child-chosen" });
  expect(isolatedFailureFields(forged, at, { now: at })).toEqual({
    code: "overloaded",
    elapsedMs: 0,
  });
});
