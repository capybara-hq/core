import WebSocket, { type RawData } from "ws";
import { DEVICE_STREAM_MESSAGE_TOO_BIG } from "../dial-in/streams.js";

/**
 * The close codes of a viewer socket (browser use spec §6.2). The panel reconnects with a new
 * ticket after 1001 and 1012; 4401, 4404 and 4409 tell it why the view ended.
 */
export const VIEWER_CLOSE = {
  normal: 1000,
  /** The replica is shutting down: reconnect with a new ticket (another replica serves it). */
  shutdown: 1001,
  /**
   * A viewer message over {@link VIEWER_MAX_MESSAGE_BYTES}, or one the device stream refused as
   * too big for its frame capacity.
   */
  tooBig: 1009,
  /** The kernel failed (the database, a hop that could not connect). */
  internal: 1011,
  /**
   * The device yielded the viewer to a lifecycle change that keeps its instance (a limits change,
   * a rebuild in place): reconnect with a new ticket.
   */
  restart: 1012,
  /** A socket paused longer than {@link VIEWER_PAUSED_LIMIT_MS}: the peer took nothing. */
  stalled: 1013,
  /**
   * No ticket, an unknown or used one, or its record no longer stands (owner, device,
   * extension).
   */
  badTicket: 4401,
  /** The device, its running instance or the service is gone, or the provider cannot stream. */
  gone: 4404,
  /** The device's machine is not connected (`device-offline`). */
  offline: 4409,
} as const;

/**
 * Outgoing backpressure: while a socket has more than this many bytes queued, the next message
 * waits until its write is flushed (the pipe stops pulling from its source).
 */
const SEND_HIGH_WATER_BYTES = 1024 * 1024;
/**
 * Incoming backpressure: a socket with this many bytes received and not yet forwarded is paused
 * (`ws.pause()`, no more reads) until half of them are forwarded.
 */
export const RECEIVE_HIGH_WATER_BYTES = 2 * 1024 * 1024;
/**
 * The largest message a viewer sends towards the service (input events are small). The shared
 * WebSocket scope's `maxPayload` is the dial-in frame limit, so the viewer routes enforce this
 * themselves: a larger message closes the socket with 1009.
 */
export const VIEWER_MAX_MESSAGE_BYTES = 256 * 1024;
/** How often viewer and hop sockets are pinged; two pings without a pong end the socket. */
export const VIEWER_PING_INTERVAL_MS = 20_000;
/**
 * How long a socket may stay paused (its peer not taking what it sends) before it is closed
 * with 1013: a paused socket reads nothing, so neither a pong nor a closed tab would be seen.
 */
export const VIEWER_PAUSED_LIMIT_MS = 30_000;
/**
 * How often an open viewer checks its ticket's record again (`DeviceAccessService.ticketCheck`):
 * an access that lapsed mid-view (the extension switched off, the service no longer declared, the
 * conversation deleted or its owner changed, the provider switched off) ends the view within this
 * time. A timer of the viewer's own socket, cleared with it.
 */
export const VIEWER_RECHECK_MS = 60_000;
/**
 * {@link VIEWER_RECHECK_MS} for a bound isolated stream (`stream-binding.ts`): within the 5 s
 * grant epoch, so a lapsed access ends an isolated view as fast as a revoked grant does.
 */
export const VIEWER_BOUND_RECHECK_MS = 5_000;

/** A WebSocket close reason is at most 123 UTF-8 bytes. */
export const closeReason = (text: string): string => {
  let out = text;
  while (Buffer.byteLength(out) > 123) out = out.slice(0, -1);
  return out;
};

const toBytes = (data: RawData): Uint8Array => {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data as Buffer;
};

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * One end of a pipe as a message stream: `send` resolves when the peer can take more
 * (backpressure), `messages` ends when the end closes.
 */
export interface PipeEnd {
  send(m: Uint8Array): Promise<void>;
  readonly messages: AsyncIterable<Uint8Array>;
}

/** How a {@link WsEnd} watches its socket. */
export interface WsEndOptions {
  /** A received message larger than this closes the socket with 1009 (unset: no own limit). */
  maxMessageBytes?: number;
  /** {@link VIEWER_PING_INTERVAL_MS}. */
  pingIntervalMs: number;
  /** {@link VIEWER_PAUSED_LIMIT_MS}. */
  pausedLimitMs: number;
}

/**
 * A WebSocket (the browser's, a hop in either direction) as a {@link PipeEnd}. Received messages
 * are queued from the moment it is wrapped (nothing is lost while the other end opens); once
 * {@link RECEIVE_HIGH_WATER_BYTES} are queued the socket's reads pause, and a socket paused
 * longer than `pausedLimitMs` is closed (1013). A message over `maxMessageBytes` closes it (1009).
 * The socket is pinged every `pingIntervalMs` (its own timer, cleared with the socket); two
 * pings without a pong while it is reading terminate it, so a closed tab is noticed. A send waits
 * for its flush while the socket's buffer is over {@link SEND_HIGH_WATER_BYTES}, and is dropped
 * once the socket is no longer open (the pipe is ending).
 */
export class WsEnd implements PipeEnd {
  private readonly queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private wake: (() => void) | null = null;
  private pausedAt: number | null = null;
  private missedPongs = 0;
  private ended = false;
  private timer: NodeJS.Timeout | undefined;
  private overLimit = false;
  readonly closed: Promise<{ code: number; reason: string }>;
  readonly messages: AsyncIterable<Uint8Array>;

