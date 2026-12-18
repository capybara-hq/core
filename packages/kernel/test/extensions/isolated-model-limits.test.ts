import { expect, it } from "vitest";
import { methodLimitMs } from "../../src/extensions/isolated/model-lane.js";

const listing = { scope: "platform", deadline: 20_150, limitMs: 150 } as const;

it("limits a listing from its ready lane by its own limit, not the cold start budget (#1519)", () => {
  // The registry's deadline includes the lane's cold start; the child's method limit, counted
  // from the ready lane (codec laneReady), is the configured listing limit alone.
  expect(methodLimitMs("listModels", listing, 30_000, false)).toBe(150);
  // A listing's result travels as a streamed transfer: its own limit still applies (#2185 review).
  expect(methodLimitMs("listModels", listing, 300_000, true)).toBe(150);
  // A listing must carry its limit: without one it is refused, never given the unary ceiling.
  const unlimited = { scope: "platform", deadline: 1 } as unknown as typeof listing;
  expect(() => methodLimitMs("listModels", unlimited, 30_000, false)).toThrow(
    expect.objectContaining({ code: "agent.model_unavailable", reason: "call_shape" }),
  );
  // Streams keep their transfer limit, other unary methods the unary ceiling.
  expect(methodLimitMs("stream", listing, 30_000, true)).toBe(30_000);
  // An embedding streamed as a transfer keeps the transfer limit, never a listing's (#2205 review).
  expect(methodLimitMs("embed", listing, 600_000, true)).toBe(600_000);
  expect(methodLimitMs("embed", listing, 30_000, false)).toBe(60_000);
});
