import { expect, it } from "vitest";
import { methodLimitMs } from "../../src/extensions/isolated/model-lane.js";

const listing = { scope: "platform", deadline: 20_150, limitMs: 150 } as const;

it("limits a listing from its ready lane by its own limit, not the cold start budget (#1519)", () => {
  // The registry's deadline includes the lane's cold start; the child's method limit, counted
  // from the ready lane (codec laneReady), is the configured listing limit alone.
  expect(methodLimitMs("listModels", listing, 30_000, false)).toBe(150);
  // A listing resolved without a limit keeps the unary ceiling.
  expect(methodLimitMs("listModels", { scope: "platform", deadline: 1 }, 30_000, false)).toBe(
    60_000,
  );
  // Streams keep their transfer limit, other unary methods the unary ceiling.
  expect(methodLimitMs("stream", listing, 30_000, true)).toBe(30_000);
  expect(methodLimitMs("embed", listing, 30_000, false)).toBe(60_000);
});
