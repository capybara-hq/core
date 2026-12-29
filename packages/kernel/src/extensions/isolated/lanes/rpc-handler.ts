import type { IsolatedCapacity } from "../../../config/capacity-presets.js";
import { linkSignals } from "../../../linked-signal.js";
import { untilAborted } from "../../../until-aborted.js";
import { CallbackRefusal } from "../callback-scheduler.js";
import {
  CHILD_INGRESS_UPDATE,
  childIngressLimits,
  increasedChildIngress,
} from "../child-ingress.js";
import { ISOLATED_DB_LEASE } from "../child-protocol.js";
import {
  callbackDispatched,
  callbackPressure,
  type IsolatedPgAcquireDiagnostic,
  isolationPgAcquireDiagnostics,
  isolationStageDiagnostics,
  publishCallback,
  timeStage,
  traceCallback,
} from "../diagnostics.js";
import { fairnessKey } from "../fair-queue.js";
import type { ServingLaneClass, WorkKind } from "../lane-groups.js";
import type { CallLabels } from "../metrics.js";
import type { PgAcquireReport } from "../pg-acquire-metrics.js";
import { type PgLaneSocket, type PgLease, PgLeaseLimitError } from "../pg-multiplexer.js";
import { REQUEST_BUS_WAIT_METHOD } from "../request-bus.js";
import {
  IsolatedRpcError,
  type IsolatedRpcOptions,
  type IsolatedRpcPeer,
  type ReservedRpcSlot,
  RpcByteChunk,
  type RpcHandler,
} from "../rpc.js";
import { serviceUploadSignal } from "../service-upload.js";
import {
  BINARY_BROKER_METHODS,
  CONTROL_SERVICES_PER_LANE,
  envelope,
  HTTP_WAIT_METHODS,
  handlerStage,
  type InvocationMode,
  type ProcessKind,
  REQUEST_SUBSCRIPTIONS_PER_LANE,
  reservedSlot,
  SERVING_WAIT_METHODS,
  STREAM_READ_METHODS,
} from "./helpers.js";
import {
  type BoundInvocation,
  codecScope,
  type IsolatedLaneOptions,
  type LaneIdentity,
} from "./types.js";

export function buildServingRpcOptions(
  invocations: Map<string, BoundInvocation>,
  slots: Record<WorkKind, number>,
): Pick<
  IsolatedRpcOptions,
  "limits" | "uploadSignal" | "reservedCallback" | "frameCoding" | "waits"
> {
  return {
    limits: { inFlight: slots.unary + slots.stream },
    uploadSignal: (method, payload) => serviceUploadSignal(invocations, method, payload),
    reservedCallback: (method, payload) => {
      if (
        method !== "broker.device.control" ||
        !payload ||
        typeof payload !== "object" ||
        !("invocation" in payload) ||
        typeof payload.invocation !== "string"
      ) {
        return;
      }
      return reservedSlot(invocations.get(payload.invocation)?.deviceWork);
    },
    // diagnostics only (#1519): frames are stamped only while a stage subscriber listens;
    // a callback frame belongs to the traced call its invocation was bound for
    frameCoding: {
      active: () => isolationStageDiagnostics.hasSubscribers,
      request: (payload: unknown) =>
        payload &&
        typeof payload === "object" &&
        "invocation" in payload &&
        typeof payload.invocation === "string"
          ? invocations.get(payload.invocation)?.diagnosticCallId
          : undefined,
    },
    // an HTTP route invocation (a stream slot) waits in at most two calls at a time: one
    // for write credit, one for a socket message; and each call with request bus
    // subscriptions in one for its next event; counted apart from the other requests
    waits: {
      methods: SERVING_WAIT_METHODS,
      inFlight: 2 * slots.stream + REQUEST_SUBSCRIPTIONS_PER_LANE,
    },
  };
}

