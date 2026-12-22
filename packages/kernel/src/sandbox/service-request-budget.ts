import { DeviceAccessError } from "@capybara-hq/plugin-sdk";

/**
 * The longest the machine works on one service start before it answers (packages/device
 * `services/supervisor.ts`): a host service start is bounded by `HOST_SERVICE_START_TIMEOUT_MS`
 * (30 s), a sandbox service by its ready wait `SERVICE_READY_TIMEOUT_MS` (15 s). An `ifRunning`
 * ensure starts nothing and only reapplies the rules.
 */
export const HOST_SERVICE_START_MACHINE_MS = 30_000;
export const SERVICE_START_MACHINE_MS = 15_000;

/** Same machine bound as packages/device/src/services/ops.ts. */
export const SERVICE_REQUEST_MAX_MS = 600_000;
export const SERVICE_REQUEST_TIMEOUT_TEXT =
  "Set the device service request timeout to an integer from 1 through 600000 ms.";
export const SERVICE_REQUEST_BUDGET_TEXT =
  "The device service request cannot fit the remaining time. Retry with a shorter timeout.";

/** A host refusal before send, preserved across the device control's error projection. */
export class ServiceRequestBudgetError extends DeviceAccessError {
  constructor() {
    super("invalid_request", SERVICE_REQUEST_BUDGET_TEXT);
  }
}

/** Limit even a misconfigured relay to 60 s of answer margin plus 30 s for admission. */
export const SERVICE_REQUEST_OVERHEAD_MS = 90_000;

/** Validate before reducing the request to the calling tool or route's remaining time. */
export function serviceRequestTimeout(timeoutMs: number, remainingMs = Infinity) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > SERVICE_REQUEST_MAX_MS)
    throw new DeviceAccessError("invalid_request", SERVICE_REQUEST_TIMEOUT_TEXT);
  return Math.min(timeoutMs, remainingMs);
}
