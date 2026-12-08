import type { Readable, Writable } from "node:stream";
import {
  decodeFrame,
  encodeFrame,
  HEADER_BYTES,
  IsolatedRpcError,
  type IsolatedRpcErrorCode,
  isId,
  isMethod,
  type RpcFrame,
  type RpcRequest,
  readFrameHeader,
  VERSION,
} from "./rpc-frame.js";

export { IsolatedRpcError, type IsolatedRpcErrorCode, RpcByteChunk } from "./rpc-frame.js";

export const RPC_CREDENTIAL_BYTES = 32;

/** Consume the one startup credential and leave any following bytes on the stream. */
export function readRpcCredential(input: Readable, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const finish = (credential?: Buffer) => {
      input.off("readable", read);
      input.off("end", fail);
      input.off("close", fail);
      input.off("error", fail);
      signal.removeEventListener("abort", fail);
      if (credential) resolve(credential);
      else reject(new IsolatedRpcError("closed"));
    };
    const fail = () => finish();
    const read = () => {
      const chunk: Buffer | null = input.read(RPC_CREDENTIAL_BYTES);
      if (chunk?.length === RPC_CREDENTIAL_BYTES) {
        const credential = Buffer.from(chunk);
        chunk.fill(0);
        finish(credential);
      } else if (chunk) {
        chunk.fill(0);
        fail();
      }
    };
    if (signal.aborted || input.destroyed || input.readableEnded) {
      fail();
      return;
    }
    input.on("readable", read);
    input.once("end", fail);
    input.once("close", fail);
    input.once("error", fail);
    signal.addEventListener("abort", fail, { once: true });
  });
}

export interface RpcBudget {
  /** Charge a frame before allocating its body or dispatching its method. */
  take(bytes: number): boolean;
  retryAfter?(bytes: number): number;
}

/** Bound the number and size of frames admitted over time. */
export function createRpcBudget({
  framesPerSecond = 512,
  bytesPerSecond = 4 * 1024 * 1024,
  now = () => performance.now(),
}: {
  framesPerSecond?: number;
  bytesPerSecond?: number;
  now?: () => number;
} = {}): RpcBudget {
  if (!isId(framesPerSecond) || !isId(bytesPerSecond)) throw new IsolatedRpcError("invalid");
  let frames = framesPerSecond;
  let bytes = bytesPerSecond;
  let updated = now();
  return {
    retryAfter(size) {
      if (size > bytesPerSecond) return Infinity;
      return Math.max(
        1,
        Math.ceil(
          Math.max((1 - frames) / framesPerSecond, (size - bytes) / bytesPerSecond) * 1_000,
        ),
      );
    },
    take(size) {
      const current = now();
      const elapsed = Math.max(0, current - updated) / 1_000;
      frames = Math.min(framesPerSecond, frames + elapsed * framesPerSecond);
      bytes = Math.min(bytesPerSecond, bytes + elapsed * bytesPerSecond);
      updated = current;
      if (frames < 1 || bytes < size) return false;
      frames--;
      bytes -= size;
      return true;
    },
  };
}

export interface RpcLimits {
  frameBytes: number;
  inFlight: number;
  timeoutMs: number;
  writeBytes: number;
}

const DEFAULTS: RpcLimits = {
  frameBytes: 256 * 1024,
  inFlight: 32,
  timeoutMs: 60_000,
  writeBytes: 1024 * 1024,
};

/** Ceiling for the largest configured lane (256 unary calls plus 1,024 streams). */
export const MAX_ISOLATED_RPC_IN_FLIGHT = 1_280;
const CEILINGS: RpcLimits = { ...DEFAULTS, inFlight: MAX_ISOLATED_RPC_IN_FLIGHT };

export type RpcHandler = (
  method: string,
  payload: unknown,
  signal: AbortSignal,
) => unknown | Promise<unknown>;

type RpcCloseCause = "transport" | "supervisor" | "grace" | "protocol" | "pressure";

