import {
  type CancelReason,
  frameError,
  IsolatedRpcError,
  isId,
  isMethod,
  VERSION,
} from "../rpc-frame.js";
import { StreamReader } from "../rpc-stream.js";
import {
  createOutgoingHop,
  publishCallHop,
  publishChildCoding,
  publishReceivedFrame,
  recordHop,
  resolveOutgoingDiagnosticCallId,
} from "./diagnostics.js";
import {
  type CallbackHop,
  type CodingTotals,
  cancellationCode,
  type FrameCoding,
  type FrameReceipt,
  type IsolatedRpcOptions,
  MAX_RPC_LEASE_MS,
  type PendingCall,
  type ReservedRpcSlot,
  type RpcCallOptions,
  type RpcCloseCause,
  type RpcDataFrame,
  type RpcLimits,
  type RpcTerminalFrame,
  type RpcWriteFn,
  type RpcWriteOrCloseFn,
  safeError,
} from "./types.js";

export interface OutgoingCallsHost {
  getFailure(): IsolatedRpcError | undefined;
  write: RpcWriteFn;
  writeOrClose: RpcWriteOrCloseFn;
  terminate(error: IsolatedRpcError, cause: RpcCloseCause): void;
}

/** Tracks in-flight outgoing RPC calls, lease renewals, cancellations, and stream readers. */
export class OutgoingCalls {
  private readonly outgoing = new Map<number, PendingCall>();
  private readonly outgoingControls = new Set<ReservedRpcSlot>();
  private lastSent = 0;

  constructor(
    private readonly limits: RpcLimits,
    private readonly transfers: ReadonlyMap<string, number>,
    private readonly coding: Map<string, CodingTotals>,
    private readonly options: IsolatedRpcOptions,
    private readonly host: OutgoingCallsHost,
  ) {}

  getDiagnosticCallId(id: number): string | undefined {
    return this.outgoing.get(id)?.diagnosticCallId;
  }

