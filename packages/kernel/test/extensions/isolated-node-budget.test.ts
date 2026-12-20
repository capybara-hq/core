import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeBudgetView } from "../../src/extensions/isolated/engine-admission.js";
import {
  NODE_BUDGET_INTERVAL_MS,
  NODE_BUDGET_STALE_MS,
  NodeBudgetReader,
} from "../../src/extensions/isolated/node-budget.js";

const view = (admits: boolean, reservedBytes = 100): NodeBudgetView => ({
  memoryBytes: 1000,
  budgetBytes: 500,
  reservedBytes,
  sandboxes: 1,
  maxSandboxes: 2,
  liveOwners: 1,
  unended: { sandboxes: 1, reservedBytes },
  owner: { sandboxes: 1, reservedBytes, floorSandboxes: 2, floorBytes: 500 },
  admits: { standard: admits, stream: false, control: admits },
  launches: { max: 2, active: 0, waiting: 0 },
  classes: {
    standard: { memoryBytes: 100, cpus: 0.5 },
    stream: { memoryBytes: 200, cpus: 1 },
    control: { memoryBytes: 100, cpus: 0.5 },
  },
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the replica's node budget reader (plan task 3.1b)", () => {
  it("admits everything until a reading arrives, then follows the guard's answer", async () => {
    let now = 0;
    const reader = new NodeBudgetReader({ read: async () => view(false, 300), now: () => now });
    expect(reader.admits("standard")).toBe(true);
    expect(reader.bytes()).toBeUndefined();
    await reader.refresh();
    expect(reader.admits("standard")).toBe(false);
    expect(reader.bytes()).toEqual({ usedBytes: 300, budgetBytes: 500 });
    // a stale reading never blocks a start: the guard alone decides then
    now += NODE_BUDGET_STALE_MS + 1;
    expect(reader.admits("standard")).toBe(true);
    expect(reader.bytes()).toBeUndefined();
  });

  it("keeps the last reading when a read fails, and reports the failure", async () => {
    let fail = false;
    const onError = vi.fn();
    const reader = new NodeBudgetReader({
      read: async () => {
        if (fail) throw new Error("guard down");
        return view(true);
      },
      onError,
    });
    await reader.refresh();
    fail = true;
    await reader.refresh();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "guard down" }));
    expect(reader.admits("standard")).toBe(true);
    expect(reader.admits("stream")).toBe(false);
  });

  it("reads on its interval while started and stops on stop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const read = vi.fn(async () => view(true));
    const reader = new NodeBudgetReader({ read });
    reader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(NODE_BUDGET_INTERVAL_MS);
    expect(read).toHaveBeenCalledTimes(2);
    reader.stop();
    await vi.advanceTimersByTimeAsync(NODE_BUDGET_INTERVAL_MS * 3);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
