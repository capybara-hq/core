import { linkSignals } from "../../../linked-signal.js";
import {
  diagnosticClock,
  type IsolatedRpcFrameDiagnostic,
  isolationRpcFrameDiagnostics,
} from "../diagnostics.js";
import {
  IsolatedRpcError,
  pgAcquireDropped,
  type RpcFrameCodingReport,
  type RpcRequest,
  type RpcTerminal,
  sanitizeChildErrorDetail,
  VERSION,
} from "../rpc-frame.js";
import { type StreamHandler, StreamWriter } from "../rpc-stream.js";
import { createRequestTrace, publishKernelCallbackHop, sealCoding } from "./diagnostics.js";
import {
  type CodingTotals,
  type FrameCoding,
  type FrameReceipt,
  type IsolatedRpcOptions,
  type ReservedRpcSlot,
  type RpcCancelFrame,
  type RpcCreditFrame,
  type RpcErrorFrame,
  type RpcLimits,
  type RpcRenewFrame,
  type RpcTerminalFrame,
  type RpcWriteFn,
  type RpcWriteOrCloseFn,
  safeError,
  type TransferTerm,
  type UploadWait,
} from "./types.js";

export interface IncomingRequestsHost {
  isClosed(): boolean;
  write: RpcWriteFn;
  writeOrClose: RpcWriteOrCloseFn;
}

/** Tracks in-flight incoming RPC requests, deadlines, renewals, writers, and dispatch. */
export class IncomingRequests {
  private readonly incoming = new Map<number, AbortController>();
  private readonly incomingControls = new Set<ReservedRpcSlot>();
  /** The ids of incoming requests counted as waits (`IsolatedRpcOptions.waits`). */
  private readonly waiting = new Set<number>();
  /** The deadline timer of each incoming request (reset by a renewal under `lease: "accept"`). */
  private readonly incomingTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly transferTerms = new Map<number, TransferTerm>();
  private readonly writers = new Map<number, StreamWriter>();
  private accepted?: ReadonlyMap<string, StreamHandler>;
  private lastReceived = 0;

  constructor(
    private readonly limits: RpcLimits,
    private readonly coding: Map<string, CodingTotals>,
    private readonly options: IsolatedRpcOptions,
    private readonly host: IncomingRequestsHost,
  ) {}

  hasAcceptedTransfers(): boolean {
    return this.accepted !== undefined;
  }

  setAcceptedTransfers(streams: ReadonlyMap<string, StreamHandler>): void {
    this.accepted = streams;
  }

  handleCredit(frame: RpcCreditFrame): void {
    if (frame.id > this.lastReceived) throw new IsolatedRpcError("invalid");
    const ctrl = this.incoming.get(frame.id);
    if (!ctrl || ctrl.signal.aborted) return;
    const writer = this.writers.get(frame.id);
    if (!writer) throw new IsolatedRpcError("invalid");
    writer.credit(frame.bytes, frame.events);
  }

