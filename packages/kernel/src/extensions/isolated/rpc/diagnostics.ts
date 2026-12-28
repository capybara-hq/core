import {
  diagnosticClock,
  type IsolatedChildFrameCodingDiagnostic,
  type IsolatedRpcFrameDiagnostic,
  isolationChildFrameCodingDiagnostics,
  isolationRpcFrameDiagnostics,
  publishStage,
  rpcMethodClass,
} from "../diagnostics.js";
import {
  encodeFrame,
  FRAME_CODING_MAX_FRAMES,
  FRAME_CODING_MAX_MS,
  type RpcCallbackHops,
  type RpcFrame,
  type RpcFrameCodingReport,
  type RpcRequest,
  type RpcRequestHop,
} from "../rpc-frame.js";
import type {
  CallbackHop,
  CodingTotals,
  FrameCoding,
  FrameReceipt,
  RpcFrameCoding,
} from "./types.js";

/** Resolve the traced call id for an outgoing call without reading any clock unless needed. */
export function resolveOutgoingDiagnosticCallId(
  frameCoding: RpcFrameCoding | undefined,
  tracedCall: string | undefined,
  payload: unknown,
): string | undefined {
  if (tracedCall !== undefined) return tracedCall;
  if (!frameCoding?.report || !frameCoding.active()) return undefined;
  return frameCoding.outgoing?.(payload);
}

/** Start callback-hop stamps for a traced unary call (#2307). */
export function createOutgoingHop(
  frameCoding: RpcFrameCoding | undefined,
  coding: ReadonlyMap<string, CodingTotals>,
  diagnosticCallId: string | undefined,
  hasStream: boolean,
): CallbackHop | undefined {
  if (diagnosticCallId === undefined || hasStream) return undefined;
  const tracked =
    frameCoding?.report === true ? coding.has(diagnosticCallId) : frameCoding?.active() === true;
  if (!tracked) return undefined;
  return { callId: diagnosticCallId, enteredAt: diagnosticClock() };
}

/** Resolve the traced call id of an incoming frame (#1519). */
export function resolveIncomingDiagnosticCallId(
  frameCoding: RpcFrameCoding | undefined,
  lookupOutgoingCallId: (id: number) => string | undefined,
  frame: RpcFrame,
  coding: FrameCoding | undefined,
): string | undefined {
  if (!coding) return undefined;
  if (frame.t === "request") return frameCoding?.request(frame.payload);
  if (frame.t === "reply" || frame.t === "error" || frame.t === "data") {
    return lookupOutgoingCallId(frame.id);
  }
  return undefined;
}

/**
 * One frame's encode or decode for a traced call (#1519): a stage on the kernel, a reporting
 * peer's request totals otherwise (only while that request is handled). `record`: a stream
 * record this side wrote, whose first one closes the stream's first-record coding.
 */
export function recordCoding(
  frameCoding: RpcFrameCoding | undefined,
  coding: Map<string, CodingTotals>,
  callId: string | undefined,
  startedAt: number,
  endedAt: number,
  record?: boolean,
): void {
  if (callId === undefined) return;
  if (!frameCoding?.report) {
    publishStage(callId, "frame-coding", startedAt, endedAt);
    return;
  }
  const totals = coding.get(callId);
  if (!totals) return;
  totals.ms += endedAt - startedAt;
  totals.frames++;
  if (record && totals.firstDataMs === undefined) totals.firstDataMs = totals.ms;
}

/** A traced callback got its answer (#2307): its stamps join its request's totals. */
export function recordHop(coding: Map<string, CodingTotals>, hop: CallbackHop): void {
  const totals = coding.get(hop.callId);
  const { enteredAt, encodeAt, encodedAt, writtenAt, arrivedAt, decodeAt, decodedAt } = hop;
  if (
    !totals ||
    encodeAt === undefined ||
    encodedAt === undefined ||
    writtenAt === undefined ||
    arrivedAt === undefined ||
    decodeAt === undefined ||
    decodedAt === undefined
  ) {
    return;
  }
  totals.callbacks ??= { count: 0, preMs: 0, writeMs: 0, waitMs: 0, readMs: 0, resumeMs: 0 };
  const sums = totals.callbacks;
  sums.count++;
  sums.preMs += Math.max(0, encodeAt - enteredAt);
  sums.writeMs += Math.max(0, writtenAt - encodedAt);
  sums.waitMs += Math.max(0, arrivedAt - writtenAt);
  sums.readMs += Math.max(0, decodeAt - arrivedAt);
  sums.resumeMs += Math.max(0, diagnosticClock() - decodedAt);
}

/** Publish the child's side of a traced call's frame coding (#1519). */
export function publishChildCoding(
  frameCoding: RpcFrameCoding | undefined,
  callId: string,
  report: RpcFrameCodingReport,
): void {
  if (frameCoding?.report || !isolationChildFrameCodingDiagnostics.hasSubscribers) return;
  isolationChildFrameCodingDiagnostics.publish({
    callId,
    ms: report.ms,
    frames: report.frames,
    ...(report.firstDataMs !== undefined && { firstDataMs: report.firstDataMs }),
    ...(report.callbacks && { callbacks: report.callbacks }),
    ...(report.request && { request: report.request }),
  } satisfies IsolatedChildFrameCodingDiagnostic);
}

