import { randomUUID } from "node:crypto";
import { linkSignals } from "../../../linked-signal.js";
import { LANE_COLD_START_BUDGET_MS } from "../cold-start.js";
import { ISOLATED_CALL_TIMEOUT_MS, remainingCallMs } from "../lane-config.js";
import { IsolatedRpcError } from "../rpc.js";
import { disposeCleanup, reportHandlerFailed } from "./dispatch.js";
import { type QueueDeadline, waitForLane } from "./helpers.js";
import {
  type BoundInvocation,
  codecScope,
  type Invocation,
  type IsolatedSessionLease,
  type Lane,
  type LaneSupervisorContext,
  type ServingReservation,
} from "./types.js";

/**
 * Admits a session lease on a serving lane of `scope`'s org (plan task 3.2d): the same admission
 * as a unary call, waiting for a cold lane within {@link LANE_COLD_START_BUDGET_MS}, but the
 * reserved slot is kept until the lease ends instead of when one call settles.
 */
export async function runLeaseSession(
  ctx: LaneSupervisorContext,
  scope: Invocation,
): Promise<IsolatedSessionLease> {
  if (ctx.isFrozen()) {
    await ctx.waitForDecision(scope.signal, scope.codec?.deadline ?? scope.deadline);
  }
  ctx.assertServing();
  if (ctx.lifetime.aborted || ctx.getExpected() === undefined) {
    throw new IsolatedRpcError("closed");
  }
  const { mode, orgId, role } = scope;
  if (
    mode !== "org" ||
    !orgId ||
    (role !== "api" && role !== "worker" && role !== "gateway") ||
    scope.codec !== undefined ||
    scope.deviceWork !== undefined
  ) {
    throw new IsolatedRpcError("refused");
  }
  if (scope.signal?.aborted) throw new IsolatedRpcError("cancelled");
  const now = performance.now();
  // never longer than one call may last, and never past the parent operation's deadline
  const deadlineAt = Math.min(scope.deadline ?? Infinity, now + ISOLATED_CALL_TIMEOUT_MS);
  remainingCallMs(deadlineAt);
  const labels = ctx.servingLabels(mode, role, orgId);
  const queueUntil = now + ctx.limits().maxQueueWaitMs;
  const deadline: QueueDeadline = {
    at: Math.min(queueUntil, deadlineAt),
    caller: deadlineAt <= queueUntil,
  };
  const wait = linkSignals([ctx.lifetime, scope.signal]);
  ctx.pendingCalls.add(wait);
  let reserved: ServingReservation | undefined;
  let lane: Lane | undefined;
  try {
    reserved = await ctx.admit(mode, orgId, role, "unary", wait.signal, deadline, scope);
    const serving = reserved.slot;
    if (serving.stop.signal.aborted) throw new IsolatedRpcError("refused");
    lane =
      serving.lane ??
      (await ctx.waitForServingLane(
        serving,
        labels,
        {
          at: Math.min(performance.now() + LANE_COLD_START_BUDGET_MS, deadlineAt),
          caller: true,
        },
        wait.signal,
      ));
    remainingCallMs(deadlineAt);
    ctx.assertServing();
    if (lane.ended.aborted || serving.stop.signal.aborted) throw new IsolatedRpcError("closed");
  } catch (error) {
    if (reserved) ctx.endReservation(reserved);
    if (wait.signal.reason instanceof IsolatedRpcError && wait.signal.reason.code === "draining") {
      throw wait.signal.reason;
    }
    throw error;
  } finally {
    ctx.pendingCalls.delete(wait);
    wait.dispose();
  }
  const held = reserved;
  // The lease ends with its lane (stopped, dead, revoked), with the lanes, or at its deadline.
  const life = linkSignals([ctx.lifetime, held.slot.stop.signal, lane.ended]);
  life.deadline(Math.max(1, Math.ceil(deadlineAt - performance.now())));
  let released = false;
  const end = () => {
    if (released) return;
    released = true;
    ctx.releaseCall(life);
    life.abort(new IsolatedRpcError("closed"));
    ctx.endReservation(held);
  };
  life.signal.addEventListener("abort", end, { once: true });
  const lease: IsolatedSessionLease = Object.freeze({
    orgId,
    signal: life.signal,
    deadline: deadlineAt,
    release: end,
  });
  ctx.pinned.set(lease, lane);
  ctx.dispatched.add(life);
  if (life.signal.aborted) end();
  return lease;
}

