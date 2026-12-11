import { IsolatedRpcError } from "./rpc-frame.js";

/**
 * How long an isolated call may wait for its lane to start (after a deploy or an idle reap) before
 * it fails with {@link IsolatedLaneColdStart}. The wait does not count against the method's own
 * budget (`maxTimeoutMs`): once the lane is ready, the codec deadline is re-based on that moment
 * (lanes.ts). Lane starts reach the 5 s bucket at p95 on a CI runner (isolation-load's
 * `lane_start_seconds`).
 */
export const LANE_COLD_START_BUDGET_MS = 10_000;

/**
 * Marks an extension point implementation the kernel built for an isolated extension
 * (isolated/revision.ts): its calls may first wait for a lane to start. Kernel-only: an
 * in-process extension cannot reach this symbol.
 */
export const isolatedPointImpl = Symbol("isolatedPointImpl");

/**
 * A caller's time limit for one call to `impl`: `timeoutMs` (the SDK contract) for an in-process
 * implementation; for an isolated one, `timeoutMs` plus {@link LANE_COLD_START_BUDGET_MS}, the
 * room its lane may need to start. The isolated call itself still limits the extension's work to
 * the method's `maxTimeoutMs` once its lane is ready.
 */
export function isolatedCallBudget(impl: unknown, timeoutMs: number): number {
  const isolated = typeof impl === "object" && impl !== null && isolatedPointImpl in impl;
  return isolated ? timeoutMs + LANE_COLD_START_BUDGET_MS : timeoutMs;
}

/**
 * The lane of an isolated call did not start within {@link LANE_COLD_START_BUDGET_MS}. Host-only:
 * thrown by kernel code, never decoded from a child's frame (its code is a plain `deadline`, so
 * callers that only read `code` see a deadline). Callers that log it tell it from the extension's
 * own timeout by `instanceof` or {@link IsolatedLaneColdStart.reason}.
 */
export class IsolatedLaneColdStart extends IsolatedRpcError {
  declare readonly reason: "lane_cold_start";

  constructor() {
    super("deadline");
    this.name = "IsolatedLaneColdStart";
    // Not enumerable, as IsolatedRejection: the error still compares equal to a plain `deadline`.
    Object.defineProperty(this, "reason", { value: "lane_cold_start" });
  }
}
