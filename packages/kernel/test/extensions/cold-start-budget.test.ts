import { expect, it } from "vitest";
import { InflightTracker, trackCalls } from "../../src/extensions/inflight.js";
import {
  isolatedCallBudget,
  LANE_COLD_START_BUDGET_MS,
  markIsolatedPoint,
} from "../../src/extensions/isolated/cold-start.js";

// Callers get a point implementation from the registry through the in-flight tracker's Proxy
// (ExtensionRegistry.list → trackCalls): an object other than the one isolated/revision.ts marked.

it("keeps an isolated point's lane start budget through the in-flight tracker's Proxy", () => {
  const tracker = new InflightTracker("isolated-plugin");
  const impl = markIsolatedPoint({ authorizeUrl: async () => "https://idp.example/authorize" });
  const tracked = trackCalls(impl, tracker, { keys: ["provides:identity-source@1"] });
  expect(tracked).not.toBe(impl);
  expect(isolatedCallBudget(tracked, 2_000)).toBe(2_000 + LANE_COLD_START_BUDGET_MS);
  // the tracker's cache hands out the same Proxy again, still isolated
  expect(trackCalls(impl, tracker, { keys: ["provides:identity-source@1"] })).toBe(tracked);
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
