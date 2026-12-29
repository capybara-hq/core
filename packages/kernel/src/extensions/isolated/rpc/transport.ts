import type { Readable, Writable } from "node:stream";
import {
  diagnosticClock,
  type IsolatedRpcFrameDiagnostic,
  isolationRpcFrameDiagnostics,
} from "../diagnostics.js";
import {
  decodeFrame,
  encodeFrame,
  HEADER_BYTES,
  IsolatedRpcError,
  type RpcFrame,
  readFrameHeader,
} from "../rpc-frame.js";
import { publishSentFrame, recordCoding } from "./diagnostics.js";
import {
  type CodingTotals,
  type FrameCoding,
  type FrameReceipt,
  type IsolatedRpcOptions,
  type RpcBudget,
  type RpcCloseCause,
  type RpcLimits,
  safeError,
  type WriteStamps,
} from "./types.js";

export interface RpcTransportHost {
  getFailure(): IsolatedRpcError | undefined;
  isClosed(): boolean;
  receive(frame: RpcFrame, bytes: number, received?: FrameReceipt, coding?: FrameCoding): void;
  terminate(error: IsolatedRpcError, cause: RpcCloseCause): void;
}

/**
 * Framed byte-stream reader and writer for one authenticated RPC pipe.
 * Keeps incremental header/body reassembly, ingress budget backpressure, and write-buffer bounds.
 */
