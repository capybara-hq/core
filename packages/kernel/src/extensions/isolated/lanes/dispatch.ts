import { randomUUID } from "node:crypto";
import { type LinkedSignal, linkSignals } from "../../../linked-signal.js";
import { deviceControlFor } from "../child-protocol.js";
import type { CodecInvocation } from "../codecs/index.js";
import { IsolatedLaneColdStart, LANE_COLD_START_BUDGET_MS } from "../cold-start.js";
import {
  diagnosticClock,
  type IsolatedServingDiagnostic,
  isolationServingDiagnostics,
  isolationStageDiagnostics,
  publishStage,
  stageStamp,
  timeStage,
} from "../diagnostics.js";
import { ISOLATED_CALL_TIMEOUT_MS, leaseRemainingMs, remainingCallMs } from "../lane-config.js";
import type { CallLabels } from "../metrics.js";
import {
  childErrorDetail,
  IsolatedRpcError,
  MAX_RPC_LEASE_MS,
  type ReservedRpcSlot,
} from "../rpc.js";
import {
  type DeviceExecPin,
  type DeviceWork,
  type QueueDeadline,
  reservedSlot,
  waitForLane,
} from "./helpers.js";
import {
  type BoundInvocation,
  callsOn,
  codecScope,
  type ExecPinBinding,
  type Invocation,
  type Lane,
  type LaneSupervisorContext,
  type ServingLane,
} from "./types.js";

/**
 * The child's own code failed the call and sent its error's sanitized message: the host's warn
 * log gets it (never the caller). Identity callbacks and private local reads never report child text.
 */
export function reportHandlerFailed(
  ctx: LaneSupervisorContext,
  callback: string,
  bound: Invocation | undefined,
  error: unknown,
): void {
  if (!bound || bound.localRead || callback.startsWith("identity-source.")) return;
  const message = childErrorDetail(error);
  if (message === undefined) return;
  try {
    ctx.options.onHandlerFailed?.({
      callback: callback.split(":", 1)[0]?.slice(0, 64) ?? "",
      invocation: bound,
      message,
    });
  } catch {
    // Diagnostics must leave the caller's result intact.
  }
}

export function disposeCleanup(cleanup: Set<() => Promise<unknown> | undefined>): void {
  for (const dispose of cleanup) {
    void Promise.resolve()
      .then(dispose)
      .catch(() => {});
  }
}