  private clearIncomingTimer(id: number): void {
    const timer = this.incomingTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.incomingTimers.delete(id);
    }
    this.transferTerms.delete(id);
  }

  handleCancel(frame: RpcCancelFrame): void {
    if (frame.id > this.lastReceived) throw new IsolatedRpcError("invalid");
    this.clearIncomingTimer(frame.id);
    this.incoming.get(frame.id)?.abort(new IsolatedRpcError(frame.code ?? "cancelled"));
  }

  handleRenew(frame: RpcRenewFrame): void {
    // only a peer that accepts leases honours renewals; any other gets a protocol error
    if (this.options.lease !== "accept" || frame.id > this.lastReceived) {
      throw new IsolatedRpcError("invalid");
    }
    const ctrl = this.incoming.get(frame.id);
    // a renewal racing the call's end is harmless
    if (!ctrl || ctrl.signal.aborted) return;
    const term = this.transferTerms.get(frame.id);
    let duration = frame.timeoutMs;
    if (term) {
      const now = performance.now();
      if (now >= term.expiresAt) {
        this.clearIncomingTimer(frame.id);
        ctrl.abort(new IsolatedRpcError("deadline"));
        return;
      }
      term.expiresAt = Math.min(term.hardAt, now + duration);
      duration = Math.ceil(term.expiresAt - now);
    }
    clearTimeout(this.incomingTimers.get(frame.id));
    this.incomingTimers.set(
      frame.id,
      setTimeout(() => {
        this.clearIncomingTimer(frame.id);
        ctrl.abort(new IsolatedRpcError("deadline"));
      }, duration),
    );
  }

  handleRequest(
    frame: RpcRequest,
    bytes: number,
    received?: FrameReceipt,
    diagnosticCallId?: string,
    coding?: FrameCoding,
  ): void {
    if (frame.id <= this.lastReceived) throw new IsolatedRpcError("invalid");
    this.lastReceived = frame.id;
    const reserved = this.options.reservedCallback?.(frame.method, frame.payload);
    if (this.isOverloaded(frame.method, reserved)) {
      this.host.writeOrClose({ v: VERSION, t: "error", id: frame.id, code: "overloaded" });
      this.options.onOverloaded?.("in_flight", frame.method);
      return;
    }
    const upload = this.options.uploadSignal?.(frame.method, frame.payload);
    const budget = this.options.requestBudget;
    if (budget?.take(bytes, !!upload) === false) {
      if (upload && budget.waitForUpload) {
        void this.dispatch(frame, reserved, received, diagnosticCallId, coding, { bytes, upload });
        return;
      }
      this.host.writeOrClose({ v: VERSION, t: "error", id: frame.id, code: "overloaded" });
      this.options.onOverloaded?.("budget", frame.method);
      return;
    }
    void this.dispatch(frame, reserved, received, diagnosticCallId, coding);
  }

  abortAll(error: IsolatedRpcError): void {
    for (const ctrl of this.incoming.values()) ctrl.abort(error);
    this.incoming.clear();
    for (const timer of this.incomingTimers.values()) clearTimeout(timer);
    this.incomingTimers.clear();
    this.transferTerms.clear();
  }

  private isOverloaded(method: string, reserved: ReservedRpcSlot | undefined): boolean {
    if (reserved) return this.incomingControls.has(reserved);
    if (this.options.waits?.methods.has(method)) {
      return this.waiting.size >= this.options.waits.inFlight;
    }
    return (
      this.incoming.size - this.waiting.size - this.incomingControls.size >= this.limits.inFlight
    );
  }

  private armIncoming(
    frame: RpcRequest,
    reserved: ReservedRpcSlot | undefined,
  ): { ctrl: AbortController; clear: () => void } {
    const ctrl = new AbortController();
    if (frame.hardMs !== undefined) {
      const now = performance.now();
      this.transferTerms.set(frame.id, {
        hardAt: now + frame.hardMs,
        expiresAt: now + frame.timeoutMs,
      });
    }
    this.incomingTimers.set(
      frame.id,
      setTimeout(() => {
        this.clearIncomingTimer(frame.id);
        ctrl.abort(new IsolatedRpcError("deadline"));
      }, frame.timeoutMs),
    );
    // Every terminal frame acknowledges that the handler has exited.
    const clear = () => this.clearIncomingTimer(frame.id);
    this.incoming.set(frame.id, ctrl);
    if (reserved) this.incomingControls.add(reserved);
    else if (this.options.waits?.methods.has(frame.method)) this.waiting.add(frame.id);
    return { ctrl, clear };
  }

  private async dispatch(
    frame: RpcRequest,
    reserved?: ReservedRpcSlot,
    received?: FrameReceipt,
    diagnosticCallId?: string,
    decoded?: FrameCoding,
    wait?: UploadWait,
  ): Promise<void> {
    // a reporting peer's traced request: its totals start with its own decode (#1519)
    const reporting =
      diagnosticCallId !== undefined &&
      decoded !== undefined &&
      this.options.frameCoding?.report === true;
    if (reporting && decoded) {
      this.coding.set(diagnosticCallId, { ms: decoded.endedAt - decoded.startedAt, frames: 1 });
    }
    // the kernel's side of a traced call's brokered callback (#2307, diagnostics only): its
    // chunk's arrival to its decode, its decode to its handler, the handler, and the handler's
    // end to its answer's write; stamped only for a request decoded while stages are listened to
    const kernelHop = !reporting && diagnosticCallId !== undefined ? decoded : undefined;
    const stamped = kernelHop !== undefined || (reporting && decoded?.arrivedAt !== undefined);
    const trace = createRequestTrace(this.options.diagnosticLane, frame, received);
    const { ctrl, clear } = this.armIncoming(frame, reserved);
    // what the handler attaches to the terminal frame, whichever it turns out to be
    const attached: RpcTerminal = {};
    const handleAt = stamped ? diagnosticClock() : undefined;
    let settledAt: number | undefined;
    let terminal: RpcTerminalFrame;
    try {
      if (wait) await this.awaitUploadWait(ctrl, frame.method, wait);
      const result = await this.executeHandler(frame, ctrl, attached, trace, diagnosticCallId);
      terminal = { v: VERSION, t: "reply", id: frame.id, payload: result ?? null };
    } catch (error) {
      terminal = buildTerminalError(frame.id, error, this.options.errorDetail);
    } finally {
      if (trace) trace.settledAt = diagnosticClock();
      if (stamped) settledAt = diagnosticClock();
      // Check both handler outcomes before clear drops the live term. An earlier abort
      // already removed the term and its reason takes precedence below.
      const term = this.transferTerms.get(frame.id);
      if (term && performance.now() >= term.expiresAt) ctrl.abort(new IsolatedRpcError("deadline"));
      clear();
      this.incoming.delete(frame.id);
      if (reserved) this.incomingControls.delete(reserved);
      this.waiting.delete(frame.id);
    }
    const totals = this.takeRequestTotals(
      reporting,
      diagnosticCallId,
      decoded,
      handleAt,
      settledAt,
    );
    const publishHop = (written: boolean) =>
      publishKernelCallbackHop(kernelHop, diagnosticCallId, handleAt, settledAt, written);
    if (this.host.isClosed()) {
      if (trace) isolationRpcFrameDiagnostics.publish(trace);
      publishHop(false);
      return;
    }
    if (ctrl.signal.aborted) {
      terminal = {
        v: VERSION,
        t: "error",
        id: frame.id,
        code: safeError(ctrl.signal.reason, "cancelled").code,
      };
    }
    this.writeTerminalResponse(terminal, attached, totals, trace, diagnosticCallId, publishHop);
  }

  private async awaitUploadWait(
    ctrl: AbortController,
    method: string,
    wait: UploadWait,
  ): Promise<void> {
    // Incoming cancellation, timeout and peer close are already armed. Do not stall
    // reading replies or acquire a serving callback permit until the charge succeeds.
    const life = linkSignals([ctrl.signal, wait.upload]);
    try {
      const budget = this.options.requestBudget;
      if (!budget?.waitForUpload) throw new IsolatedRpcError("overloaded");
      await budget.waitForUpload(wait.bytes, life.signal);
      if (life.signal.aborted) throw new IsolatedRpcError("cancelled");
    } catch (error) {
      if (error instanceof IsolatedRpcError && error.code === "overloaded") {
        this.options.onOverloaded?.("budget", method);
      }
      throw error;
    } finally {
      life.dispose();
    }
  }

  private executeHandler(
    frame: RpcRequest,
    ctrl: AbortController,
    attached: RpcTerminal,
    trace: IsolatedRpcFrameDiagnostic | undefined,
    diagnosticCallId: string | undefined,
  ): unknown {
    const handler = (this.accepted ?? this.options.streams)?.get(frame.method);
    if (handler) {
      return this.executeStreamHandler(frame, ctrl, handler, trace, diagnosticCallId);
    }
    if (!this.options.handle) throw new IsolatedRpcError("refused");
    if (trace) trace.dispatchedAt = diagnosticClock();
    return this.options.handle(frame.method, frame.payload, ctrl.signal, attached);
  }

  private async executeStreamHandler(
    frame: RpcRequest,
    ctrl: AbortController,
    handler: NonNullable<ReturnType<NonNullable<IsolatedRpcOptions["streams"]>["get"]>>,
    trace: IsolatedRpcFrameDiagnostic | undefined,
    diagnosticCallId: string | undefined,
  ): Promise<unknown> {
    const writer = new StreamWriter(ctrl, (payload) =>
      this.host.write(
        { v: VERSION, t: "data", id: frame.id, payload },
        undefined,
        diagnosticCallId,
      ),
    );
    this.writers.set(frame.id, writer);
    if (trace) trace.dispatchedAt = diagnosticClock();
    try {
      await handler(frame.payload, ctrl.signal, writer);
      return writer.finish();
    } finally {
      writer.dispose();
      this.writers.delete(frame.id);
    }
  }

  private takeRequestTotals(
    reporting: boolean,
    diagnosticCallId: string | undefined,
    decoded: FrameCoding | undefined,
    handleAt: number | undefined,
    settledAt: number | undefined,
  ): CodingTotals | undefined {
    if (!reporting || diagnosticCallId === undefined) return undefined;
    const totals = this.coding.get(diagnosticCallId);
    this.coding.delete(diagnosticCallId);
    // the request's own way to its handler's end, on the report (#2307)
    if (
      totals &&
      decoded?.arrivedAt !== undefined &&
      handleAt !== undefined &&
      settledAt !== undefined
    ) {
      totals.request = {
        arrivedAt: decoded.arrivedAt,
        readMs: Math.max(0, decoded.startedAt - decoded.arrivedAt),
        decodeMs: Math.max(0, decoded.endedAt - decoded.startedAt),
        dispatchMs: Math.max(0, handleAt - decoded.endedAt),
        handleMs: Math.max(0, settledAt - handleAt),
      };
    }
    return totals;
  }

  private writeTerminalResponse(
    terminal: RpcTerminalFrame,
    attached: RpcTerminal,
    totals: CodingTotals | undefined,
    trace: IsolatedRpcFrameDiagnostic | undefined,
    diagnosticCallId: string | undefined,
    publishHop: (written: boolean) => void,
  ): void {
    const attempts = buildTerminalAttempts(this.limits.frameBytes, terminal, attached, totals);
    if (attempts) {
      for (const fields of attempts) {
        try {
          this.host.write({ ...terminal, ...fields }, trace, diagnosticCallId);
          if (trace) isolationRpcFrameDiagnostics.publish(trace);
          publishHop(true);
          return;
        } catch {
          // try the smaller frame
        }
      }
    }
    this.host.writeOrClose(terminal, trace, diagnosticCallId);
    if (trace) isolationRpcFrameDiagnostics.publish(trace);
    publishHop(!this.host.isClosed());
  }
}