export class RpcTransport {
  private readonly header = Buffer.alloc(HEADER_BYTES);
  private headerLength = 0;
  private frameHeader: ReturnType<typeof readFrameHeader> | undefined;
  private body: Buffer | undefined;
  private bodyLength = 0;
  private bodyIsBinary = false;
  private readTimer?: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly limits: RpcLimits,
    private readonly budget: RpcBudget,
    private readonly transfers: ReadonlyMap<string, number>,
    private readonly coding: Map<string, CodingTotals>,
    private readonly options: IsolatedRpcOptions,
    private readonly host: RpcTransportHost,
  ) {}

  attach(): void {
    this.input.on("data", (bytes: unknown) => this.read(bytes));
    const disconnected = () => this.host.terminate(new IsolatedRpcError("closed"), "transport");
    this.input.on("end", disconnected);
    this.input.on("close", disconnected);
    this.input.on("error", disconnected);
    this.output.on("finish", disconnected);
    this.output.on("close", disconnected);
    this.output.on("error", disconnected);
    if (
      this.input.destroyed ||
      this.input.readableEnded ||
      this.output.destroyed ||
      this.output.writableEnded
    ) {
      disconnected();
    }
  }

  clearReadTimer(): void {
    clearTimeout(this.readTimer);
  }

  dropBody(): void {
    this.body = undefined;
  }

  destroyStreams(): void {
    this.input.destroy();
    this.output.destroy();
  }

  writeOrClose(
    frame: RpcFrame,
    trace?: IsolatedRpcFrameDiagnostic,
    diagnosticCallId?: string,
  ): void {
    try {
      this.write(frame, trace, diagnosticCallId);
    } catch (error) {
      this.host.terminate(safeError(error, "failed"), "pressure");
    }
  }

  write(
    frame: RpcFrame,
    trace?: IsolatedRpcFrameDiagnostic,
    diagnosticCallId?: string,
    stamps?: WriteStamps,
  ): void {
    const failure = this.host.getFailure();
    if (failure) throw failure;
    const remaining = Math.min(
      this.limits.frameBytes,
      this.limits.writeBytes - this.output.writableLength - HEADER_BYTES,
    );
    if (remaining < 1) throw new IsolatedRpcError("overloaded");
    // Diagnostics only (#1519): a traced call's frame encode.
    const codingAt =
      diagnosticCallId !== undefined && this.options.frameCoding?.active()
        ? diagnosticClock()
        : undefined;
    const encoded = encodeFrame(frame, this.limits.frameBytes, remaining);
    if (codingAt !== undefined) {
      const encodedAt = diagnosticClock();
      recordCoding(
        this.options.frameCoding,
        this.coding,
        diagnosticCallId,
        codingAt,
        encodedAt,
        frame.t === "data",
      );
      if (stamps) {
        stamps.encodeAt = codingAt;
        stamps.encodedAt = encodedAt;
      }
    }
    if (trace) trace.encodedAt = diagnosticClock();
    this.output.write(encoded);
    if (trace) trace.writtenAt = diagnosticClock();
    if (stamps && codingAt !== undefined) stamps.writtenAt = diagnosticClock();
    publishSentFrame(this.options.diagnosticLane, frame, encoded.length);
  }

  private read(chunk: unknown, offset = 0, arrivedAt?: number, codingArrivedAt?: number): void {
    if (this.host.isClosed()) return;
    // Diagnostics only: when the chunk first arrived, kept across a read budget wait.
    const receivedAt =
      arrivedAt ?? (isolationRpcFrameDiagnostics.hasSubscribers ? diagnosticClock() : undefined);
    // ... and for a traced call's frame coding (#2307): read only while this side stamps frames
    const codingArrival =
      codingArrivedAt ?? (this.options.frameCoding?.active() ? diagnosticClock() : undefined);
    if (!Buffer.isBuffer(chunk)) {
      this.host.terminate(new IsolatedRpcError("invalid"), "protocol");
      return;
    }
    try {
      this.readLoop(chunk, offset, receivedAt, codingArrival);
    } catch (error) {
      this.host.terminate(safeError(error, "invalid"), "protocol");
    }
  }

  private readLoop(
    chunk: Buffer,
    offset: number,
    receivedAt: number | undefined,
    codingArrival: number | undefined,
  ): void {
    while (!this.host.isClosed() && (offset < chunk.length || this.headerLength === HEADER_BYTES)) {
      if (!this.body) {
        if (this.headerLength === 0 && chunk.length - offset >= HEADER_BYTES) {
          const fastOffset = this.tryReadContiguousFrame(chunk, offset, receivedAt, codingArrival);
          if (fastOffset === null) return;
          if (fastOffset >= 0) {
            offset = fastOffset;
            continue;
          }
        }
        const nextOffset = this.readHeader(chunk, offset, receivedAt, codingArrival);
        if (nextOffset === null) return;
        offset = nextOffset;
      }
      offset = this.readBody(chunk, offset, receivedAt, codingArrival);
    }
  }

  private readHeader(
    chunk: Buffer,
    offset: number,
    receivedAt: number | undefined,
    codingArrival: number | undefined,
  ): number | null {
    const copied = chunk.copy(
      this.header,
      this.headerLength,
      offset,
      offset + HEADER_BYTES - this.headerLength,
    );
    this.headerLength += copied;
    const nextOffset = offset + copied;
    if (this.headerLength < HEADER_BYTES) return null;
    this.frameHeader ??= readFrameHeader(this.header);
    const { length, binary } = this.frameHeader;
    this.bodyIsBinary = binary;
    if (length === 0 || length > this.limits.frameBytes) throw new IsolatedRpcError("invalid");
    const size = length + HEADER_BYTES;
    if (!this.budget.take(size)) {
      this.pauseForBudget(chunk, nextOffset, size, receivedAt, codingArrival);
      return null;
    }
    // Exposed byte views must have an exact-length backing buffer outside Node's slab.
    this.body = this.bodyIsBinary ? Buffer.allocUnsafeSlow(length) : Buffer.allocUnsafe(length);
    this.bodyLength = 0;
    this.headerLength = 0;
    this.frameHeader = undefined;
    return nextOffset;
  }

  private pauseForBudget(
    chunk: Buffer,
    offset: number,
    size: number,
    receivedAt: number | undefined,
    codingArrival: number | undefined,
  ): void {
    const wait = this.budget.retryAfter?.(size) ?? Infinity;
    if (!Number.isFinite(wait)) {
      this.host.terminate(new IsolatedRpcError("overloaded"), "pressure");
      return;
    }
    // Keep one unread chunk and let the stream apply backpressure to the attachment.
    this.input.pause();
    this.readTimer = setTimeout(() => {
      this.readTimer = undefined;
      this.read(chunk, offset, receivedAt, codingArrival);
      if (!this.readTimer && !this.host.isClosed()) this.input.resume();
    }, wait);
    this.readTimer.unref();
  }

  /**
   * Zero-copy fast path when a complete non-binary frame lies contiguously in `chunk`.
   * Returns next offset on success, `null` when paused for budget, or `-1` to fall back
   * to the buffered header/body reader (binary frames or split chunks).
   */
  private tryReadContiguousFrame(
    chunk: Buffer,
    offset: number,
    receivedAt: number | undefined,
    codingArrival: number | undefined,
  ): number | null {
    const header = readFrameHeader(chunk.subarray(offset, offset + HEADER_BYTES));
    const { length, binary } = header;
    if (length === 0 || length > this.limits.frameBytes) throw new IsolatedRpcError("invalid");
    const bodyStart = offset + HEADER_BYTES;
    if (binary || chunk.length - bodyStart < length) {
      // Cache parsed header so readHeader does not parse the same 4 bytes again.
      this.frameHeader = header;
      return -1;
    }
    const size = length + HEADER_BYTES;
    if (!this.budget.take(size)) {
      this.frameHeader = header;
      this.headerLength = HEADER_BYTES;
      this.pauseForBudget(chunk, bodyStart, size, receivedAt, codingArrival);
      return null;
    }
    this.decodeAndDeliver(
      chunk.subarray(bodyStart, bodyStart + length),
      false,
      size,
      receivedAt,
      codingArrival,
    );
    return bodyStart + length;
  }

  private decodeAndDeliver(
    body: Buffer,
    binary: boolean,
    bytes: number,
    receivedAt: number | undefined,
    codingArrival: number | undefined,
  ): void {
    // Diagnostics only (#1519): the decode's stamps, for a traced call's frame coding.
    const codingAt = this.options.frameCoding?.active() ? diagnosticClock() : undefined;
    const frame = decodeFrame(
      body,
      binary,
      this.limits.timeoutMs,
      this.options.lease === "accept" ? this.transfers : undefined,
    );
    const coding: FrameCoding | undefined =
      codingAt === undefined
        ? undefined
        : {
            startedAt: codingAt,
            endedAt: diagnosticClock(),
            ...(codingArrival !== undefined && { arrivedAt: codingArrival }),
          };
    this.host.receive(
      frame,
      bytes,
      receivedAt === undefined ? undefined : { receivedAt, decodedAt: diagnosticClock(), bytes },
      coding,
    );
  }

  private readBody(
    chunk: Buffer,
    offset: number,
    receivedAt: number | undefined,
    codingArrival: number | undefined,
  ): number {
    const body = this.body;
    if (!body) return offset;
    const copied = chunk.copy(
      body,
      this.bodyLength,
      offset,
      offset + body.length - this.bodyLength,
    );
    this.bodyLength += copied;
    const nextOffset = offset + copied;
    if (this.bodyLength < body.length) return nextOffset;
    const bytes = body.length + HEADER_BYTES;
    const binary = this.bodyIsBinary;
    this.body = undefined;
    this.decodeAndDeliver(body, binary, bytes, receivedAt, codingArrival);
    return nextOffset;
  }
}