  call(method: string, payload: unknown, callOptions: RpcCallOptions = {}): Promise<unknown> {
    try {
      const failure = this.host.getFailure();
      if (failure) throw failure;
      const {
        stream,
        signal,
        reservedSlot,
        timeoutMs = this.limits.timeoutMs,
        cancelGraceMs,
        lease,
        pgAcquire,
        diagnosticCallId: tracedCall,
      } = callOptions;
      // the child's callbacks name their invocation; only a traced one's totals take the stamps
      const diagnosticCallId = resolveOutgoingDiagnosticCallId(
        this.options.frameCoding,
        tracedCall,
        payload,
      );
      if (signal?.aborted) throw new IsolatedRpcError(cancellationCode(signal.reason));
      // a reporting peer's unary callback of a request it traces, or the kernel's own traced unary
      // call: where its time goes (#2307, diagnostics only; the clock is read only for such a call)
      const reporting = this.options.frameCoding?.report === true;
      const hop = createOutgoingHop(
        this.options.frameCoding,
        this.coding,
        diagnosticCallId,
        !!stream,
      );
      const transfer = this.transfers.get(method);
      this.validateCall(method, timeoutMs, transfer, stream !== undefined, cancelGraceMs, lease);
      this.checkCapacity(reservedSlot);
      const id = ++this.lastSent;
      if (!isId(id)) throw new IsolatedRpcError("overloaded");
      const answer = this.sendCall({
        id,
        method,
        payload,
        timeoutMs,
        transfer,
        stream,
        signal,
        reservedSlot,
        cancelGraceMs,
        lease,
        pgAcquire,
        diagnosticCallId,
        hop,
      });
      // the caller's continuation closes a traced call's stamps (#2307): its resume
      return hop
        ? answer.then((value) => {
            if (reporting) recordHop(this.coding, hop);
            else publishCallHop(hop);
            return value;
          })
        : answer;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  handleData(frame: RpcDataFrame, received?: FrameReceipt): void {
    if (frame.id > this.lastSent) throw new IsolatedRpcError("invalid");
    const pending = this.outgoing.get(frame.id);
    if (!pending || pending.cancellation) return;
    if (!pending.reader) throw new IsolatedRpcError("invalid");
    pending.reader.data(frame.payload);
    if (received) publishReceivedFrame(this.options.diagnosticLane, "data", frame.id, received);
  }

  handleTerminal(frame: RpcTerminalFrame, received?: FrameReceipt, coding?: FrameCoding): void {
    if (frame.id > this.lastSent) throw new IsolatedRpcError("invalid");
    const live = this.outgoing.get(frame.id);
    if (live?.replied) throw new IsolatedRpcError("invalid");
    recordTerminalDiagnostics(this.options, live, frame, coding);
    if (frame.t === "reply" && live?.reader && !live.cancellation) {
      live.replied = true;
      live.reader.finish(frame.payload);
      if (received) publishReceivedFrame(this.options.diagnosticLane, "reply", frame.id, received);
      return;
    }
    // A terminal frame already acknowledges handler exit. Do not send a new cancellation
    // or start grace on a late error. Preserve a cancellation recorded before the frame.
    const pending = this.takeOutgoing(frame.id);
    if (pending) this.settlePending(pending, frame);
    if (received && pending) {
      publishReceivedFrame(this.options.diagnosticLane, "reply", frame.id, received);
    }
  }

  cancelAll(code: CancelReason): void {
    for (const id of this.outgoing.keys()) this.cancelOutgoing(id, code);
  }

  rejectAll(error: IsolatedRpcError): void {
    for (const pending of this.outgoing.values()) {
      pending.cleanup();
      pending.reject(pending.cancellation ?? error);
    }
    this.outgoing.clear();
  }

  private validateCall(
    method: string,
    timeoutMs: number,
    transfer: number | undefined,
    hasStream: boolean,
    cancelGraceMs: number | undefined,
    lease: { hardMs: number } | undefined,
  ): void {
    if (!isMethod(method) || !isId(timeoutMs) || timeoutMs > (transfer ?? this.limits.timeoutMs)) {
      throw new IsolatedRpcError("invalid");
    }
    if (transfer !== undefined && (!hasStream || !lease || lease.hardMs > transfer)) {
      throw new IsolatedRpcError("invalid");
    }
    if (
      cancelGraceMs !== undefined &&
      (!isId(cancelGraceMs) || cancelGraceMs > this.limits.timeoutMs)
    ) {
      throw new IsolatedRpcError("invalid");
    }
    if (
      lease !== undefined &&
      (this.options.lease !== "grant" || !isId(lease.hardMs) || lease.hardMs > MAX_RPC_LEASE_MS)
    ) {
      throw new IsolatedRpcError("invalid");
    }
  }

  private checkCapacity(reservedSlot: ReservedRpcSlot | undefined): void {
    const overloaded =
      reservedSlot !== undefined
        ? !this.options.reservedCallback || this.outgoingControls.has(reservedSlot)
        : this.outgoing.size - this.outgoingControls.size >= this.limits.inFlight;
    if (overloaded) throw new IsolatedRpcError("overloaded");
  }

  private sendCall(params: {
    id: number;
    method: string;
    payload: unknown;
    timeoutMs: number;
    transfer: number | undefined;
    stream: RpcCallOptions["stream"];
    signal: AbortSignal | undefined;
    reservedSlot: ReservedRpcSlot | undefined;
    cancelGraceMs: number | undefined;
    lease: { hardMs: number } | undefined;
    pgAcquire: RpcCallOptions["pgAcquire"];
    diagnosticCallId: string | undefined;
    hop: CallbackHop | undefined;
  }): Promise<unknown> {
    const {
      id,
      method,
      payload,
      timeoutMs,
      transfer,
      stream,
      signal,
      reservedSlot,
      cancelGraceMs,
      lease,
      pgAcquire,
      diagnosticCallId,
      hop,
    } = params;
    // a lease's first term never passes its hard limit
    const term = lease ? Math.min(timeoutMs, lease.hardMs) : timeoutMs;
    // the monotonic clock: a wall clock change neither lengthens nor shortens a lease
    const startedAt = performance.now();
    const hardAt = lease ? startedAt + lease.hardMs : undefined;
    let expiresAt = startedAt + term;
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () =>
        this.cancelOutgoing(id, cancellationCode(signal?.reason), cancelGraceMs);
      const expire = () => this.cancelOutgoing(id, "deadline", cancelGraceMs);
      // A buffered read or a promise continuation can beat an overdue timeout callback.
      const currentTerm = (now = performance.now()) => {
        if (now < expiresAt) return true;
        expire();
        return false;
      };
      let timer = setTimeout(expire, term);
      let renewal: ReturnType<typeof setTimeout> | undefined;
      // A long first term renews with half a unary term left. Subsequent renewals run at
      // half-term intervals until the last one reaches the hard limit.
      const renewable = Math.min(term, this.limits.timeoutMs);
      const renew = (current: number) => {
        renewal = setTimeout(
          () => {
            if (!this.outgoing.has(id) || hardAt === undefined) return;
            const now = performance.now();
            if (stream && !currentTerm(now)) return;
            const next = Math.min(renewable, Math.floor(hardAt - now));
            if (next < 1) return;
            expiresAt = Math.min(now + next, hardAt);
            clearTimeout(timer);
            timer = setTimeout(expire, next);
            this.host.writeOrClose({ v: VERSION, t: "renew", id, timeoutMs: next });
            if (next === renewable) renew(next);
          },
          Math.max(1, current - Math.ceil(renewable / 2)),
        );
      };
      const pending: PendingCall = {
        ...(transfer !== undefined && { transferExpired: () => performance.now() >= expiresAt }),
        ...(pgAcquire && { pgAcquire }),
        ...(diagnosticCallId !== undefined && { diagnosticCallId }),
        ...(hop && { hop }),
        resolve,
        reject,
        cleanup: () => {
          if (reservedSlot) this.outgoingControls.delete(reservedSlot);
          pending.reader?.dispose();
          clearTimeout(timer);
          clearTimeout(renewal);
          clearTimeout(pending.graceTimer);
          signal?.removeEventListener("abort", onAbort);
        },
      };
      if (stream) {
        try {
          pending.reader = new StreamReader(
            stream,
            currentTerm,
            (bytes, events) =>
              this.host.writeOrClose({ v: VERSION, t: "credit", id, bytes, events }),
            (value) => this.takeOutgoing(id)?.resolve(value),
            () => this.cancelOutgoing(id, "invalid", cancelGraceMs),
          );
        } catch (error) {
          pending.cleanup();
          throw error;
        }
      }
      if (reservedSlot) this.outgoingControls.add(reservedSlot);
      this.outgoing.set(id, pending);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.host.write(
          {
            v: VERSION,
            t: "request",
            id,
            method,
            payload: payload ?? null,
            timeoutMs: term,
            ...(transfer !== undefined && lease && { hardMs: lease.hardMs }),
          },
          undefined,
          diagnosticCallId,
          hop,
        );
        if (lease && term < lease.hardMs) renew(term);
      } catch (error) {
        this.takeOutgoing(id)?.reject(safeError(error, "invalid"));
      }
    });
  }

  private settlePending(pending: PendingCall, frame: RpcTerminalFrame): void {
    if (pending.cancellation) {
      pending.reject(pending.cancellation);
    } else if (pending.transferExpired?.()) {
      pending.reject(new IsolatedRpcError("deadline"));
    } else if (frame.t === "reply") {
      pending.resolve(frame.payload);
    } else {
      pending.reject(
        this.options.acceptErrorDetail ? frameError(frame) : new IsolatedRpcError(frame.code),
      );
    }
  }

  private takeOutgoing(id: number): PendingCall | undefined {
    const pending = this.outgoing.get(id);
    if (pending) {
      this.outgoing.delete(id);
      pending.cleanup();
    }
    return pending;
  }

  private cancelOutgoing(id: number, code: CancelReason, graceMs?: number): void {
    const pending = this.outgoing.get(id);
    if (!pending || pending.cancellation) return;
    const cancellation = new IsolatedRpcError(code);
    if (graceMs === undefined || pending.replied) {
      this.takeOutgoing(id);
      pending.reject(cancellation);
    } else {
      pending.cancellation = cancellation;
      pending.cleanup();
      pending.graceTimer = setTimeout(
        () => this.host.terminate(new IsolatedRpcError("closed"), "grace"),
        graceMs,
      );
      pending.graceTimer.unref();
    }
    if (!pending.replied) this.host.writeOrClose({ v: VERSION, t: "cancel", id, code });
  }
}

