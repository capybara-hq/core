import { linkSignals } from "../../../linked-signal.js";
import { LANE_COLD_START_BUDGET_MS } from "../cold-start.js";
import type { LaunchGiveUpReason } from "../metrics.js";
import { IsolatedRpcError } from "../rpc.js";
import { isLaunchLimitRefusal, launchRetryPauseMs, type ProcessLease } from "./helpers.js";
import {
  callsOn,
  type Lane,
  type LaneSupervisorContext,
  type ServingGroup,
  type ServingLane,
} from "./types.js";

/** The lane's pause before its next launch; a stopped lane ends it at once. */
export function pauseForLaunch(ms: number, end: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (end.aborted) {
      resolve();
      return;
    }
    const wait = linkSignals([end]);
    const timer = setTimeout(done, ms);
    timer.unref();
    wait.signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      wait.dispose();
      resolve();
    }
  });
}

async function waitForRetryWindow(
  ctx: LaneSupervisorContext,
  retries: number,
  giveUpAt: number,
  end: AbortSignal,
  giveUp: (reason: LaunchGiveUpReason) => never,
): Promise<void> {
  // Wait for the pause, then for any hold of every start (M4 of 3.1b); another lane may
  // extend the hold meanwhile, so check again after each wait.
  let resumeAt = performance.now() + launchRetryPauseMs(retries);
  for (;;) {
    resumeAt = Math.max(resumeAt, ctx.getBudgetBlockedUntil());
    if (resumeAt >= giveUpAt) giveUp("timeout");
    await pauseForLaunch(resumeAt - performance.now(), end);
    if (end.aborted) giveUp("stopped");
    if (performance.now() >= ctx.getBudgetBlockedUntil()) return;
  }
}

/**
 * Starts a serving lane, and starts it again while the guard refuses its launch at the launch
 * limit (kind `launches`: freed within seconds). One retry per lane is in flight, after
 * {@link launchRetryPauseMs} (exponential with jitter); the calls reserved on the lane keep
 * waiting for the same opening, each within its own deadline and cold start budget
 * (waitForColdLane). A retry also waits out a hold of every start after a node limit refusal
 * (`budgetBlockedUntil`), never starting during it. It gives up when no call is reserved on the
 * lane any more, when the lane is stopped, once {@link LANE_COLD_START_BUDGET_MS} would pass, or
 * when no process lease is free; a capacity limit (`sandboxes`, `budget`) fails at once.
 */
export async function openWithLaunchRetry(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  slot: () => ServingLane,
  lease: ProcessLease,
  end: AbortSignal,
  attempt: (lease: ProcessLease) => Promise<Lane>,
  settle: (retrying: boolean) => void,
): Promise<Lane> {
  const labels = ctx.servingLabels(group.mode, "none", group.orgId);
  const observer = ctx.options.observer;
  const giveUpAt = performance.now() + LANE_COLD_START_BUDGET_MS;
  let attemptLease = lease;
  let retries = 0;
  for (;;) {
    try {
      const lane = await attempt(attemptLease);
      settle(false);
      if (retries > 0) observer?.launchRetry(labels, "started");
      return lane;
    } catch (error) {
      const transient = isLaunchLimitRefusal(error);
      const giveUp = (reason: LaunchGiveUpReason): never => {
        settle(false);
        if (retries > 0) observer?.launchRetry(labels, "gave_up", reason);
        // Calls still waiting see a lane that could not start in time, as a deadline (a codec
        // call: its cold start error), never the guard's transient refusal itself.
        if (transient && reason !== "no_waiters" && reason !== "stopped") {
          throw new IsolatedRpcError("deadline");
        }
        throw error;
      };
      if (!transient) giveUp("limit");
      if (callsOn(slot()) === 0) giveUp("no_waiters");
      if (end.aborted) giveUp("stopped");
      await waitForRetryWindow(ctx, retries, giveUpAt, end, giveUp);
      if (callsOn(slot()) === 0) giveUp("no_waiters");
      const next = ctx.options.quota.process("serving", ctx.laneClass);
      if (!next) return giveUp("no_lease");
      settle(true);
      observer?.launchRetry(labels, "retried");
      retries++;
      attemptLease = next;
    }
  }
}
