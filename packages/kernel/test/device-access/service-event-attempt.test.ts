import { expect, it } from "vitest";
import { serviceEventAttemptSignal } from "../../src/device-access/service-event-attempt.js";
import { callWithin } from "../../src/device-access/service-events.js";

// The delivery attempt's end reaches an isolated handler's call (#2281 review L1): the handler
// runs with the attempt's own signal, which ends when the attempt is withdrawn or times out.

it("runs a handler with the attempt's signal, which ends with the attempt", async () => {
  expect(serviceEventAttemptSignal()).toBeUndefined();
  const withdrawal = new AbortController();
  let inside: AbortSignal | undefined;
  const run = callWithin(async () => {
    inside = serviceEventAttemptSignal();
    await new Promise<void>((resolve) => inside?.addEventListener("abort", () => resolve()));
  }, withdrawal.signal);
  await Promise.resolve();
  await Promise.resolve();
  expect(inside?.aborted).toBe(false);
  withdrawal.abort();
  await expect(run).rejects.toBeDefined();
  expect(inside?.aborted).toBe(true);
  // nothing is left bound once the attempt settled
  expect(serviceEventAttemptSignal()).toBeUndefined();
});
