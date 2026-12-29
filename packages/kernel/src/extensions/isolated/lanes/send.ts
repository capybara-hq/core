import type { LinkedSignal } from "../../../linked-signal.js";
import { untilAborted } from "../../../until-aborted.js";
import { invocationUsesConfig } from "../child-protocol.js";
import { MODEL_TRANSFERS } from "../codecs/model-transfer.js";
import {
  diagnosticClock,
  isolationChildPauseDiagnostics,
  isolationStageDiagnostics,
  publishStage,
} from "../diagnostics.js";
import { leaseRemainingMs, remainingCallMs } from "../lane-config.js";
import { IsolatedRpcError } from "../rpc.js";
import { CANCELLATION_GRACE_MS, pausedValue, reservedSlot } from "./helpers.js";
import type { BoundInvocation, Lane, LaneSupervisorContext, ModelLaneCall } from "./types.js";

function validateModelDispatch(
  lane: Lane,
  scope: BoundInvocation | undefined,
  model: ModelLaneCall,
  callback: string,
  leased: boolean,
): asserts scope is BoundInvocation {
  if (
    !scope ||
    model.sha512 !== lane.identity.modelSha512 ||
    lane.identity.mode !== scope.mode ||
    lane.identity.orgId !== scope.orgId ||
    !MODEL_TRANSFERS.has(model.method) ||
    callback !== `model-provider.${model.method.slice(6)}` ||
    Boolean(model.stream) !== leased ||
    (!leased && model.method !== "model.embed") ||
    (scope.mode === "deployment" && model.method !== "model.listModels")
  ) {
    throw new IsolatedRpcError("refused");
  }
  // A mismatched role is a local routing fault. Fail before dispatch without
  // classifying it as a refusal from the credential broker.
  if (lane.identity.role !== scope.role) throw new IsolatedRpcError("failed");
}

function invokeDiagnosticFlags(
  scope: BoundInvocation | undefined,
  model: ModelLaneCall | undefined,
) {
  const hasStageSubs = isolationStageDiagnostics.hasSubscribers;
  const hasPauseSubs = isolationChildPauseDiagnostics.hasSubscribers;
  const diagnosticId = scope?.diagnosticCallId;
  // a traced call's way from its serving diagnostic's sendingAt to the RPC call (#2307)
  const stageId = diagnosticId !== undefined && hasStageSubs ? diagnosticId : undefined;
  // A traced plain invocation asks the child for its pauses (diagnostics only, #1519).
  const tracedCall =
    !model && !scope?.deviceWork && diagnosticId !== undefined && hasPauseSubs
      ? diagnosticId
      : undefined;
  // A traced model stream asks the child for its frame coding only (#1519): its terminal frame
  // is the stream's own, so the child's pauses are not wrapped into it.
  const codedStream =
    Boolean(model?.stream) && diagnosticId !== undefined && hasPauseSubs && hasStageSubs;
  return { stageId, tracedCall, codedStream };
}

async function settleDispatchedReply(params: {
  pending: Promise<unknown>;
  lane: Lane;
  scope: BoundInvocation | undefined;
  model: ModelLaneCall | undefined;
  call: LinkedSignal;
  signal: AbortSignal;
}): Promise<unknown> {
  const { pending, lane, scope, model, call, signal } = params;
  if (scope?.deviceWork === "exec" && scope.settleExec) {
    call.follow(lane.ended);
    const reply = await pending;
    signal.throwIfAborted();
    await untilAborted(scope.settleExec(reply, signal), signal);
    return reply;
  }
  if (!model) return pending;
  const reply = await pending;
  await untilAborted(model.confirm(), signal);
  if (signal.aborted || lane.rpc.closed) throw new IsolatedRpcError("closed");
  await model.settle(reply, signal);
  return reply;
}

async function confirmReadGrant(
  scope: BoundInvocation | undefined,
  original: BoundInvocation | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (!scope?.localRead || scope !== original || !scope.confirmLocalReadGrant)
    throw new IsolatedRpcError("refused");
  // Refresh the owner's authority after queue and config waits. The lazy payload
  // builder repeats the synchronous person check immediately after the grant.
  try {
    if (
      !signal.aborted &&
      (await scope.localRead().confirm(signal)) === true &&
      !signal.aborted &&
      (await scope.confirmLocalReadGrant()) === true
    )
      return;
  } catch {
    // Authority diagnostics must not escape a private read.
  }
  throw new IsolatedRpcError("refused");
}