export interface IsolatedRpcOptions {
  experimentDecode?: (frame: RpcFrame, elapsedMs: number) => void;
  experimentEncode?: (frame: RpcFrame, elapsedMs: number) => void;
  limits?: Partial<RpcLimits>;
  budget?: RpcBudget;
  requestBudget?: RpcBudget;
  handle?: RpcHandler;
  onClose?: (error: IsolatedRpcError, cause: RpcCloseCause) => void;
  /**
   * An incoming request was answered `overloaded` without dispatch: too many in flight, or the
   * request ingress budget was spent (for the rejection metrics).
   */
  onOverloaded?: (cause: "in_flight" | "budget") => void;
}

export interface RpcCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Keep the call pending through cancellation until its handler exits or this grace expires. */
  cancelGraceMs?: number;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: IsolatedRpcError): void;
  cleanup(): void;
  cancellation?: IsolatedRpcError;
  graceTimer?: ReturnType<typeof setTimeout>;
}

/** One authenticated supervisor pipe. The caller owns higher-level identity and method authority. */
export class IsolatedRpcPeer {
  private readonly limits: RpcLimits;
  private readonly budget: RpcBudget;
  private readonly outgoing = new Map<number, Pending>();
  private readonly incoming = new Map<number, AbortController>();
  private readonly header = Buffer.alloc(HEADER_BYTES);
  private headerLength = 0;
  private frameHeader: ReturnType<typeof readFrameHeader> | undefined;
  private body: Buffer | undefined;
  private bodyLength = 0;
  private bodyIsBinary = false;
  private lastSent = 0;
  private lastReceived = 0;
  private failure?: IsolatedRpcError;
  private readTimer?: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly options: IsolatedRpcOptions = {},
  ) {
    this.limits = { ...DEFAULTS, ...options.limits };
    for (const key of Object.keys(DEFAULTS) as (keyof RpcLimits)[]) {
      if (!isId(this.limits[key]) || this.limits[key] > CEILINGS[key]) {
        throw new IsolatedRpcError("invalid");
      }
    }
    this.budget = options.budget ?? createRpcBudget();
    input.on("data", (bytes: unknown) => this.read(bytes));
    const disconnected = () => this.terminate(new IsolatedRpcError("closed"), "transport");
    input.on("end", disconnected);
    input.on("close", disconnected);
    input.on("error", disconnected);
    output.on("finish", disconnected);
    output.on("close", disconnected);
    output.on("error", disconnected);
    if (input.destroyed || input.readableEnded || output.destroyed || output.writableEnded) {
      disconnected();
    }
  }

  get closed(): boolean {
    return this.failure !== undefined;
  }

  async call(
    method: string,
    payload: unknown,
    { signal, timeoutMs = this.limits.timeoutMs, cancelGraceMs }: RpcCallOptions = {},
  ): Promise<unknown> {
    if (this.failure) throw this.failure;
    if (signal?.aborted) throw new IsolatedRpcError("cancelled");
    if (
      !isMethod(method) ||
      !isId(timeoutMs) ||
      timeoutMs > this.limits.timeoutMs ||
      (cancelGraceMs !== undefined &&
        (!isId(cancelGraceMs) || cancelGraceMs > this.limits.timeoutMs))
    ) {
      throw new IsolatedRpcError("invalid");
    }
    if (this.outgoing.size >= this.limits.inFlight) throw new IsolatedRpcError("overloaded");
    const id = ++this.lastSent;
    if (!isId(id)) throw new IsolatedRpcError("overloaded");
    return new Promise((resolve, reject) => {
      const onAbort = () => this.cancelOutgoing(id, "cancelled", cancelGraceMs);
      const timer = setTimeout(() => this.cancelOutgoing(id, "deadline", cancelGraceMs), timeoutMs);
      const pending: Pending = {
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          clearTimeout(pending.graceTimer);
          signal?.removeEventListener("abort", onAbort);
        },
      };
      this.outgoing.set(id, pending);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.write({ v: VERSION, t: "request", id, method, payload: payload ?? null, timeoutMs });
      } catch (error) {
        this.takeOutgoing(id)?.reject(safeError(error, "invalid"));
      }
    });
  }

  close(error = new IsolatedRpcError("closed")): void {
    this.terminate(error, "supervisor");
  }

  private terminate(error: IsolatedRpcError, cause: RpcCloseCause): void {
    if (this.failure) return;
    clearTimeout(this.readTimer);
    this.failure = error;
    this.body = undefined;
    for (const pending of this.outgoing.values()) {
      pending.cleanup();
      pending.reject(pending.cancellation ?? error);
    }
    this.outgoing.clear();
    for (const ctrl of this.incoming.values()) ctrl.abort(error);
    this.incoming.clear();
    this.input.destroy();
    this.output.destroy();
    try {
      void Promise.resolve(this.options.onClose?.(error, cause)).catch(() => {});
    } catch {
      // A failed supervisor notification cannot reopen the closed channel.
    }
  }

  private takeOutgoing(id: number): Pending | undefined {
    const pending = this.outgoing.get(id);
    if (pending) {
      this.outgoing.delete(id);
      pending.cleanup();
    }
    return pending;
  }

  private cancelOutgoing(id: number, code: "cancelled" | "deadline", graceMs?: number): void {
    const pending = this.outgoing.get(id);
    if (!pending || pending.cancellation) return;
    const cancellation = new IsolatedRpcError(code);
    if (graceMs === undefined) {
      this.takeOutgoing(id);
      pending.reject(cancellation);
    } else {
      pending.cancellation = cancellation;
      pending.cleanup();
      pending.graceTimer = setTimeout(
        () => this.terminate(new IsolatedRpcError("closed"), "grace"),
        graceMs,
      );
      pending.graceTimer.unref();
    }
    this.writeOrClose({ v: VERSION, t: "cancel", id });
  }

  private read(chunk: unknown, offset = 0): void {
    if (this.closed) return;
    if (!Buffer.isBuffer(chunk)) {
      this.terminate(new IsolatedRpcError("invalid"), "protocol");
      return;
    }
    try {
      while (!this.closed && (offset < chunk.length || this.headerLength === HEADER_BYTES)) {
        if (!this.body) {
          const copied = chunk.copy(
            this.header,
            this.headerLength,
            offset,
            offset + HEADER_BYTES - this.headerLength,
          );
          this.headerLength += copied;
          offset += copied;
          if (this.headerLength < HEADER_BYTES) return;
          this.frameHeader ??= readFrameHeader(this.header);
          const { length, binary } = this.frameHeader;
          this.bodyIsBinary = binary;
          if (length === 0 || length > this.limits.frameBytes)
            throw new IsolatedRpcError("invalid");
          const size = length + HEADER_BYTES;
          if (!this.budget.take(size)) {
            const wait = this.budget.retryAfter?.(size) ?? Infinity;
            if (!Number.isFinite(wait)) {
              this.terminate(new IsolatedRpcError("overloaded"), "pressure");
              return;
            }
            // Keep one unread chunk and let the stream apply backpressure to the attachment.
            this.input.pause();
            this.readTimer = setTimeout(() => {
              this.readTimer = undefined;
              this.read(chunk, offset);
              if (!this.readTimer && !this.closed) this.input.resume();
            }, wait);
            this.readTimer.unref();
            return;
          }
          // Exposed byte views must have an exact-length backing buffer outside Node's slab.
          this.body = this.bodyIsBinary
            ? Buffer.allocUnsafeSlow(length)
            : Buffer.allocUnsafe(length);
          this.bodyLength = 0;
          this.headerLength = 0;
          this.frameHeader = undefined;
        }
        const copied = chunk.copy(
          this.body,
          this.bodyLength,
          offset,
          offset + this.body.length - this.bodyLength,
        );
        this.bodyLength += copied;
        offset += copied;
        if (this.bodyLength === this.body.length) {
          const bytes = this.body.length + HEADER_BYTES;
          const decode = this.options.experimentDecode;
          const decodingAt = decode ? performance.now() : 0;
          const frame = decodeFrame(this.body, this.bodyIsBinary, this.limits.timeoutMs);
          decode?.(frame, performance.now() - decodingAt);
          this.body = undefined;
          this.receive(frame, bytes);
        }
      }
    } catch (error) {
      this.terminate(safeError(error, "invalid"), "protocol");
    }
  }

  private receive(frame: RpcFrame, bytes: number): void {
    switch (frame.t) {
      case "request":
        if (frame.id <= this.lastReceived) throw new IsolatedRpcError("invalid");
        this.lastReceived = frame.id;
        if (this.incoming.size >= this.limits.inFlight) {
          this.writeOrClose({ v: VERSION, t: "error", id: frame.id, code: "overloaded" });
          this.options.onOverloaded?.("in_flight");
          return;
        }
        if (this.options.requestBudget?.take(bytes) === false) {
          this.writeOrClose({ v: VERSION, t: "error", id: frame.id, code: "overloaded" });
          this.options.onOverloaded?.("budget");
          return;
        }
        void this.dispatch(frame);
        return;
      case "cancel":
        if (frame.id > this.lastReceived) throw new IsolatedRpcError("invalid");
        this.incoming.get(frame.id)?.abort(new IsolatedRpcError("cancelled"));
        return;
      case "reply":
      case "error": {
        if (frame.id > this.lastSent) throw new IsolatedRpcError("invalid");
        // A reply to a cancelled outgoing request may already be in the pipe.
        const pending = this.takeOutgoing(frame.id);
        if (pending?.cancellation) pending.reject(pending.cancellation);
        else if (frame.t === "reply") pending?.resolve(frame.payload);
        else pending?.reject(new IsolatedRpcError(frame.code));
      }
    }
  }

  private async dispatch(frame: RpcRequest): Promise<void> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new IsolatedRpcError("deadline")), frame.timeoutMs);
    // Every terminal frame acknowledges that the handler has exited.
    const clear = () => clearTimeout(timer);
    ctrl.signal.addEventListener("abort", clear, { once: true });
    this.incoming.set(frame.id, ctrl);
    let terminal: RpcFrame;
    try {
      if (!this.options.handle) throw new IsolatedRpcError("refused");
      const result = await this.options.handle(frame.method, frame.payload, ctrl.signal);
      terminal = { v: VERSION, t: "reply", id: frame.id, payload: result ?? null };
    } catch (error) {
      terminal = { v: VERSION, t: "error", id: frame.id, code: safeError(error, "failed").code };
    } finally {
      clear();
      this.incoming.delete(frame.id);
    }
    if (this.closed) return;
    if (ctrl.signal.aborted) {
      terminal = {
        v: VERSION,
        t: "error",
        id: frame.id,
        code: safeError(ctrl.signal.reason, "cancelled").code,
      };
    }
    this.writeOrClose(terminal);
  }

  private writeOrClose(frame: RpcFrame): void {
    try {
      this.write(frame);
    } catch (error) {
      this.terminate(safeError(error, "failed"), "pressure");
    }
  }

  private write(frame: RpcFrame): void {
    if (this.failure) throw this.failure;
    const remaining = Math.min(
      this.limits.frameBytes,
      this.limits.writeBytes - this.output.writableLength - HEADER_BYTES,
    );
    if (remaining < 1) throw new IsolatedRpcError("overloaded");
    const encode = this.options.experimentEncode;
    const encodingAt = encode ? performance.now() : 0;
    const encoded = encodeFrame(frame, this.limits.frameBytes, remaining);
    encode?.(frame, performance.now() - encodingAt);
    this.output.write(encoded);
  }
}

function safeError(error: unknown, fallback: IsolatedRpcErrorCode): IsolatedRpcError {
  return new IsolatedRpcError(error instanceof IsolatedRpcError ? error.code : fallback);
}
