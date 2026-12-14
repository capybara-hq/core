import { randomUUID } from "node:crypto";
import {
  DeviceOfflineError,
  type DeviceStream,
  DIAL_IN_STREAM_INITIAL_CREDIT,
  type DialInKernelFrame,
  type DialInMachineFrame,
  encodeDialInStreamData,
} from "@capybara-hq/plugin-sdk";

/**
 * The `code` of the error a stream's `send` rejects with when a message does not fit one frame
 * (base64-encoded, or binary with its header; the viewer endpoint answers it with 1009).
 */
export const DEVICE_STREAM_MESSAGE_TOO_BIG = "device.stream_message_too_big";

/** The stream frames a machine sends ({@link DialInStreams.onFrame}). */
export type DialInMachineStreamFrame = Extract<
  DialInMachineFrame,
  { type: "stream-opened" | "stream-data" | "stream-credit" | "stream-close" }
>;

/** Whether a machine frame belongs to a stream (routed to {@link DialInStreams.onFrame}). */
export function isStreamFrame(frame: DialInMachineFrame): frame is DialInMachineStreamFrame {
  return (
    frame.type === "stream-opened" ||
    frame.type === "stream-data" ||
    frame.type === "stream-credit" ||
    frame.type === "stream-close"
  );
}

/** What a connection's stream table needs from its socket. */
export interface DialInStreamTransport {
  /**
   * Sends one frame on the socket: JSON text, or a binary `stream-data` message; false when the
   * socket is no longer open.
   */
  send(frame: string | Uint8Array): boolean;
  /** The connection's negotiated frame capacity in bytes. */
  maxFrameBytes(): number;
  /** Whether hello and ready agreed on binary `stream-data` ({@link encodeDialInStreamData}). */
  binaryStreamData(): boolean;
}

/** The reason every stream of a connection ends with when its socket closes. */
export const STREAM_OFFLINE_REASON = "device-offline";
/** Reasons and errors travel at most this many characters (the envelope's limit). */
const MAX_REASON = 500;

/** How long the machine has to answer `stream-open` ({@link DialInStreams.openStream}). */
export const STREAM_OPEN_TIMEOUT_MS = 15_000;

const clip = (text: string): string =>
  text.length > MAX_REASON ? text.slice(0, MAX_REASON) : text;

/** One stream of the table: its credit both ways, its queues and how it ends. */
class Stream implements DeviceStream {
  /** Messages the kernel may still send (granted by the machine). */
  private sendCredit = DIAL_IN_STREAM_INITIAL_CREDIT;
  /** Messages the machine may still send (granted by the kernel). */
  private recvCredit = DIAL_IN_STREAM_INITIAL_CREDIT;
  /** Sends waiting for credit, in call order (each frame already checked to fit). */
  private readonly waiting: {
    frame: string | Uint8Array;
    resolve: () => void;
    reject: (e: Error) => void;
  }[] = [];
  /** Messages received and not consumed yet (at most the credit the kernel granted). */
  private readonly inbox: Uint8Array[] = [];
  /** A consumer waiting for the next message. */
  private reader: ((r: IteratorResult<Uint8Array>) => void) | undefined;
  private endedWith: string | undefined;
  private resolveClosed!: (v: { reason: string }) => void;
  readonly closed: Promise<{ reason: string }>;
  readonly messages: AsyncIterable<Uint8Array>;