function assertActiveInvocation(
  lane: Lane,
  invocation: string,
  scope: BoundInvocation | undefined,
  signal: AbortSignal,
) {
  if (
    signal.aborted ||
    scope?.authoritySignal?.aborted ||
    lane.invocations.get(invocation) !== scope
  )
    throw new IsolatedRpcError("cancelled");
}

/** Single send point for serving and setup calls, after the invocation is bound to the lane. */
export function runSendInvoke(
  ctx: LaneSupervisorContext,
  lane: Lane,
  callback: string,
  invocation: string,
  args: readonly unknown[] | (() => readonly unknown[]),
  config: unknown,
  call: LinkedSignal,
  deadlineAt: number,
  leased: boolean,
  onDispatch: () => void,
): Promise<unknown> {
  const { signal } = call;
  const localRead =
    callback === "conversation-target.readLocalCommands" ||
    callback === "conversation-target.readLocalGoal";
  const original = localRead ? lane.invocations.get(invocation) : undefined;
  const dispatch = async (configVersion?: string) => {
    if (ctx.isFrozen()) await ctx.waitForDecision(signal, deadlineAt);
    ctx.assertServing();
    ctx.pendingCalls.delete(call);
    ctx.dispatched.add(call);
    remainingCallMs(deadlineAt);
    const scope = lane.invocations.get(invocation);
    const model = scope?.model;
    if (model) {
      validateModelDispatch(lane, scope, model, callback, leased);
      call.follow(lane.ended);
      await untilAborted(model.confirm(), signal);
      if (signal.aborted || lane.invocations.get(invocation) !== scope) {
        throw new IsolatedRpcError("cancelled");
      }
      ctx.assertServing();
    }
    if (localRead) {
      call.follow(lane.ended);
      await untilAborted(confirmReadGrant(scope, original, signal), signal);
      assertActiveInvocation(lane, invocation, scope, signal);
      ctx.assertServing();
    }
    const payload = typeof args === "function" ? args() : args;
    // a leased call's term is at most the unary ceiling; the kernel renews it up to the deadline
    const timeoutMs = remainingCallMs(deadlineAt);
    const lease = leased ? { hardMs: leaseRemainingMs(deadlineAt) } : undefined;
    onDispatch();
    const { stageId, tracedCall, codedStream } = invokeDiagnosticFlags(scope, model);
    const preparing = stageId === undefined ? undefined : diagnosticClock();
    const control = reservedSlot(scope?.deviceWork);
    // The first database connection's lease travels with the request (#1519): issued here,
    // after admission and the grant, bound to this call's signal, so it dies with the call.
    const dbLease = !model && scope ? lane.preissueDbLease(scope) : undefined;
    // Its connection checkout waits travel on its terminal frame, never in a callback of their
    // own: an answer, an error, or the error that acknowledges a cancellation within the grace.
    const pgAcquired = !model && scope ? lane.pgAcquireSink(scope) : undefined;
    publishStage(stageId, "invoke-prepare", preparing);
    const sent = lane.rpc.call(
      model?.stream ? model.method : "invoke",
      {
        callback,
        invocation,
        args: payload,
        ...(configVersion !== undefined && { configVersion }),
        ...((tracedCall !== undefined || codedStream) && { diagnostics: true }),
        ...(dbLease !== undefined && { dbLease }),
        ...(pgAcquired !== undefined && { pgAcquire: true }),
      },
      {
        signal,
        timeoutMs,
        cancelGraceMs: CANCELLATION_GRACE_MS,
        ...(lease && { lease }),
        ...(control && { reservedSlot: control }),
        ...(model?.stream && { stream: model.stream }),
        ...(pgAcquired && { pgAcquire: pgAcquired }),
        // only while a stage subscriber listens, so an untraced call carries nothing (#1519)
        ...(stageId !== undefined && { diagnosticCallId: stageId }),
      },
    );
    const pending =
      tracedCall === undefined ? sent : sent.then((reply) => pausedValue(reply, tracedCall));
    return settleDispatchedReply({ pending, lane, scope, model, call, signal });
  };
  return invocationUsesConfig(callback, ctx.options.manifest.name)
    ? lane.configs.withVersion(
        config,
        signal,
        dispatch,
        deadlineAt,
        // the id is looked up only while a stage subscriber listens (#1519)
        isolationStageDiagnostics.hasSubscribers
          ? lane.invocations.get(invocation)?.diagnosticCallId
          : undefined,
      )
    : dispatch();
}
