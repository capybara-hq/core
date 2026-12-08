import { describe, expect, it } from "vitest";
import { MINUTE_MS, ServingDemand, warmLaneFloor } from "../../src/extensions/isolated/demand.js";

describe("isolated serving demand", () => {
  it("weights demand by time, includes idle time and expires old peaks", () => {
    const demand = new ServingDemand(0);
    const change = (work: "unary" | "stream", delta: number, at: number) => {
      for (let i = 0; i < Math.abs(delta); i++) demand.change(work, delta > 0 ? 1 : -1, at);
    };
    change("unary", 12, 0);
    change("stream", 2, 0);
    change("unary", -12, 3 * MINUTE_MS);
    change("stream", -2, 12 * MINUTE_MS);
    change("unary", 100, 14 * MINUTE_MS);
    change("unary", -100, 14 * MINUTE_MS + 1);
    expect(demand.percentile(15 * MINUTE_MS)).toEqual({ unary: 12, stream: 2 });
    expect(demand.percentile(30 * MINUTE_MS)).toEqual({ unary: 0, stream: 0 });
  });

  it("requires a full window of completed minutes before replacing the startup floor", () => {
    const demand = new ServingDemand(MINUTE_MS / 2);
    expect(demand.hasFullWindow(15 * MINUTE_MS)).toBe(false);
    expect(demand.hasFullWindow(16 * MINUTE_MS - 1)).toBe(false);
    expect(demand.hasFullWindow(16 * MINUTE_MS)).toBe(true);
  });

  it("uses the larger work-kind floor and caps it at the group limit", () => {
    const slots = { unary: 16, stream: 8 };
    expect(warmLaneFloor({ unary: 9, stream: 12 }, slots, 0, 16)).toBe(3);
    expect(warmLaneFloor({ unary: 0, stream: 0 }, slots, 1, 16)).toBe(1);
    expect(warmLaneFloor({ unary: 900, stream: 0 }, slots, 20, 16)).toBe(16);
  });
});
