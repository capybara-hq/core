import { IsolatedLaneColdStart } from "./cold-start.js";
import type { RejectionReason } from "./metrics.js";
import { IsolatedRpcError, type IsolatedRpcErrorCode } from "./rpc-frame.js";

/**
 * Closed log fields for a failed call to an isolated extension point: how it ended and after how
 * long. Never a message or any other text: a child's error reaches the kernel only as a closed
 * code, and an in-process error's text is not logged here either.
 */
export interface IsolatedFailureFields {
  /**
   * The isolated call's closed code; `caller_timeout` or `caller_aborted` when the caller's own
   * signal ended the wait first; `other` for anything else.
   */
  code: IsolatedRpcErrorCode | "caller_timeout" | "caller_aborted" | "other";
  /**
   * `lane_cold_start` when the call did not reach a ready lane within its lane start budget
   * ({@link IsolatedLaneColdStart}); the admission's reason for a rejection.
   */
  reason?: "lane_cold_start" | RejectionReason;
  /** Milliseconds from `startedAt` (the caller's start of the call) to now. */
  elapsedMs: number;
}

/**
 * The admission refusals (`IsolatedRejection`, lanes.ts, a host-only `overloaded` error). Read by
 * value against this closed list, not by importing lanes.ts: the services that log these fields
 * sit below the extension host's module graph.
 */
const REJECTIONS = new Set<string>([
  "queue_full",
  "deadline",
  "call_limit",
  "preflight_limit",
  "crash_backoff",
  "callback_budget",
  "callback_limit",
] satisfies RejectionReason[]);

function rejection(error: IsolatedRpcError): RejectionReason | undefined {
  if (error.code !== "overloaded") return undefined;
  const reason: unknown = (error as { reason?: unknown }).reason;
  return typeof reason === "string" && REJECTIONS.has(reason)
    ? (reason as RejectionReason)
    : undefined;
}

/**
 * The fields for `error`. `callerTimedOut`: the caller's own time limit ended the call, whatever
 * error that left behind (an abort turned into `cancelled`, say), so it is `caller_timeout`.
 */
export function isolatedFailureFields(
  error: unknown,
  startedAt: number,
  {
    callerTimedOut = false,
    now = performance.now(),
  }: { callerTimedOut?: boolean; now?: number } = {},
): IsolatedFailureFields {
  const elapsedMs = Math.max(0, Math.round(now - startedAt));
  if (callerTimedOut) return { code: "caller_timeout", elapsedMs };
  if (error instanceof IsolatedLaneColdStart) {
    return { code: error.code, reason: error.reason, elapsedMs };
  }
  if (error instanceof IsolatedRpcError) {
    const reason = rejection(error);
    return { code: error.code, ...(reason && { reason }), elapsedMs };
  }
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return { code: "caller_timeout", elapsedMs };
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return { code: "caller_aborted", elapsedMs };
  }
  return { code: "other", elapsedMs };
}
