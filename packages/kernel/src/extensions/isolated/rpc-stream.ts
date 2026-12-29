import {
  encodeRecord,
  IsolatedRpcError,
  isId,
  RpcByteChunk,
  STREAM_FRAME_BYTES,
  validateDecoded,
} from "./rpc-frame.js";

export const STREAM_WINDOW_BYTES = 64 * 1024;
const BYTES = STREAM_WINDOW_BYTES;
export const STREAM_WINDOW_EVENTS = 64;
const EVENTS = STREAM_WINDOW_EVENTS;
const utf8 = new TextDecoder("utf-8", { fatal: true });
function invalid(): never {
  throw new IsolatedRpcError("invalid");
}

export interface StreamLimits {
  maxRecordBytes: number;
  maxBytes: number;
  maxEvents: number;
}

export interface StreamConsumer extends StreamLimits {
  /** Validate a record and its transition. Only the RPC result exposes the terminal. */
  decode(value: unknown): { terminal: boolean; value: unknown };
  consume(value: unknown): void | Promise<void>;
  /** Local diagnosis only. An incomplete reply still fails the generic protocol check. */
  incomplete?(reason: "missing_terminal" | "truncated_record"): void;
}

function checkLimits(limits: StreamLimits) {
  if (
    !isId(limits.maxRecordBytes) ||
    limits.maxRecordBytes > 0xffffffff ||
    !isId(limits.maxBytes) ||
    !isId(limits.maxEvents)
  )
    invalid();
}

export type StreamHandler = (
  payload: unknown,
  signal: AbortSignal,
  writer: StreamWriter,
) => Promise<void>;

/** The writer reserves credit for every buffered record before pulling another. */
export class StreamWriter {
  private readonly abort = () => this.dispose();
  private frames = 0;
  private bytes = 0;
  private events = 0;
  private returnedBytes = 0;
  private returnedEvents = 0;
  private wake: (() => void) | undefined;
  private chunks: Buffer[] = [];
  private size = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private due = 0;
  private stopped = false;
  constructor(
    private readonly ctrl: AbortController,
    private readonly send: (chunk: RpcByteChunk<number>) => void,
  ) {
    ctrl.signal.addEventListener("abort", this.abort, { once: true });
  }
  credit(bytes: number, events: number) {
    if (
      bytes < this.returnedBytes ||
      events < this.returnedEvents ||
      bytes > this.bytes ||
      events > this.events ||
      (bytes - this.returnedBytes < BYTES / 2 && events - this.returnedEvents < EVENTS / 2)
    )
      invalid();
    this.returnedBytes = bytes;
    this.returnedEvents = events;
    this.wake?.();
  }
  private get available() {
    return BYTES + this.returnedBytes - this.bytes - this.size;
  }
  private get slots() {
    return EVENTS + this.returnedEvents - this.events - this.chunks.length;
  }
  private check() {
    this.ctrl.signal.throwIfAborted();
    if (this.stopped) invalid();
  }
  flush() {
    this.check();
    if (!this.size) return;
    clearTimeout(this.timer);
    const data = Buffer.concat(this.chunks, this.size);
    this.events += this.chunks.length;
    this.chunks = [];
    this.size = 0;
    this.emit(data);
  }
  private emit(data: Buffer) {
    this.check();
    this.bytes += data.length;
    this.send(new RpcByteChunk(++this.frames, data));
    this.check();
  }
  private async wait(bytes: number, events: number) {
    while (this.available < bytes || this.slots < events) {
      this.check();
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = undefined;
    }
    this.check();
  }
  /** A local binary sink uses the same cumulative window without a JSON record prefix. */
  async binary(data: Uint8Array) {
    this.check();
    if (this.size || !data.length || data.length > STREAM_FRAME_BYTES) invalid();
    await this.wait(data.length, 1);
    this.check();
    this.events++;
    this.emit(Buffer.from(data));
  }

  /** One serial producer. The four-byte record prefix never straddles frames. */
  async append(record: Buffer) {
    this.check();
    if (
      this.size &&
      (performance.now() >= this.due ||
        this.size + record.length > STREAM_FRAME_BYTES ||
        this.available < record.length)
    )
      this.flush();
    if (record.length > STREAM_FRAME_BYTES) {
      await this.wait(4, 1);
      this.check();
      this.events++;
      for (let at = 0; at < record.length; ) {
        if (!this.available) await this.wait(1, 0);
        this.check();
        const part = record.subarray(at, at + Math.min(this.available, STREAM_FRAME_BYTES));
        this.emit(part);
        at += part.length;
      }
      return;
    }
    if (this.available < record.length || !this.slots) await this.wait(record.length, 1);
    this.check();
    if (!this.size) {
      this.due = performance.now() + 16;
      this.timer = setTimeout(() => {
        try {
          this.flush();
        } catch (error) {
          this.ctrl.abort(error);
        }
      }, 16);
    }
    this.chunks.push(record);
    this.size += record.length;
    if (this.size === STREAM_FRAME_BYTES || !this.slots || !this.available) this.flush();
  }
  finish() {
    this.flush();
    return { frames: this.frames, bytes: this.bytes, events: this.events };
  }
  dispose() {
    this.ctrl.signal.removeEventListener("abort", this.abort);
    this.stopped = true;
    clearTimeout(this.timer);
    this.chunks = [];
    this.wake?.();
  }
}