  constructor(
    readonly id: string,
    private readonly transport: DialInStreamTransport,
    private readonly forget: (id: string) => void,
    private readonly current: () => Promise<boolean>,
  ) {
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
    const next = (): Promise<IteratorResult<Uint8Array>> => {
      // one consumer: a second next() while one waits would lose a message
      if (this.reader !== undefined)
        return Promise.reject(
          new Error("A stream's messages are read by one consumer: await each next() in turn"),
        );
      if (this.inbox.length) {
        return this.check().then((ok) => {
          const value = ok ? this.inbox.shift() : undefined;
          if (value === undefined) return { value: undefined, done: true as const };
          this.consumed();
          return { value, done: false as const };
        });
      }
      if (this.endedWith !== undefined) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve) => {
        this.reader = resolve;
      });
    };
    // a consumer that stops (break, a throw) closes the stream, like Node's stream iterators
    const iterator: AsyncIterator<Uint8Array> = {
      next,
      return: async () => {
        this.close("consumer stopped");
        return { value: undefined, done: true };
      },
      throw: async (e?: unknown) => {
        this.close("consumer stopped");
        throw e;
      },
    };
    this.messages = { [Symbol.asyncIterator]: () => iterator };
  }

  send(message: Uint8Array): Promise<void> {
    if (!(message instanceof Uint8Array))
      return Promise.reject(new TypeError("A stream message must be a Uint8Array"));
    if (this.endedWith !== undefined)
      return Promise.reject(new Error(`The stream is closed: ${this.endedWith}`));
    const binary = this.transport.binaryStreamData();
    const frame: string | Uint8Array = binary
      ? encodeDialInStreamData(this.id, message)
      : JSON.stringify({
          type: "stream-data",
          streamId: this.id,
          data: Buffer.from(message.buffer, message.byteOffset, message.byteLength).toString(
            "base64",
          ),
        } satisfies DialInKernelFrame);
    const size = typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
    const cap = this.transport.maxFrameBytes();
    // a message is never split: one that does not fit one frame is refused
    if (size > cap)
      return Promise.reject(
        Object.assign(
          new Error(
            `A stream message of ${message.byteLength} bytes does not fit the connection's frame capacity of ${cap} bytes ${binary ? "with its header" : "once base64-encoded"}; send smaller messages`,
          ),
          { code: DEVICE_STREAM_MESSAGE_TOO_BIG },
        ),
      );
    return new Promise((resolve, reject) => {
      this.waiting.push({ frame, resolve, reject });
      this.flush();
    });
  }

  close(reason = "closed"): void {
    if (this.endedWith !== undefined) return;
    const why = clip(String(reason));
    this.transport.send(JSON.stringify({ type: "stream-close", streamId: this.id, reason: why }));
    this.end(why);
  }

  /** A frame of this stream from the machine. */
  onFrame(frame: DialInMachineStreamFrame): void {
    if (this.endedWith !== undefined) return;
    if (frame.type === "stream-credit") {
      this.sendCredit += frame.messages;
      this.flush();
    } else if (frame.type === "stream-data") {
      this.onData(new Uint8Array(Buffer.from(frame.data, "base64")));
    } else if (frame.type === "stream-close") {
      this.end(frame.reason);
    }
  }

  /** One message of this stream from the machine (a JSON or a binary `stream-data`). */
  onData(m: Uint8Array): void {
    if (this.endedWith !== undefined) return;
    if (this.recvCredit <= 0) {
      // the machine sent beyond the credit the kernel granted: the stream ends, the connection
      // and its other streams go on
      this.close("credit exceeded");
      return;
    }
    this.recvCredit--;
    const reader = this.reader;
    if (reader) {
      this.reader = undefined;
      this.consumed();
      reader({ value: m, done: false });
    } else this.inbox.push(m);
  }

  /** The stream ended (either side, or the socket): waiting sends fail, the reader ends. */
  end(reason: string): void {
    if (this.endedWith !== undefined) return;
    this.endedWith = reason;
    this.forget(this.id);
    for (const w of this.waiting.splice(0)) w.reject(new Error(`The stream is closed: ${reason}`));
    const reader = this.reader;
    this.reader = undefined;
    reader?.({ value: undefined, done: true });
    this.resolveClosed({ reason });
  }

  /** One message was handed to the consumer: the machine may send one more. */
  private consumed(): void {
    if (this.endedWith !== undefined) return;
    this.recvCredit++;
    this.transport.send(JSON.stringify({ type: "stream-credit", streamId: this.id, messages: 1 }));
  }

  /** A lost nudge or a reduction already delivered cannot restore an old stream. */
  async check(): Promise<boolean> {
    if (!(await this.current().catch(() => false))) {
      this.inbox.length = 0;
      this.close("authority changed");
      return false;
    }
    return true;
  }

  private incoming = Promise.resolve();
  private pending = 0;

  /** Preserve wire order across async reads and cap unverified frames. */
  receive(deliver: () => void): void {
    if (++this.pending > 4 * DIAL_IN_STREAM_INITIAL_CREDIT) {
      this.close("too many pending frames");
      return;
    }
    this.incoming = this.incoming
      .then(async () => {
        if (this.endedWith === undefined && (await this.check()) && this.endedWith === undefined)
          deliver();
      })
      .catch(() => this.end(STREAM_OFFLINE_REASON))
      .finally(() => {
        this.pending--;
      });
  }

  private flushing = false;
  private flush(): void {
    if (this.flushing || !this.sendCredit || !this.waiting.length || this.endedWith !== undefined)
      return;
    this.flushing = true;
    // Only release messages already queued before this read. Later sends get a fresh check.
    const batch = Math.min(this.waiting.length, this.sendCredit);
    void this.check()
      .then((ok) => {
        if (ok) this.deliver(batch);
      })
      .catch(() => this.end(STREAM_OFFLINE_REASON))
      .finally(() => {
        this.flushing = false;
        this.flush();
      });
  }

  private deliver(batch: number): void {
    while (
      batch-- > 0 &&
      this.sendCredit > 0 &&
      this.waiting.length > 0 &&
      this.endedWith === undefined
    ) {
      const w = this.waiting.shift() as (typeof this.waiting)[number];
      if (!this.transport.send(w.frame)) {
        w.reject(new Error(`The stream is closed: ${STREAM_OFFLINE_REASON}`));
        continue;
      }
      this.sendCredit--;
      w.resolve();
    }
  }
}

