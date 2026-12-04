import { describe, expect, it, vi } from "vitest";
import { PerAccountStreamLimit } from "../../src/runtime/stream-limit.js";

describe("PerAccountStreamLimit", () => {
  it.each([1, 3])("supersedes the oldest stream for the same account at limit %i", (max) => {
    const limit = new PerAccountStreamLimit();
    const other = vi.fn();
    limit.register("another", other).begin(max);
    const streams = Array.from({ length: max + 1 }, () => {
      const supersede = vi.fn(() => slot.close());
      const slot = limit.register("account", supersede);
      slot.begin(max);
      return { slot, supersede };
    });

    expect(limit.countOf("account")).toBe(max);
    expect(streams[0]?.supersede).toHaveBeenCalledOnce();
    for (const { slot, supersede } of streams.slice(1)) {
      expect(supersede).not.toHaveBeenCalled();
      slot.close();
    }
    expect(other).not.toHaveBeenCalled();
    expect(limit.countOf("account")).toBe(0);
    expect(limit).toHaveProperty("byAccount.size", 1);
  });

  it("a client that dies before begin cannot supersede an active stream", () => {
    const limit = new PerAccountStreamLimit();
    const supersede = vi.fn();
    const running = limit.register("account", supersede);
    running.begin(1);

    const dead = limit.register("account", vi.fn());
    dead.close();
    dead.begin(1);
    running.begin(1);

    expect(supersede).not.toHaveBeenCalled();
    expect(limit.countOf("account")).toBe(1);
  });
});