function buildTerminalError(
  id: number,
  error: unknown,
  errorDetail: IsolatedRpcOptions["errorDetail"],
): RpcErrorFrame {
  const code = safeError(error, "failed").code;
  // a failed initialize is an IsolatedRpcError already: its cause is the child's to describe
  const detail =
    (code === "failed" && !(error instanceof IsolatedRpcError)) || code === "initialization_failed"
      ? sanitizeChildErrorDetail(errorDetail?.(error))
      : undefined;
  return {
    v: VERSION,
    t: "error",
    id,
    code,
    ...(detail !== undefined && { detail }),
  };
}

function buildTerminalAttempts(
  frameBytes: number,
  terminal: RpcTerminalFrame,
  attached: RpcTerminal,
  totals: CodingTotals | undefined,
): (RpcTerminal & { frameCoding?: RpcFrameCodingReport })[] | undefined {
  const { pgAcquire, pgAcquireFailed: failed, pgAcquireDropped: dropped } = attached;
  const waits = !!(pgAcquire?.length || failed?.length || dropped !== undefined);
  // A lost metric must never fail the call. A frame that would not fit with its waits, at
  // the frame limit or under write-buffer pressure (the room left before the peer's write
  // limit), goes without them and counts them as dropped (a few bytes); only if even that
  // does not fit, plain. A traced request's frame coding goes first and is dropped first.
  // an untraced frame without waits allocates nothing here
  let attempts: (RpcTerminal & { frameCoding?: RpcFrameCodingReport })[] | undefined = waits
    ? [
        {
          ...(pgAcquire?.length && { pgAcquire }),
          ...(failed?.length && { pgAcquireFailed: failed }),
          ...(dropped && { pgAcquireDropped: dropped }),
        },
        {
          pgAcquireDropped: pgAcquireDropped(
            (dropped ?? 0) + (pgAcquire?.length ?? 0) + (failed?.length ?? 0),
          ),
        },
      ]
    : undefined;
  const frameCoding = totals && sealCoding(frameBytes, totals, { ...terminal, ...attempts?.[0] });
  if (frameCoding) attempts = [{ ...attempts?.[0], frameCoding }, ...(attempts ?? [])];
  return attempts;
}