export async function runWaitForServingLane(
  ctx: LaneSupervisorContext,
  slot: ServingLane,
  labels: CallLabels,
  deadline: QueueDeadline,
  signal: AbortSignal,
): Promise<Lane> {
  const remaining = deadline.at - performance.now();
  if (remaining <= 0) throw ctx.expired(labels, deadline);
  const expiry = new AbortController();
  const timer = setTimeout(() => expiry.abort(), Math.ceil(remaining));
  timer.unref();
  // The invocation's signal outlives this wait: a linked signal, detached in the finally.
  const wait = linkSignals([signal, expiry.signal]);
  try {
    const lane = await waitForLane(slot.opening, wait.signal);
    if (!signal.aborted && (expiry.signal.aborted || performance.now() >= deadline.at)) {
      throw ctx.expired(labels, deadline);
    }
    if (signal.aborted) throw new IsolatedRpcError("cancelled");
    return lane;
  } catch (error) {
    if (
      error instanceof IsolatedRpcError &&
      error.code === "cancelled" &&
      (expiry.signal.aborted || performance.now() >= deadline.at)
    ) {
      throw ctx.expired(labels, deadline);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    wait.dispose();
  }
}

/**
 * A codec call's wait for its starting lane: up to {@link LANE_COLD_START_BUDGET_MS}, capped by
 * `hardDeadline` (the call's parent deadline). Running out of the budget fails the call and its
 * codec with {@link IsolatedLaneColdStart}; the caller's abort still ends the wait at once.
 * Concurrent calls of the group wait for the same `slot.opening`: admission reserves the slots of
 * a pending lane before it starts another (tryAdmission).
 */
export async function runWaitForColdLane(
  ctx: LaneSupervisorContext,
  slot: ServingLane,
  labels: CallLabels,
  hardDeadline: number,
  signal: AbortSignal,
  codec: CodecInvocation<unknown, unknown>,
): Promise<Lane> {
  // Binds only a codec built without a lane start budget (its cold wait is capped by the parent
  // deadline alone). A codec built with one (every isolated adapter call) arrives with
  // `hardDeadline` at its own budget's end, which started before admission: never later than this.
  const budgetEnd = performance.now() + LANE_COLD_START_BUDGET_MS;
  try {
    return await ctx.waitForServingLane(
      slot,
      labels,
      { at: Math.min(budgetEnd, hardDeadline), caller: true },
      signal,
    );
  } catch (error) {
    // The codec's own lane start budget ran out first (a codec built with one).
    if (codec.signal.reason instanceof IsolatedLaneColdStart) throw codec.signal.reason;
    // The budget ran out, or the lane's own initialize timed out, before the parent deadline.
    if (
      error instanceof IsolatedRpcError &&
      error.code === "deadline" &&
      performance.now() < hardDeadline
    ) {
      const coldStart = new IsolatedLaneColdStart();
      codec.failColdStart(coldStart);
      throw coldStart;
    }
    throw error;
  }
}

function isValidExecPin(
  control: ReservedRpcSlot | undefined,
  parent: ExecPinBinding | undefined,
  scope: Invocation,
): boolean {
  return Boolean(
    control &&
      parent &&
      !parent.signal.aborted &&
      !parent.slot.closing &&
      !parent.slot.lane?.ended.aborted &&
      parent.slot.orgId === scope.orgId &&
      parent.role === scope.role,
  );
}

function isValidDeviceScope(scope: Invocation, control: ReservedRpcSlot | undefined): boolean {
  if (scope.mode !== "org" || scope.model) return false;
  if (control) return !scope.lease && scope.work !== "stream";
  return Boolean(scope.lease) && scope.work === "stream";
}

function validateDeviceWork(
  callback: string,
  scope: Invocation,
  deviceWork: DeviceWork | undefined,
  control: ReservedRpcSlot | undefined,
  parent: ExecPinBinding | undefined,
): void {
  const expectedWork = callback === "device-provider.exec" ? "exec" : deviceControlFor(callback);
  if (deviceWork !== expectedWork) throw new IsolatedRpcError("refused");
  if (deviceWork === "cancel" && !parent) throw new IsolatedRpcError("refused");
  if (scope.execPin !== undefined && !isValidExecPin(control, parent, scope)) {
    throw new IsolatedRpcError("refused");
  }
  if (deviceWork && !isValidDeviceScope(scope, control)) {
    throw new IsolatedRpcError("refused");
  }
}

interface InvokeState {
  serving: ServingLane | undefined;
  lane: Lane | undefined;
  release: (() => void) | undefined;
  diagnostic: Omit<IsolatedServingDiagnostic, "sendingAt" | "laneId"> | undefined;
  bindAt: number | undefined;
  cold: boolean;
  deadlineAt: number;
  issuedPin: DeviceExecPin | undefined;
  releasing: number | undefined;
}

async function acquireInvokeLane(params: {
  ctx: LaneSupervisorContext;
  callback: string;
  scope: Invocation;
  control: ReservedRpcSlot | undefined;
  deviceWork: DeviceWork | undefined;
  parent: ExecPinBinding | undefined;
  labels: CallLabels;
  deadline: QueueDeadline;
  callCap: number;
  callSignal: AbortSignal;
  entryAt: number | undefined;
  state: InvokeState;
}): Promise<Lane> {
  const {
    ctx,
    callback,
    scope,
    control,
    deviceWork,
    parent,
    labels,
    deadline,
    callCap,
    callSignal,
    entryAt,
    state,
  } = params;
  const observer = ctx.options.observer;
  if (scope.mode === "setupCheck") {
    const lane = await ctx.openControl(scope.mode, scope.orgId, callSignal);
    state.lane = lane;
    // A setup check always runs in a process of its own.
    observer?.coldWait(labels);
    state.cold = true;
    return lane;
  }
  const { mode, orgId, role, codec } = scope;
  if (
    (role !== "api" && role !== "worker" && role !== "gateway") ||
    (mode === "org" ? !orgId : orgId !== undefined)
  ) {
    throw new IsolatedRpcError("refused");
  }
  const work = scope.work ?? "unary";
  const queuedAt = performance.now();
  publishStage(scope.diagnosticCallId, "invoke-entry", entryAt);
  const reserved = control
    ? await ctx.admitDeviceControl(
        ctx.getGroup(mode, orgId, role),
        control,
        labels,
        callSignal,
        deadline,
        parent?.slot,
      )
    : await timeStage(scope.diagnosticCallId, "admission", () =>
        ctx.admit(
          mode,
          orgId,
          role,
          work,
          callSignal,
          deadline,
          scope,
          callback.startsWith("device-provider."),
        ),
      );
  state.bindAt = stageStamp(scope.diagnosticCallId);
  const serving = reserved.slot;
  state.serving = serving;
  state.release = reserved.release;
  if (deviceWork) observer?.deviceCapacity?.(deviceWork, "reserve");
  if (reserved.diagnostic && scope.diagnosticCallId) {
    state.diagnostic = {
      ...reserved.diagnostic,
      callId: scope.diagnosticCallId,
      queuedAt: performance.timeOrigin + queuedAt,
    };
  }
  observer?.queued(labels, (performance.now() - queuedAt) / 1_000, reserved.path);
  if (serving.stop.signal.aborted) throw new IsolatedRpcError("refused");
  if (performance.now() >= deadline.at) throw ctx.expired(labels, deadline);
  if (serving.lane) return serving.lane;
  observer?.coldWait(labels);
  state.cold = true;
  if (codec) {
    // The lane start does not count against the method limit: the wait has its own budget,
    // still capped by the parent deadline, and the limit starts once the lane is ready.
    codec.suspendForColdStart();
    state.deadlineAt = Math.min(codec.deadline, callCap);
    const lane = await timeStage(scope.diagnosticCallId, "lane-start", () =>
      runWaitForColdLane(ctx, serving, labels, state.deadlineAt, callSignal, codec),
    );
    state.bindAt = stageStamp(scope.diagnosticCallId);
    return lane;
  }
  const lane = await timeStage(scope.diagnosticCallId, "lane-start", () =>
    ctx.waitForServingLane(serving, labels, deadline, callSignal),
  );
  state.bindAt = stageStamp(scope.diagnosticCallId);
  return lane;
}

function handleInvokeError(params: {
  ctx: LaneSupervisorContext;
  callback: string;
  bound: BoundInvocation | undefined;
  call: LinkedSignal;
  requestedDeadline: number | undefined;
  deadlineAt: number;
  error: unknown;
}): never {
  const { ctx, callback, bound, call, requestedDeadline, deadlineAt, error } = params;
  // before the finally's cleanup: the broker still holds the call's sensitive values
  if (call.signal.reason instanceof IsolatedRpcError) throw call.signal.reason;
  reportHandlerFailed(ctx, callback, bound, error);
  if (requestedDeadline !== undefined && !(error instanceof IsolatedLaneColdStart)) {
    try {
      remainingCallMs(deadlineAt);
    } catch (deadlineError) {
      if (error instanceof IsolatedRpcError && error.code !== "deadline") {
        try {
          ctx.options.onMaskedInvokeError?.(error.code);
        } catch {
          // Diagnostics must preserve the caller's deadline result.
        }
      }
      throw deadlineError;
    }
  }
  throw error;
}

function recordInvokeDispatch(params: {
  ctx: LaneSupervisorContext;
  scope: Invocation;
  labels: CallLabels;
  deviceWork: DeviceWork | undefined;
  invocation: string;
  laneId: string;
  callSignal: AbortSignal;
  state: InvokeState;
}): void {
  const { ctx, scope, labels, deviceWork, invocation, laneId, callSignal, state } = params;
  const observer = ctx.options.observer;
  // up to the boundary of the send path's own stages (sendingAt)
  publishStage(scope.diagnosticCallId, "lane-bind", state.bindAt);
  if (scope.receivedAt !== undefined) {
    observer?.overhead(labels, (performance.now() - scope.receivedAt) / 1000, state.cold);
  }
  if (deviceWork === "exec" && state.serving && scope.role && scope.onExecBound) {
    state.issuedPin = Object.freeze({ invocation });
    ctx.execPins.set(state.issuedPin, {
      slot: state.serving,
      role: scope.role,
      signal: callSignal,
    });
    scope.onExecBound(state.issuedPin);
  }
  if (deviceWork) observer?.deviceCapacity?.(deviceWork, "dispatch");
  observer?.invoked(scope.orgId);
  if (state.diagnostic) {
    isolationServingDiagnostics.publish({
      ...state.diagnostic,
      laneId,
      sendingAt: performance.timeOrigin + performance.now(),
    } satisfies IsolatedServingDiagnostic);
  }
}

async function finalizeInvoke(params: {
  ctx: LaneSupervisorContext;
  scope: Invocation;
  deviceWork: DeviceWork | undefined;
  invocation: string;
  call: LinkedSignal;
  cleanup: Set<() => Promise<unknown> | undefined>;
  state: InvokeState;
}): Promise<void> {
  const { ctx, scope, deviceWork, invocation, call, cleanup, state } = params;
  if (state.issuedPin) ctx.execPins.delete(state.issuedPin);
  ctx.releaseCall(call);
  call.abort();
  state.lane?.invocations.delete(invocation);
  disposeCleanup(cleanup);
  state.release?.();
  if (deviceWork && state.release) ctx.options.observer?.deviceCapacity?.(deviceWork, "release");
  if (state.serving) {
    state.serving.lastUsed = ctx.nextSequence();
    if (callsOn(state.serving) === 0) {
      state.serving.idleSince = performance.now();
      ctx.bookBusy(state.serving);
    }
    ctx.schedule();
  } else if (state.lane) {
    await state.lane.close();
  }
  publishStage(scope.diagnosticCallId, "invoke-release", state.releasing);
}

function applyCodecLaneReady(
  codec: CodecInvocation<unknown, unknown> | undefined,
  call: LinkedSignal,
  callCap: number,
  leased: boolean,
  state: InvokeState,
): void {
  if (!codec) return;
  // The method limit starts at the ready lane, warm or cold (#1519): the kernel's own work
  // and waits before it (preflight, grant check, admission, the lane start) had the lane
  // start budget. Everything the child answers from here on (the ingress update, the config
  // prepare, the invocation) is inside the method limit, so no pre-lane time is banked.
  codec.laneReady();
  state.deadlineAt = Math.min(codec.deadline, callCap);
  if (codec.deadline > state.deadlineAt) {
    call.deadline(leased ? leaseRemainingMs(state.deadlineAt) : remainingCallMs(state.deadlineAt));
  }
}

function computeInvokeDeadlines(
  ctx: LaneSupervisorContext,
  scope: Invocation,
  cutoff: number | undefined,
) {
  const now = performance.now();
  const { codec } = scope;
  // The method deadline starts at the ready lane. The stop cutoff also bounds all queue time.
  const requestedDeadline = codec ? codec.deadline : scope.deadline;
  // a leased invocation: a stream or socket route (3.2b), or a leased codec method (3.2e), whose
  // codec deadline then bounds the lease (the WebFetch call's own deadline for web-fetch)
  const leased = scope.lease !== undefined;
  const callCap =
    cutoff ??
    now +
      (leased ? Math.min(scope.lease?.hardMs ?? 0, MAX_RPC_LEASE_MS) : ISOLATED_CALL_TIMEOUT_MS);
  const initialDeadline = Math.min(requestedDeadline ?? Infinity, callCap);
  if (requestedDeadline !== undefined) remainingCallMs(initialDeadline);
  if (scope.signal?.aborted) throw new IsolatedRpcError("cancelled");
  const labels: CallLabels =
    scope.mode === "setupCheck"
      ? { laneClass: "control", mode: "setupCheck", role: "none", orgId: scope.orgId }
      : ctx.servingLabels(scope.mode, scope.role ?? "none", scope.orgId);
  const queueUntil = now + ctx.limits().maxQueueWaitMs;
  const deadline: QueueDeadline = {
    at: Math.min(queueUntil, initialDeadline),
    caller: initialDeadline <= queueUntil,
  };
  return { requestedDeadline, leased, callCap, initialDeadline, labels, deadline };
}

export async function runInvoke(
  ctx: LaneSupervisorContext,
  callback: string,
  args: readonly unknown[] | (() => readonly unknown[]),
  rawScope: Invocation,
): Promise<unknown> {
  // diagnostics only (#2308): the kernel's own work from the preflight's end to the send
  const entryAt = stageStamp(rawScope.diagnosticCallId);
  publishStage(rawScope.diagnosticCallId, "invoke-scope", rawScope.diagnosticScopeAt, entryAt);
  const deviceWork = rawScope.deviceWork;
  const control = reservedSlot(deviceWork);
  const cutoff = control
    ? Math.min(rawScope.deadline ?? Infinity, performance.now() + 5_000)
    : undefined;
  const scope = deviceWork ? { ...rawScope } : rawScope;
  if (ctx.isFrozen()) {
    await ctx.waitForDecision(scope.signal, cutoff ?? scope.codec?.deadline ?? scope.deadline);
  }
  ctx.assertServing();
  if (ctx.lifetime.aborted || ctx.getExpected() === undefined) {
    throw new IsolatedRpcError("closed");
  }
  const { codec } = scope;
  const parent = scope.execPin ? ctx.execPins.get(scope.execPin) : undefined;
  validateDeviceWork(callback, scope, deviceWork, control, parent);
  const { requestedDeadline, leased, callCap, initialDeadline, labels, deadline } =
    computeInvokeDeadlines(ctx, scope, cutoff);
  const state: InvokeState = {
    serving: undefined,
    lane: undefined,
    release: undefined,
    diagnostic: undefined,
    bindAt: undefined,
    cold: scope.grantChecked === true,
    deadlineAt: initialDeadline,
    issuedPin: undefined,
    releasing: undefined,
  };
  let bound: BoundInvocation | undefined;
  const invocation = scope.codec?.scope.invocation ?? randomUUID();
  const cleanup = new Set<() => Promise<unknown> | undefined>();
  // The lanes, the codec and the grant outlive the call: a linked signal that the finally below
  // aborts, which also detaches it from them (linked-signal.ts).
  const call = linkSignals([ctx.lifetime, scope.codec?.signal, scope.signal]);
  if (deviceWork) call.follow(scope.authoritySignal);
  if (parent) call.follow(parent.signal);
  ctx.pendingCalls.add(call);
  try {
    if (!scope.codec || scope.codec.deadline > state.deadlineAt) {
      call.deadline(
        leased ? leaseRemainingMs(state.deadlineAt) : remainingCallMs(state.deadlineAt),
      );
    }
    const callSignal = call.signal;
    const lane = await acquireInvokeLane({
      ctx,
      callback,
      scope,
      control,
      deviceWork,
      parent,
      labels,
      deadline,
      callCap,
      callSignal,
      entryAt,
      state,
    });
    state.lane = lane;
    applyCodecLaneReady(codec, call, callCap, leased, state);
    const ingressUpdate = !control && lane.prepareIngress(ctx.limits());
    if (ingressUpdate) await waitForLane(ingressUpdate, callSignal);
    remainingCallMs(state.deadlineAt);
    bound = Object.freeze({
      ...scope,
      ...(codec && { deadline: state.deadlineAt }),
      id: invocation,
      signal: callSignal,
      cleanup,
      requestBus: lane.requestBus,
    });
    codec?.bindLane(codecScope(lane.identity, bound));
    lane.invocations.set(invocation, bound);
    const result = await ctx.sendInvoke(
      lane,
      callback,
      invocation,
      args,
      scope.config,
      call,
      state.deadlineAt,
      leased,
      () =>
        recordInvokeDispatch({
          ctx,
          scope,
          labels,
          deviceWork,
          invocation,
          laneId: lane.identity.lane,
          callSignal,
          state,
        }),
    );
    // a traced call's return to the end of its release below (#2307)
    if (scope.diagnosticCallId !== undefined && isolationStageDiagnostics.hasSubscribers) {
      state.releasing = diagnosticClock();
    }
    return result;
  } catch (error) {
    handleInvokeError({
      ctx,
      callback,
      bound,
      call,
      requestedDeadline,
      deadlineAt: state.deadlineAt,
      error,
    });
  } finally {
    await finalizeInvoke({ ctx, scope, deviceWork, invocation, call, cleanup, state });
  }
}
