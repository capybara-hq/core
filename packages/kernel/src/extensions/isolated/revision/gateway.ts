import { CANCELLATION_GRACE_MS } from "../lanes.js";
import { IsolatedRpcError } from "../rpc.js";

// Allow three immediate redeliveries for transient queue failures. Sustained faults
// must use the supervisor's exponential backoff to bound socket discovery traffic.
export const MAX_FAILED_GATEWAY_RENEWALS = 3;

// A gateway term fenced because its grant could not be confirmed (not revoked) reopens after a
// fresh admission check, backing off 0.5 s doubling to 8 s (jittered down to half); after this
// many consecutive inconclusive fences the connection ends and the supervisor's backoff takes over.
export const MAX_GATEWAY_GRANT_REOPENS = 5;
const GATEWAY_REOPEN_BASE_MS = 500;
const GATEWAY_REOPEN_MAX_MS = 8_000;

export class GatewaySettleTimeout extends IsolatedRpcError {}

/** The delay before the `attempt`th reopen: at most the doubling bound, at least half of it. */
export function gatewayReopenDelay(attempt: number, random: () => number = Math.random): number {
  const bound = Math.min(GATEWAY_REOPEN_BASE_MS * 2 ** (attempt - 1), GATEWAY_REOPEN_MAX_MS);
  return bound * (0.5 + random() / 2);
}

/** Waits `ms` unless `signal` aborts first; true when the wait completed. */
export function gatewayBackoff(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function settleGateway(pending: Promise<void>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        // Give the lane another 100 ms to retire after the RPC cancellation grace.
        timer = setTimeout(
          () => reject(new GatewaySettleTimeout("deadline")),
          CANCELLATION_GRACE_MS + 100,
        );
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