/**
 * The database lease of `scope`, a live call of this org lane, whether the child asks for it
 * (`db.lease`) or the kernel sends it with the request frame; undefined when it may hold none.
 * The lease carries the kernel-derived principal: borrows waiting for a backend rotate between
 * an org's principals (#1519). Its signal is the bound call's, which follows the grant.
 */
export function buildDbLeaseForScope(
  pgLane: PgLaneSocket | undefined,
  orgId: string | undefined,
  scope: BoundInvocation,
): PgLease | undefined {
  if (
    !pgLane ||
    scope.providerProbe ||
    scope.localRead ||
    orgId === undefined ||
    (scope.orgId !== undefined && scope.orgId !== orgId) ||
    !scope.signal
  ) {
    return undefined;
  }
  return {
    orgId,
    principal: fairnessKey(orgId, scope.admission).principal,
    signal: scope.signal,
    ...(scope.diagnosticCallId !== undefined && {
      diagnosticCallId: scope.diagnosticCallId,
    }),
  };
}

export function createPreissueDbLease(params: {
  declaresTables: boolean | undefined;
  orgId: string | undefined;
  end: AbortSignal;
  invocations: Map<string, BoundInvocation>;
  getPgLane: () => PgLaneSocket | undefined;
}): (scope: BoundInvocation) => string | undefined {
  const { declaresTables, orgId, end, invocations, getPgLane } = params;
  return (scope) => {
    // a device control asks for no lease (the callback refuses it); a model transfer and a
    // revision without tables use no database
    if (
      declaresTables !== true ||
      scope.mode !== "org" ||
      scope.orgId !== orgId ||
      scope.localRead ||
      scope.model ||
      reservedSlot(scope.deviceWork) ||
      end.aborted ||
      invocations.get(scope.id) !== scope
    ) {
      return undefined;
    }
    const pgLane = getPgLane();
    const lease = buildDbLeaseForScope(pgLane, orgId, scope);
    return lease && pgLane?.preissue(lease);
  };
}

export function createPgAcquireSink(params: {
  declaresTables: boolean | undefined;
  mode: InvocationMode | "registration";
  labels: CallLabels;
  nonce: string;
  observer: IsolatedLaneOptions["observer"];
}): (scope: BoundInvocation) => ((report: PgAcquireReport) => void) | undefined {
  const { declaresTables, mode, labels, nonce, observer } = params;
  return (scope) => {
    // a device control and a model transfer use no database, nor does a revision without tables
    if (
      declaresTables !== true ||
      mode !== "org" ||
      scope.mode !== "org" ||
      scope.localRead ||
      scope.model ||
      reservedSlot(scope.deviceWork)
    ) {
      return undefined;
    }
    const call = { ...labels, role: scope.role ?? "none" };
    return ({ samples, failed, dropped }) => {
      observer?.pgAcquireDropped(call, dropped);
      if (samples.length === 0 && failed.length === 0) return;
      if (samples.length > 0) observer?.pgAcquire(call, samples, "ok");
      if (failed.length > 0) observer?.pgAcquire(call, failed, "failed");
      if (isolationPgAcquireDiagnostics.hasSubscribers) {
        isolationPgAcquireDiagnostics.publish({
          laneId: nonce,
          ...(scope.diagnosticCallId !== undefined && { callId: scope.diagnosticCallId }),
          at: performance.timeOrigin + performance.now(),
          samples,
          ...(failed.length > 0 && { failed }),
        } satisfies IsolatedPgAcquireDiagnostic);
      }
    };
  };
}

