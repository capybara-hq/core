import { expect, it, onTestFinished, vi } from "vitest";
import { attemptStopControl } from "../../src/devices/stop-control.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";

it("translates only the remaining database interval to each worker's monotonic clock", async () => {
  const control = vi.fn(async (_deadline: number) => {});
  const run = (elapsed: number, origin: number, deadline = Infinity) =>
    attemptStopControl(
      { stop_owed_at: new Date(1000), sampled_at: new Date(1000 + elapsed), startedAt: origin },
      deadline,
      control,
    );
  const now = 210;
  const clock = vi.spyOn(performance, "now").mockReturnValue(now);
  onTestFinished(() => {
    clock.mockRestore();
  });
  expect(await run(500, now)).toBe("delivered");
  expect(await run(1500, now + 1000)).toBe("delivered");
  expect(await run(2500, now, now + 1000)).toBe("delivered");
  expect(await run(5000, now)).toBe("direct");
  expect(control.mock.calls).toEqual([[now + 4500], [now + 4500], [now + 1000]]);
});
it.each(["expired", "queue_full", "overloaded", "closed"] as const)(
  "hands %s to direct stop without a second control",
  async (reason) => {
    const control = vi.fn(async () => {
      throw Object.assign(
        new IsolatedRpcError(
          reason === "expired" ? "deadline" : reason === "queue_full" ? "overloaded" : reason,
        ),
        { reason },
      );
    });
    const time = new Date();
    expect(
      await attemptStopControl(
        { stop_owed_at: time, sampled_at: time, startedAt: performance.now() },
        Infinity,
        control,
      ),
    ).toBe("direct");
    expect(control).toHaveBeenCalledOnce();
  },
);