export function recordEncoder(limits: StreamLimits) {
  checkLimits(limits);
  let bytes = 0,
    events = 0;
  return (value: unknown) => {
    if (++events > limits.maxEvents) invalid();
    const record = encodeRecord(
      value,
      Math.min(limits.maxRecordBytes, limits.maxBytes - bytes - 4),
    );
    bytes += record.length;
    return record;
  };
}

export class StreamReader {
  private frames = 0;
  private bytes = 0;
  private events = 0;
  private consumed = 0;
  private grantedBytes = 0;
  private grantedEvents = 0;
  private partial: Buffer | undefined;
  private offset = 0;
  private terminal: { value: unknown } | undefined;
  private queue: { value: unknown; end: number }[] = [];
  private draining = false;
  private stopped = false;
  private replied = false;
  constructor(
    private readonly consumer: StreamConsumer,
    private readonly currentTerm: () => boolean,
    private readonly grant: (bytes: number, events: number) => void,
    private readonly resolve: (value: unknown) => void,
    private readonly fail: () => void,
  ) {
    checkLimits(consumer);
  }
  data(chunk: RpcByteChunk<number>) {
    if (!this.currentTerm()) return;
    if (
      this.replied ||
      this.stopped ||
      chunk.metadata !== ++this.frames ||
      this.bytes + chunk.bytes.length > this.grantedBytes + BYTES
    )
      invalid();
    const data = Buffer.from(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength);
    let at = 0;
    while (at < data.length) {
      if (this.stopped || !this.currentTerm()) return;
      if (this.terminal) invalid();
      let partial = this.partial;
      if (!partial) {
        const started = this.beginRecord(data, at);
        partial = started.partial;
        at = started.at;
      }
      const n = data.copy(partial, this.offset, at);
      at += n;
      this.bytes += n;
      this.offset += n;
      if (this.offset === partial.length && !this.finishRecord(partial)) return;
    }
    this.drain();
  }
  private beginRecord(data: Buffer, at: number): { partial: Buffer; at: number } {
    if (
      data.length - at < 4 ||
      ++this.events > Math.min(this.consumer.maxEvents, this.grantedEvents + EVENTS)
    )
      invalid();
    const length = data.readUInt32BE(at);
    if (
      !length ||
      length > this.consumer.maxRecordBytes ||
      this.bytes + 4 + length > this.consumer.maxBytes
    )
      invalid();
    const partial = Buffer.allocUnsafe(length);
    this.partial = partial;
    this.offset = 0;
    this.bytes += 4;
    return { partial, at: at + 4 };
  }
  private finishRecord(partial: Buffer): boolean {
    const raw: unknown = JSON.parse(utf8.decode(partial));
    validateDecoded(raw);
    this.partial = undefined;
    let decoded: ReturnType<StreamConsumer["decode"]>;
    try {
      decoded = this.consumer.decode(raw);
    } catch {
      this.fail();
      return false;
    }
    if (decoded.terminal) this.terminal = decoded;
    else this.queue.push({ value: decoded.value, end: this.bytes });
    return true;
  }
  private renew(bytes: number) {
    if (this.replied || this.stopped || !this.currentTerm()) return;
    if (
      bytes - this.grantedBytes >= BYTES / 2 ||
      this.consumed - this.grantedEvents >= EVENTS / 2
    ) {
      this.grantedBytes = bytes;
      this.grantedEvents = this.consumed;
      this.grant(bytes, this.consumed);
    }
  }
  private drain() {
    if (this.draining || this.stopped) return;
    this.draining = true;
    void this.deliver().catch(() => {
      if (!this.stopped) this.fail();
    });
  }
  private async deliver() {
    while (!this.stopped && this.queue.length) {
      if (!this.currentTerm()) return;
      const item = this.queue.shift();
      if (!item) invalid();
      const work = this.consumer.consume(item.value);
      if (work) await work;
      this.consumed++;
      this.renew(item.end);
    }
    this.draining = false;
    if (this.stopped || !this.currentTerm()) return;
    // Only the remaining partial record can advance byte credit ahead of event delivery.
    if (this.replied) this.resolve(this.terminal?.value);
    else this.renew(this.bytes);
  }
  finish(value: unknown) {
    if (!this.currentTerm()) return;
    const end = value as { frames?: unknown; bytes?: unknown; events?: unknown } | null;
    if (
      this.replied ||
      end?.frames !== this.frames ||
      end.bytes !== this.bytes ||
      end.events !== this.events ||
      Object.keys(end).length !== 3
    )
      invalid();
    // Bad counts are framing errors, even if the peer also omitted the terminal.
    if (!this.terminal || this.partial) {
      this.consumer.incomplete?.(this.partial ? "truncated_record" : "missing_terminal");
      invalid();
    }
    this.replied = true;
    this.drain();
  }
  dispose() {
    this.stopped = true;
    this.queue = [];
    this.partial = undefined;
    this.terminal = undefined;
  }
}