function recordTerminalDiagnostics(
  options: IsolatedRpcOptions,
  live: PendingCall | undefined,
  frame: RpcTerminalFrame,
  coding: FrameCoding | undefined,
): void {
  // a reporting peer's traced callback: its answer's arrival and decode (#2307)
  if (live?.hop && coding && frame.t === "reply") {
    if (coding.arrivedAt !== undefined) live.hop.arrivedAt = coding.arrivedAt;
    live.hop.decodeAt = coding.startedAt;
    live.hop.decodedAt = coding.endedAt;
  }
  // the child's side of a traced call's frame coding (#1519): published before the call
  // settles; one the kernel did not trace is dropped
  if (frame.frameCoding && live?.diagnosticCallId !== undefined) {
    publishChildCoding(options.frameCoding, live.diagnosticCallId, frame.frameCoding);
  }
  deliverPgAcquireMetrics(live, frame);
}

function deliverPgAcquireMetrics(live: PendingCall | undefined, frame: RpcTerminalFrame): void {
  if (
    !live ||
    (!frame.pgAcquire && !frame.pgAcquireFailed && frame.pgAcquireDropped === undefined)
  ) {
    return;
  }
  if (!live.pgAcquire) throw new IsolatedRpcError("invalid");
  try {
    live.pgAcquire({
      samples: frame.pgAcquire ?? [],
      failed: frame.pgAcquireFailed ?? [],
      dropped: frame.pgAcquireDropped ?? 0,
    });
  } catch {
    // metrics must leave the call's outcome intact
  }
}