export function createPrepareIngress(
  rpc: IsolatedRpcPeer,
  ingressClass: ServingLaneClass,
  end: AbortSignal,
  initialBudget: ReturnType<typeof childIngressLimits>,
): (limits: IsolatedCapacity) => Promise<void> | undefined {
  let receiveBudget = initialBudget;
  let updating: Promise<void> | undefined;
  const prepareIngress = (limits: IsolatedCapacity): Promise<void> | undefined => {
    const requested = childIngressLimits(limits, ingressClass);
    const next = increasedChildIngress(receiveBudget, requested);
    if (!next) return;
    // Keep one update in flight. A lane keeps headroom through later decreases in the
    // kernel ledger, and the next increase only replaces the bucket when necessary.
    if (updating) return updating.then(() => prepareIngress(limits));
    updating = rpc
      .call(CHILD_INGRESS_UPDATE, next, { signal: end })
      .then(() => {
        receiveBudget = next;
      })
      .finally(() => {
        updating = undefined;
      });
    return updating;
  };
  return prepareIngress;
}

interface CallbackHandlerParams {
  options: IsolatedLaneOptions;
  identity: LaneIdentity;
  kind: ProcessKind;
  orgId: string | undefined;
  labels: CallLabels;
  end: AbortSignal;
  invocations: Map<string, BoundInvocation>;
  getPgLane: () => PgLaneSocket | undefined;
}

function isValidCallbackEnvelope(
  frame: Record<string, unknown>,
  scope: BoundInvocation | undefined,
  end: AbortSignal,
  binary: RpcByteChunk | undefined,
  method: string,
): scope is BoundInvocation {
  return (
    scope !== undefined &&
    !end.aborted &&
    Object.keys(frame).length === 2 &&
    Object.hasOwn(frame, "invocation") &&
    Object.hasOwn(frame, "args") &&
    Array.isArray(frame.args) &&
    !scope.signal?.aborted &&
    (!binary || BINARY_BROKER_METHODS.has(method))
  );
}

function handleDbLeaseRequest(
  args: unknown[],
  scope: BoundInvocation,
  orgId: string | undefined,
  pgLane: PgLaneSocket | undefined,
): string {
  // Only an org lane has a database socket. The token is good for one connection that
  // serves this invocation, in the lane's org, until the invocation ends.
  const lease = args.length === 0 ? buildDbLeaseForScope(pgLane, orgId, scope) : undefined;
  if (!lease || !pgLane) throw new IsolatedRpcError("refused");
  try {
    // The lease is answered before callback admission, and the child's transactions
    // then wait on the multiplexer socket: no broker permit is held while a borrow waits.
    return pgLane.lease(lease);
  } catch (error) {
    throw new IsolatedRpcError(error instanceof PgLeaseLimitError ? "overloaded" : "closed");
  }
}

function callbackRefusalSource(
  error: unknown,
  kind: ProcessKind,
): Parameters<typeof callbackPressure>[2] {
  if (error instanceof CallbackRefusal) return error.source;
  return kind === "serving" ? "other_refusal" : "control";
}

function isUnboundedWaitCallback(scope: BoundInvocation, method: string): boolean {
  return (
    Boolean(scope.http && HTTP_WAIT_METHODS.has(method)) ||
    method === "broker.net.receive" ||
    method === REQUEST_BUS_WAIT_METHOD
  );
}

function finishServingCallbackAdmission(
  options: IsolatedLaneOptions,
  labels: CallLabels,
  scope: BoundInvocation,
  method: string,
  admitted: { waitedMs: number; release: () => void },
): () => void {
  callbackPressure(options.manifest.name, method, "admitted");
  if (admitted.waitedMs > 0) {
    options.observer?.callbackQueued(
      { ...labels, role: scope.role ?? "none" },
      admitted.waitedMs / 1_000,
    );
  }
  return admitted.release;
}