/**
 * A reporting peer's frame coding of a traced request, its terminal frame's own encode
 * included: that frame is encoded once more to time it, since the report rides on it. Undefined
 * when the frame does not encode; the frame then goes without a report.
 */
export function sealCoding(
  frameBytes: number,
  totals: CodingTotals,
  terminal: RpcFrame,
): RpcFrameCodingReport | undefined {
  const at = diagnosticClock();
  try {
    encodeFrame(terminal, frameBytes, frameBytes);
  } catch {
    return undefined;
  }
  const ms = Math.min(totals.ms + diagnosticClock() - at, FRAME_CODING_MAX_MS);
  return {
    ms,
    frames: Math.min(totals.frames + 1, FRAME_CODING_MAX_FRAMES),
    ...(totals.firstDataMs !== undefined && {
      firstDataMs: Math.min(totals.firstDataMs, FRAME_CODING_MAX_MS),
    }),
    ...(totals.callbacks && { callbacks: boundedHops(totals.callbacks) }),
    ...(totals.request && { request: boundedRequest(totals.request) }),
  };
}

/** A reply or stream record for this side's call reached its caller (diagnostics only). */
export function publishReceivedFrame(
  diagnosticLane: string | undefined,
  kind: "reply" | "data",
  id: number,
  received: FrameReceipt,
): void {
  isolationRpcFrameDiagnostics.publish({
    lane: diagnosticLane ?? null,
    kind,
    id,
    method: null,
    ...received,
    dispatchedAt: null,
    settledAt: diagnosticClock(),
    encodedAt: null,
    writtenAt: null,
  } satisfies IsolatedRpcFrameDiagnostic);
}

/** Publish a sent frame diagnostic record (#1519 hardware-derived expectations). */
export function publishSentFrame(
  diagnosticLane: string | undefined,
  frame: RpcFrame,
  bytes: number,
): void {
  if (!isolationRpcFrameDiagnostics.hasSubscribers) return;
  const at = diagnosticClock();
  isolationRpcFrameDiagnostics.publish({
    lane: diagnosticLane ?? null,
    kind: "sent",
    frame: frame.t,
    id: frame.id,
    method: frame.t === "request" ? rpcMethodClass(frame.method) : null,
    bytes,
    receivedAt: at,
    decodedAt: at,
    dispatchedAt: null,
    settledAt: null,
    encodedAt: at,
    writtenAt: at,
  } satisfies IsolatedRpcFrameDiagnostic);
}

/** Build the per-request frame diagnostic record when receipt diagnostics are active. */
export function createRequestTrace(
  diagnosticLane: string | undefined,
  frame: RpcRequest,
  received: FrameReceipt | undefined,
): IsolatedRpcFrameDiagnostic | undefined {
  if (!received) return undefined;
  return {
    lane: diagnosticLane ?? null,
    kind: "request",
    id: frame.id,
    method: rpcMethodClass(frame.method),
    ...received,
    dispatchedAt: null,
    settledAt: null,
    encodedAt: null,
    writtenAt: null,
  };
}

/** Publish kernel-side callback hop stages for a traced incoming request (#2307). */
export function publishKernelCallbackHop(
  kernelHop: FrameCoding | undefined,
  diagnosticCallId: string | undefined,
  handleAt: number | undefined,
  settledAt: number | undefined,
  written: boolean,
): void {
  if (!kernelHop || diagnosticCallId === undefined) return;
  publishStage(diagnosticCallId, "callback-read", kernelHop.arrivedAt, kernelHop.startedAt);
  publishStage(diagnosticCallId, "callback-dispatch", kernelHop.endedAt, handleAt);
  if (handleAt !== undefined) {
    publishStage(diagnosticCallId, "callback-handle", handleAt, settledAt);
  }
  if (written) publishStage(diagnosticCallId, "callback-reply", settledAt);
}

/**
 * The kernel's own traced unary call settled (#2307): its request's write (from the call, its
 * encode included), its reply's chunk arrival to the decode, and the decode to this continuation.
 */
export function publishCallHop(hop: CallbackHop): void {
  const { callId, enteredAt, writtenAt, arrivedAt, decodeAt, decodedAt } = hop;
  if (writtenAt === undefined || arrivedAt === undefined || decodeAt === undefined) return;
  publishStage(callId, "invoke-write", enteredAt, writtenAt);
  publishStage(callId, "reply-read", arrivedAt, decodeAt);
  publishStage(callId, "reply-resume", decodedAt);
}

/** A report's callback sums within the bounds its decode checks. */
function boundedHops(hops: RpcCallbackHops): RpcCallbackHops {
  const ms = (value: number) => Math.min(value, FRAME_CODING_MAX_MS);
  return {
    count: Math.min(hops.count, FRAME_CODING_MAX_FRAMES),
    preMs: ms(hops.preMs),
    writeMs: ms(hops.writeMs),
    waitMs: ms(hops.waitMs),
    readMs: ms(hops.readMs),
    resumeMs: ms(hops.resumeMs),
  };
}

/** A report's request stamps within the bounds its decode checks. */
function boundedRequest(hop: RpcRequestHop): RpcRequestHop {
  const ms = (value: number) => Math.min(value, FRAME_CODING_MAX_MS);
  return {
    arrivedAt: hop.arrivedAt,
    readMs: ms(hop.readMs),
    decodeMs: ms(hop.decodeMs),
    dispatchMs: ms(hop.dispatchMs),
    handleMs: ms(hop.handleMs),
  };
}