/**
 * The streams of one machine connection on the gateway replica holding its socket (browser use
 * spec §6.1): opened with `stream-open`, carried as `stream-data` frames straight over the socket
 * (never through Redis or PG), each side sending only while it holds credit
 * ({@link DIAL_IN_STREAM_INITIAL_CREDIT} at the open, one more per message the other side
 * consumed). A data frame carries one whole message, in base64 inside JSON or, when hello and
 * ready agreed on it, as a binary message (raw bytes); a message that does not fit the
 * connection's frame capacity is refused, never split. The table is the connection's own state and
 * lives exactly as long as the socket: its close ends every stream with
 * {@link STREAM_OFFLINE_REASON}.
 */
export class DialInStreams {
  private readonly open = new Map<string, Stream>();
  /** Streams sent `stream-open` and not answered yet. */
  private readonly opening = new Map<
    string,
    { resolve: (s: Stream) => void; reject: (e: Error) => void; stream: Stream }
  >();
  private ended = false;

  constructor(
    private readonly deviceId: string,
    private readonly transport: DialInStreamTransport,
    /** How long the machine has to answer an open ({@link STREAM_OPEN_TIMEOUT_MS}). */
    private readonly openTimeoutMs: () => number = () => STREAM_OPEN_TIMEOUT_MS,
  ) {}

