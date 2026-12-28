import type { Readable, Writable } from "node:stream";
import { publishStage } from "./diagnostics.js";
import { createRpcBudget } from "./rpc/budget.js";
import { recordCoding, resolveIncomingDiagnosticCallId } from "./rpc/diagnostics.js";
import { IncomingRequests } from "./rpc/incoming.js";
import { OutgoingCalls } from "./rpc/outgoing.js";
import { RpcTransport } from "./rpc/transport.js";
import {
  type CodingTotals,
  DEFAULT_RPC_LIMITS,
  type FrameCoding,
  type FrameReceipt,
  type IsolatedRpcOptions,
  MAX_ISOLATED_RPC_WAITS,
  RPC_LIMIT_CEILINGS,
  type RpcCallOptions,
  type RpcCloseCause,
  type RpcLimits,
  registerTransfers,
} from "./rpc/types.js";
import { IsolatedRpcError, isId, type RpcFrame } from "./rpc-frame.js";
import type { StreamHandler } from "./rpc-stream.js";

export { createRpcBudget, readRpcCredential } from "./rpc/budget.js";
export {
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL,
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE,
  type IsolatedRpcOptions,
  MAX_ISOLATED_RPC_IN_FLIGHT,
  MAX_ISOLATED_RPC_WAITS,
  MAX_RPC_LEASE_MS,
  type ReservedRpcSlot,
  RPC_CREDENTIAL_BYTES,
  type RpcBudget,
  type RpcCallOptions,
  type RpcFrameCoding,
  type RpcHandler,
  type RpcLeaseRole,
  type RpcLimits,
} from "./rpc/types.js";
export {
  childErrorDetail,
  IsolatedRpcError,
  type IsolatedRpcErrorCode,
  RpcByteChunk,
  type RpcTerminal,
  sanitizeChildErrorDetail,
} from "./rpc-frame.js";

/** One authenticated supervisor pipe. The caller owns higher-level identity and method authority. */
export class IsolatedRpcPeer {
  private readonly limits: RpcLimits;
  private readonly transfers = new Map<string, number>();
  /** `frameCoding.report` only: the traced requests being handled, by call (#1519). */
  private readonly coding = new Map<string, CodingTotals>();
  private readonly transport: RpcTransport;
  private readonly outgoing: OutgoingCalls;
  private readonly incoming: IncomingRequests;
  private failure?: IsolatedRpcError;

  constructor(
    input: Readable,
    output: Writable,
    private readonly options: IsolatedRpcOptions = {},
  ) {
    this.limits = { ...DEFAULT_RPC_LIMITS, ...options.limits };
    for (const key of Object.keys(DEFAULT_RPC_LIMITS) as (keyof RpcLimits)[]) {
      if (!isId(this.limits[key]) || this.limits[key] > RPC_LIMIT_CEILINGS[key]) {
        throw new IsolatedRpcError("invalid");
      }
    }
    if (options.transfers) {
      registerTransfers(this.transfers, options.lease, options.transfers, options.streams);
    }
    const waits = options.waits;
    if (waits && (!isId(waits.inFlight) || waits.inFlight > MAX_ISOLATED_RPC_WAITS)) {
      throw new IsolatedRpcError("invalid");
    }
    const budget = options.budget ?? createRpcBudget();
    this.transport = new RpcTransport(
      input,
      output,
      this.limits,
      budget,
      this.transfers,
      this.coding,
      options,
      {
        getFailure: () => this.failure,
        isClosed: () => this.closed,
        receive: (frame, bytes, received, coding) => this.receive(frame, bytes, received, coding),
        terminate: (error, cause) => this.terminate(error, cause),
      },
    );
    this.outgoing = new OutgoingCalls(this.limits, this.transfers, this.coding, options, {
      getFailure: () => this.failure,
      write: (frame, trace, diagnosticCallId, stamps) =>
        this.transport.write(frame, trace, diagnosticCallId, stamps),
      writeOrClose: (frame, trace, diagnosticCallId) =>
        this.transport.writeOrClose(frame, trace, diagnosticCallId),
      terminate: (error, cause) => this.terminate(error, cause),
    });
    this.incoming = new IncomingRequests(this.limits, this.coding, options, {
      isClosed: () => this.closed,
      write: (frame, trace, diagnosticCallId, stamps) =>
        this.transport.write(frame, trace, diagnosticCallId, stamps),
      writeOrClose: (frame, trace, diagnosticCallId) =>
        this.transport.writeOrClose(frame, trace, diagnosticCallId),
    });
    this.transport.attach();
  }

  /** Install trusted child handlers once, after the parent's initialization selects a fixture. */
  acceptTransfers(
    limits: ReadonlyMap<string, number>,
    streams: ReadonlyMap<string, StreamHandler>,
  ) {
    if (
      this.options.lease !== "accept" ||
      this.incoming.hasAcceptedTransfers() ||
      this.options.streams ||
      this.transfers.size
    ) {
      throw new IsolatedRpcError("refused");
    }
    if (!limits.size || limits.size !== streams.size) throw new IsolatedRpcError("invalid");
    registerTransfers(this.transfers, this.options.lease, limits, streams);
    this.incoming.setAcceptedTransfers(new Map(streams));
  }

  get closed(): boolean {
    return this.failure !== undefined;
  }

  call(method: string, payload: unknown, options: RpcCallOptions = {}): Promise<unknown> {
    return this.outgoing.call(method, payload, options);
  }

  close(error = new IsolatedRpcError("closed")): void {
    this.terminate(error, "supervisor");
  }

  private terminate(error: IsolatedRpcError, cause: RpcCloseCause): void {
    if (this.failure) return;
    this.transport.clearReadTimer();
    if (error.code === "refused" || error.code === "draining") {
      this.outgoing.cancelAll(error.code);
    }
    this.failure = error;
    this.transport.dropBody();
    this.outgoing.rejectAll(error);
    this.incoming.abortAll(error);
    this.transport.destroyStreams();
    try {
      void Promise.resolve(this.options.onClose?.(error, cause)).catch(() => {});
    } catch {
      // A failed supervisor notification cannot reopen the closed channel.
    }
  }

  private receive(
    frame: RpcFrame,
    bytes: number,
    received?: FrameReceipt,
    coding?: FrameCoding,
  ): void {
    // Diagnostics only (#1519): a traced call's frame decode, a request by its payload's call,
    // a reply or stream record by the call this side made. A reporting peer starts a traced
    // request's totals with its decode when it dispatches it.
    const diagnosticCallId = resolveIncomingDiagnosticCallId(
      this.options.frameCoding,
      (id) => this.outgoing.getDiagnosticCallId(id),
      frame,
      coding,
    );
    if (coding && frame.t !== "request") {
      recordCoding(
        this.options.frameCoding,
        this.coding,
        diagnosticCallId,
        coding.startedAt,
        coding.endedAt,
      );
    } else if (coding && diagnosticCallId !== undefined && !this.options.frameCoding?.report) {
      publishStage(diagnosticCallId, "frame-coding", coding.startedAt, coding.endedAt);
    }
    switch (frame.t) {
      case "data":
        this.outgoing.handleData(frame, received);
        return;
      case "credit":
        this.incoming.handleCredit(frame);
        return;
      case "request":
        this.incoming.handleRequest(frame, bytes, received, diagnosticCallId, coding);
        return;
      case "cancel":
        this.incoming.handleCancel(frame);
        return;
      case "renew":
        this.incoming.handleRenew(frame);
        return;
      case "reply":
      case "error":
        this.outgoing.handleTerminal(frame, received, coding);
    }
  }
}