function admitCallbackService(params: {
  options: IsolatedLaneOptions;
  kind: ProcessKind;
  labels: CallLabels;
  end: AbortSignal;
  control: ReservedRpcSlot | undefined;
  scope: BoundInvocation;
  method: string;
  requestSignal: AbortSignal;
  controlState: { count: number };
}): (() => void) | Promise<() => void> {
  const { options, kind, labels, end, control, scope, method, requestSignal, controlState } =
    params;
  if (control) {
    // RPC already holds this invocation's sole reserved callback until broker exit.
    return () => {};
  }
  if (isUnboundedWaitCallback(scope, method)) {
    // an HTTP route's waits (write credit, socket messages) hold no loop work while
    // they wait, and the exchange allows one of each per invocation, itself bounded by
    // the lane's stream slots; a request bus wait is one per call with subscriptions,
    // bounded by the lane's subscription limit: they do not take the serving callback
    // allowance
    return () => {};
  }
  if (kind === "serving") {
    const { org, principal } = fairnessKey(scope.orgId, scope.admission);
    const pending = options.quota.servingCallback(
      `${org ?? ""}\u0000${principal}`,
      [requestSignal, end, scope.signal],
      scope.deadline,
      { permit: !STREAM_READ_METHODS.has(method) },
    );
    if (pending instanceof Promise) {
      return pending.then((admitted) =>
        finishServingCallbackAdmission(options, labels, scope, method, admitted),
      );
    }
    return finishServingCallbackAdmission(options, labels, scope, method, pending);
  }
  // Setup checks keep their own small allowance when serving work is saturated.
  if (controlState.count >= CONTROL_SERVICES_PER_LANE) {
    throw new IsolatedRpcError("overloaded");
  }
  controlState.count++;
  return () => {
    controlState.count--;
  };
}

function runBrokerCallback(params: {
  options: IsolatedLaneOptions;
  identity: LaneIdentity;
  scope: BoundInvocation;
  method: string;
  frameArgs: unknown[];
  binary: RpcByteChunk | undefined;
  callbackSignal: AbortSignal;
  traced: ReturnType<typeof traceCallback>;
}): Promise<unknown> {
  const { options, identity, scope, method, frameArgs, binary, callbackSignal, traced } = params;
  const handler = traced ? handlerStage(method) : undefined;
  const args = binary ? [...frameArgs, binary.bytes] : frameArgs;
  const run = () =>
    options.broker(
      method,
      args,
      scope,
      callbackSignal,
      scope.codec ? codecScope(identity, scope) : undefined,
    );
  return handler ? timeStage(scope.diagnosticCallId, handler, run) : run();
}

async function executeSpecialCallback(params: {
  options: IsolatedLaneOptions;
  identity: LaneIdentity;
  invocations: Map<string, BoundInvocation>;
  end: AbortSignal;
  scope: BoundInvocation;
  method: string;
  frameArgs: unknown[];
  binary: RpcByteChunk | undefined;
  requestSignal: AbortSignal;
  callbackSignal: AbortSignal;
  traced: ReturnType<typeof traceCallback>;
}): Promise<unknown> {
  const { invocations, end, scope, method, frameArgs, requestSignal, callbackSignal } = params;
  if (method === "broker.dialIn.pull") {
    if (
      scope.role !== "gateway" ||
      !scope.dialInPull ||
      frameArgs.length !== 1 ||
      typeof frameArgs[0] !== "string"
    ) {
      throw new IsolatedRpcError("refused");
    }
    const chunk = await untilAborted(scope.dialInPull(frameArgs[0]), callbackSignal);
    callbackSignal.throwIfAborted();
    return chunk;
  }
  if (method === "broker.model.input") {
    const model = scope.model;
    if (!model || frameArgs.length !== 1) throw new IsolatedRpcError("refused");
    await untilAborted(model.confirm(), callbackSignal);
    if (
      requestSignal.aborted ||
      scope.signal?.aborted ||
      end.aborted ||
      invocations.get(scope.id) !== scope
    ) {
      throw new IsolatedRpcError("cancelled");
    }
    return model.read(frameArgs[0]);
  }
  if (scope.model) {
    await untilAborted(scope.model.confirm(), callbackSignal);
    if (callbackSignal.aborted || invocations.get(scope.id) !== scope) {
      throw new IsolatedRpcError("cancelled");
    }
  }
  return runBrokerCallback(params);
}