  constructor(
    readonly ws: WebSocket,
    private readonly opts: WsEndOptions,
  ) {
    ws.on("message", (data: RawData) => {
      const m = toBytes(data);
      if (opts.maxMessageBytes !== undefined && m.byteLength > opts.maxMessageBytes) {
        this.overLimit = true;
        this.close(1009, "message too big");
        return;
      }
      this.queue.push(m);
      this.queuedBytes += m.byteLength;
      if (this.pausedAt === null && this.queuedBytes >= RECEIVE_HIGH_WATER_BYTES) {
        this.pausedAt = Date.now();
        ws.pause();
      }
      this.notify();
    });
    ws.on("pong", () => {
      this.missedPongs = 0;
    });
    // an error is followed by close; without a listener it would be thrown. A message over the
    // socket's own maxPayload is one (ws closes the socket with 1009)
    ws.on("error", (err: Error & { code?: string }) => {
      if (err.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") this.overLimit = true;
    });
    this.closed = new Promise((resolve) => {
      ws.once("close", (code: number, reason: Buffer) => {
        this.ended = true;
        clearInterval(this.timer);
        this.notify();
        resolve({ code, reason: reason.toString("utf8") });
      });
    });
    const watch = () => {
      if (this.timer !== undefined || this.ended) return;
      this.timer = setInterval(() => this.tick(), opts.pingIntervalMs);
      this.timer.unref();
    };
    if (ws.readyState === WebSocket.OPEN) watch();
    else ws.once("open", watch);
    this.messages = {
      [Symbol.asyncIterator]: () => ({
        next: () => this.next(),
      }),
    };
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  /** Whether the socket ended because a received message was over its limit. */
  get tooBig(): boolean {
    return this.overLimit;
  }

  /** Whether the socket's reads are paused (a test seam). */
  get paused(): boolean {
    return this.pausedAt !== null;
  }

  /** The bytes received and not yet taken (a test seam). */
  get pending(): number {
    return this.queuedBytes;
  }

  private tick(): void {
    if (!this.isOpen) return;
    if (this.pausedAt !== null) {
      // a paused socket reads no pong: it gets a bounded time instead
      if (Date.now() - this.pausedAt >= this.opts.pausedLimitMs)
        this.close(1013, "the peer is not taking messages");
      return;
    }
    if (this.missedPongs >= 2) {
      this.ws.terminate();
      return;
    }
    this.missedPongs++;
    this.ws.ping();
  }

  private notify(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  /** The next received message; done once the socket closed and the queue is empty. */
  async next(): Promise<IteratorResult<Uint8Array>> {
    for (;;) {
      const m = this.queue.shift();
      if (m !== undefined) {
        this.queuedBytes -= m.byteLength;
        if (this.pausedAt !== null && this.queuedBytes <= RECEIVE_HIGH_WATER_BYTES / 2) {
          this.pausedAt = null;
          this.missedPongs = 0;
          this.ws.resume();
        }
        return { value: m, done: false };
      }
      if (this.ended) return { value: undefined, done: true };
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  send(m: Uint8Array): Promise<void> {
    if (!this.isOpen) return Promise.resolve();
    if (this.ws.bufferedAmount < SEND_HIGH_WATER_BYTES) {
      this.ws.send(m, { binary: true });
      return Promise.resolve();
    }
    return new Promise((resolve) => this.ws.send(m, { binary: true }, () => resolve()));
  }

  /** Closes the socket (a socket still connecting is dropped); a no-op once closing. */
  close(code: number, reason: string): void {
    const s = this.ws.readyState;
    if (s === WebSocket.CONNECTING) this.ws.terminate();
    else if (s === WebSocket.OPEN) this.ws.close(code, closeReason(reason));
  }
}

/**
 * Forwards every message of `from` to `to`, in order, awaiting each send (backpressure).
 * Resolves with the send error that stopped it, or `undefined` once `from` ended; the caller
 * ends the whole pipe on a failure (a pipe never runs one way only).
 */
export async function pump(
  from: AsyncIterable<Uint8Array>,
  to: PipeEnd,
  admit?: (m: Uint8Array) => Promise<void>,
): Promise<{ failed?: unknown }> {
  try {
    for await (const m of from) {
      if (admit) await admit(m);
      await to.send(m);
    }
    return {};
  } catch (failed) {
    return { failed: failed ?? new Error("send failed") };
  }
}

/**
 * Whether a refused send was a message too big for the stream's frames: the error carries
 * {@link DEVICE_STREAM_MESSAGE_TOO_BIG} as its `code` (the dial-in stream's; a provider's stream
 * may use the same code).
 */
export const isTooBig = (e: unknown): boolean =>
  typeof e === "object" &&
  e !== null &&
  (e as { code?: unknown }).code === DEVICE_STREAM_MESSAGE_TOO_BIG;

/** Resolves once `s` aborts. */
export const abortedOf = (s: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (s.aborted) resolve();
    else s.addEventListener("abort", () => resolve(), { once: true });
  });

export const isElsewhere = (e: unknown): boolean =>
  typeof e === "object" &&
  e !== null &&
  (e as { code?: unknown }).code === "device.stream_elsewhere";