function resolvePinnedLane(
  ctx: LaneSupervisorContext,
  lease: IsolatedSessionLease,
  callback: string,
  scope: Invocation,
): Lane {
  if (scope.deviceWork || callback.startsWith("device-provider.")) {
    throw new IsolatedRpcError("refused");
  }
  const lane = ctx.pinned.get(lease);
  if (!lane || lease.signal.aborted || ctx.lifetime.aborted || lane.ended.aborted) {
    throw new IsolatedRpcError("closed");
  }
  if (scope.mode !== "org" || scope.orgId !== lease.orgId) {
    throw new IsolatedRpcError("refused");
  }
  if (scope.signal?.aborted) throw new IsolatedRpcError("cancelled");
  return lane;
}

/**
 * One invocation on the lane a session lease pins (plan task 3.2d): bound, sent and cleaned up
 * like `invoke`'s, without a new reservation (the lease holds the slot). Fails `closed` when
 * the lease has ended or ends during the call: a session never moves to another lane.
 */
export async function runInvokeOn(
  ctx: LaneSupervisorContext,
  lease: IsolatedSessionLease,
  callback: string,
  args: readonly unknown[] | (() => readonly unknown[]),
  scope: Invocation,
): Promise<unknown> {
  if (ctx.isFrozen()) {
    await ctx.waitForDecision(scope.signal, scope.codec?.deadline ?? scope.deadline);
  }
  ctx.assertServing();
  const lane = resolvePinnedLane(ctx, lease, callback, scope);
  const { codec } = scope;
  // the pinned lane is ready (the lease holds it): the method limit starts now, not the lane
  // start budget the adapter's codec was built with (#1839)
  codec?.laneReady();
  const now = performance.now();
  const deadlineAt = Math.min(
    (codec ? codec.deadline : scope.deadline) ?? Infinity,
    now + ISOLATED_CALL_TIMEOUT_MS,
    lease.deadline,
  );
  const invocation = codec?.scope.invocation ?? randomUUID();
  const cleanup = new Set<() => Promise<unknown> | undefined>();
  let bound: BoundInvocation | undefined;
  const call = linkSignals([ctx.lifetime, codec?.signal, scope.signal, lease.signal]);
  ctx.pendingCalls.add(call);
  try {
    call.deadline(remainingCallMs(deadlineAt));
    const ingressUpdate = lane.prepareIngress(ctx.limits());
    if (ingressUpdate) await waitForLane(ingressUpdate, call.signal);
    remainingCallMs(deadlineAt);
    bound = Object.freeze({
      ...scope,
      ...(codec && { deadline: deadlineAt }),
      id: invocation,
      signal: call.signal,
      cleanup,
      requestBus: lane.requestBus,
    });
    codec?.bindLane(codecScope(lane.identity, bound));
    lane.invocations.set(invocation, bound);
    return await ctx.sendInvoke(
      lane,
      callback,
      invocation,
      args,
      scope.config,
      call,
      deadlineAt,
      // a session call is unary (at most the call ceiling): never a leased call (3.2b)
      false,
      () => ctx.options.observer?.invoked(scope.orgId),
    );
  } catch (error) {
    if (call.signal.reason instanceof IsolatedRpcError) throw call.signal.reason;
    reportHandlerFailed(ctx, callback, bound, error);
    // the session's lane is gone (stopped, dead, revoked) or its lease was released: `closed`;
    // a lease that ran out is the parent operation's deadline
    if (lane.ended.reason instanceof IsolatedRpcError) throw lane.ended.reason;
    if (lane.ended.aborted) throw new IsolatedRpcError("closed");
    if (lease.signal.aborted) {
      throw new IsolatedRpcError(performance.now() >= lease.deadline ? "deadline" : "closed");
    }
    throw error;
  } finally {
    ctx.releaseCall(call);
    call.abort();
    lane.invocations.delete(invocation);
    disposeCleanup(cleanup);
  }
}