  /**
   * Opens a stream: sends `stream-open` with `body` and resolves once the machine answered
   * `stream-opened` ok. A refusal rejects with the machine's error; `signal` bounds the opening
   * only (an abort sends `stream-close` and rejects with the signal's reason), and so does the
   * kernel's own deadline ({@link STREAM_OPEN_TIMEOUT_MS}: `stream-close` and a clear error); the
   * socket's close rejects with `DeviceOfflineError`.
   */
  openStream(
    body: unknown,
    signal: AbortSignal,
    current: () => Promise<boolean>,
  ): Promise<DeviceStream> {
    if (this.ended) return Promise.reject(new DeviceOfflineError(this.deviceId));
    signal.throwIfAborted();
    const streamId = randomUUID();
    const text = JSON.stringify({
      type: "stream-open",
      streamId,
      body,
    } satisfies DialInKernelFrame);
    const cap = this.transport.maxFrameBytes();
    if (Buffer.byteLength(text) > cap)
      return Promise.reject(
        new Error(
          `The stream-open frame does not fit the connection's frame capacity of ${cap} bytes; send a smaller target`,
        ),
      );
    const stream = new Stream(
      streamId,
      this.transport,
      (id) => {
        this.open.delete(id);
        const pending = this.opening.get(id);
        this.opening.delete(id);
        pending?.reject(new DeviceOfflineError(this.deviceId));
      },
      current,
    );
    return new Promise<DeviceStream>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const settle = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
      /** The open ends unanswered: the machine is told, the caller gets `error`. */
      const giveUp = (reason: string, error: Error) => {
        if (!this.opening.delete(streamId)) return;
        settle();
        this.transport.send(JSON.stringify({ type: "stream-close", streamId, reason }));
        stream.end(reason);
        reject(error);
      };
      const onAbort = () =>
        giveUp("aborted", signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      this.opening.set(streamId, {
        stream,
        resolve: (s) => {
          settle();
          resolve(s);
        },
        reject: (e) => {
          settle();
          reject(e);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      const timeoutMs = this.openTimeoutMs();
      timer = setTimeout(
        () =>
          giveUp(
            "open timed out",
            new Error(
              `The machine did not answer the stream open within ${timeoutMs} ms; check that its program supports streams and retry`,
            ),
          ),
        timeoutMs,
      );
      if (!this.transport.send(text)) {
        this.opening.delete(streamId);
        settle();
        reject(new DeviceOfflineError(this.deviceId));
      }
    });
  }

  checkAll(): void {
    for (const { stream } of this.opening.values()) void stream.check();
    for (const stream of this.open.values()) void stream.check();
  }

  /** A stream frame from the machine; a frame of a stream that is not open is dropped. */
  onFrame(frame: DialInMachineStreamFrame): void {
    const stream = this.open.get(frame.streamId) ?? this.opening.get(frame.streamId)?.stream;
    stream?.receive(() => this.accept(frame));
  }

  private accept(frame: DialInMachineStreamFrame): void {
    if (frame.type === "stream-opened") {
      const pending = this.opening.get(frame.streamId);
      if (pending === undefined) return;
      this.opening.delete(frame.streamId);
      if (frame.ok) {
        this.open.set(frame.streamId, pending.stream);
        pending.resolve(pending.stream);
      } else {
        pending.stream.end("refused");
        pending.reject(
          new Error(`The machine refused the stream: ${frame.error ?? "no reason given"}`),
        );
      }
      return;
    }
    // a frame racing the stream's close (or of a stream never opened here) has nothing to reach
    this.open.get(frame.streamId)?.onFrame(frame);
  }

  /** A binary `stream-data` message from the machine; one of a stream not open is dropped. */
  onData(streamId: string, data: Uint8Array): void {
    const stream = this.open.get(streamId) ?? this.opening.get(streamId)?.stream;
    stream?.receive(() => this.open.get(streamId)?.onData(data));
  }

  /** The socket closed: every stream ends, every opening fails. */
  closeAll(): void {
    if (this.ended) return;
    this.ended = true;
    for (const [id, p] of this.opening) {
      this.opening.delete(id);
      p.stream.end(STREAM_OFFLINE_REASON);
      p.reject(new DeviceOfflineError(this.deviceId));
    }
    for (const s of [...this.open.values()]) s.end(STREAM_OFFLINE_REASON);
    this.open.clear();
  }
}