function executeAdmittedCallback(params: {
  options: IsolatedLaneOptions;
  identity: LaneIdentity;
  invocations: Map<string, BoundInvocation>;
  end: AbortSignal;
  scope: BoundInvocation;
  method: string;
  frameArgs: unknown[];
  binary: RpcByteChunk | undefined;
  requestSignal: AbortSignal;
  callbackSignal: AbortSignal;
  traced: ReturnType<typeof traceCallback>;
}): Promise<unknown> {
  if (
    params.method === "broker.dialIn.pull" ||
    params.method === "broker.model.input" ||
    params.scope.model
  ) {
    return executeSpecialCallback(params);
  }
  return runBrokerCallback(params);
}

export function createLaneCallbackHandler(params: CallbackHandlerParams): RpcHandler {
  const { options, identity, kind, orgId, labels, end, invocations, getPgLane } = params;
  const controlState = { count: 0 };
  return async (method, payload, requestSignal) => {
    options.profile?.assertFresh();
    const binary = payload instanceof RpcByteChunk ? payload : undefined;
    const frame = envelope(binary?.metadata ?? payload);
    const scope =
      typeof frame.invocation === "string" ? invocations.get(frame.invocation) : undefined;
    // Count fetches before quota admission, including a second one that never gets a permit.
    const evidence = scope ? scope.model?.routeEvidence : undefined;
    evidence?.enter(method, requestSignal);
    if (!isValidCallbackEnvelope(frame, scope, end, binary, method)) {
      throw new IsolatedRpcError("refused");
    }
    if (scope.localRead && (method !== "broker.codec.write" || !binary))
      throw new IsolatedRpcError("refused");
    const control = reservedSlot(scope.deviceWork);
    // A control cannot request generic broker services, leases or credentials.
    if (Boolean(control) !== (method === "broker.device.control")) {
      throw new IsolatedRpcError("refused");
    }
    const frameArgs = frame.args as unknown[];
    if (method === ISOLATED_DB_LEASE) {
      return handleDbLeaseRequest(frameArgs, scope, orgId, getPgLane());
    }
    // Diagnostics only: the frame's arrival, admission and settlement for the load harness.
    const traced = traceCallback(scope.diagnosticCallId, method);
    let releaseService: () => void;
    try {
      const admitted = admitCallbackService({
        options,
        kind,
        labels,
        end,
        control,
        scope,
        method,
        requestSignal,
        controlState,
      });
      releaseService = admitted instanceof Promise ? await admitted : admitted;
    } catch (error) {
      evidence?.invalidate();
      // A callback cancelled while it waited is not a refusal.
      if (!(error instanceof IsolatedRpcError && error.code === "cancelled")) {
        callbackPressure(options.manifest.name, method, callbackRefusalSource(error, kind));
        options.observer?.rejected({ ...labels, role: scope.role ?? "none" }, "callback_limit");
      }
      if (traced) publishCallback(traced, false);
      throw error;
    }
    try {
      // Counted only once admitted, like the RPC layer's refusals.
      options.observer?.callback(scope.orgId, method);
      // The lane and the grant outlive the callback. Handles it returns (net and storage
      // readers) close with the invocation and follow the grant on their own.
      const callback = linkSignals([requestSignal, end, scope.signal]);
      if (traced) callbackDispatched(traced);
      let ok = false;
      try {
        const result = await executeAdmittedCallback({
          options,
          identity,
          invocations,
          end,
          scope,
          method,
          frameArgs,
          binary,
          requestSignal,
          callbackSignal: callback.signal,
          traced,
        });
        ok = true;
        return result;
      } finally {
        if (!ok && method !== "broker.net.fetch" && method !== "broker.net.discard") {
          evidence?.invalidate();
        }
        callback.dispose();
        if (traced) publishCallback(traced, ok);
      }
    } finally {
      releaseService();
    }
  };
}
