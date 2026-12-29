import type { Socket } from "node:net";
import type {
  ExtensionWebSocket,
  ExtensionWebSocketCloseEvent,
  ExtensionWebSocketData,
  ExtensionWebSocketErrorEvent,
  ExtensionWebSocketEventMap,
  ExtensionWebSocketMessageEvent,
  ExtensionWebSocketOpenEvent,
} from "@capybara-hq/plugin-sdk";
import WebSocket, { type RawData } from "ws";
import type { UpgradeCloseReason } from "../infra/metrics/kernel-metrics.js";
import {
  bucketDelay,
  type ConnectionGuard,
  type HandshakeOutcome,
  isRedirect,
  type KernelClose,
  UPGRADE_BUFFER_BYTES,
} from "./upgrade.js";

/**
 * The WebSocket side of the upgrade connector (plan task 3.1c): the handshake over a socket
 * `upgrade.ts` connected to the checked addresses (`ws` checks the 101, `Sec-WebSocket-Accept`,
 * the subprotocol; no extension is offered or accepted), then {@link KernelWebSocket}, the
 * WHATWG-shaped object the extension gets.
 */

/** How long a kernel close waits for the peer's close frame before it drops the socket. */
const CLOSE_TIMEOUT_MS = 5_000;

/**
 * The opening handshake over `socket` (already connected, TLS included). A 3xx with a Location is
 * returned as a redirect; any other non-101 answer, a bad `Sec-WebSocket-Accept`, an unexpected
 * subprotocol or extension rejects. `signal` (the hop's deadline included) stops it. A completed
 * handshake returns the socket paused, so nothing it receives is emitted before
 * {@link KernelWebSocket} listens (its constructor resumes it).
 */
export function websocketHandshake(
  socket: Socket,
  url: URL,
  init: { protocols: string[]; headers: Headers; maxPayload: number },
  signal: AbortSignal,
): Promise<HandshakeOutcome<WebSocket>> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    for (const [name, value] of init.headers) headers[name] = value;
    let ws: WebSocket;
    try {
      // a copy: ws rewrites an http(s) URL object it is given to ws(s) in place
      ws = new WebSocket(new URL(url.href), init.protocols, {
        createConnection: () => socket,
        followRedirects: false,
        perMessageDeflate: false,
        maxPayload: init.maxPayload,
        headers,
        closeTimeout: CLOSE_TIMEOUT_MS,
      } as WebSocket.ClientOptions);
    } catch (e) {
      socket.destroy();
      reject(e);
      return;
    }
    let settled = false;
    const finish = (error: unknown, outcome?: HandshakeOutcome<WebSocket>) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      ws.off("open", onOpen);
      ws.off("error", onError);
      if (error) {
        // terminate() during the handshake emits an error of its own: nobody listens any more
        ws.on("error", () => {});
        ws.terminate();
        socket.destroy();
        reject(error);
      } else resolve(outcome as HandshakeOutcome<WebSocket>);
    };
    const onAbort = () => finish(signal.reason ?? new Error("aborted"));
    // Paused until KernelWebSocket listens: frames that came with the handshake's answer (a
    // Slack Socket Mode server flushes queued envelopes right behind it) would otherwise be
    // emitted while nobody listens yet, and lost (plugins#546)
    const onOpen = () => {
      ws.pause();
      finish(null, { kind: "done", value: ws });
    };
    const onError = (e: Error) => finish(new Error(`The WebSocket handshake failed: ${e.message}`));
    ws.on("unexpected-response", (req, res) => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      res.resume();
      req.destroy();
      socket.destroy();
      if (isRedirect(status, location)) finish(null, { kind: "redirect", status, location });
      else finish(new Error(`The WebSocket handshake was answered with HTTP ${status}`));
    });
    ws.once("open", onOpen);
    ws.on("error", onError);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

type Listener<K extends keyof ExtensionWebSocketEventMap> = (
  event: ExtensionWebSocketEventMap[K],
) => void;

/** `ws`'s binary payload as one Uint8Array. */
function bytesOf(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * The extension's WebSocket over an open `ws` socket. Messages go to the event listeners as they
 * arrive and are also queued for the async iterator while one runs or no message listener is set
 * (so none is lost before the extension starts reading); while more than
 * {@link UPGRADE_BUFFER_BYTES} are queued, or the byte bucket is empty, the kernel stops reading
 * from the network. `send` checks the message size and the byte ceilings, waits for the bucket
 * (the message stays queued in `bufferedAmount`), and throws past {@link UPGRADE_BUFFER_BYTES}
 * unsent.
 */
export class KernelWebSocket implements ExtensionWebSocket {
  readonly CONNECTING = 0 as const;
  readonly OPEN = 1 as const;
  readonly CLOSING = 2 as const;
  readonly CLOSED = 3 as const;
  readonly extensions = "";
  binaryType: "arraybuffer" | "nodebuffer" | "blob" = "arraybuffer";
  onopen: ((event: ExtensionWebSocketOpenEvent) => void) | null = null;
  onmessage: ((event: ExtensionWebSocketMessageEvent) => void) | null = null;
  onclose: ((event: ExtensionWebSocketCloseEvent) => void) | null = null;
  onerror: ((event: ExtensionWebSocketErrorEvent) => void) | null = null;

  private readonly listeners = new Map<string, Set<Listener<never>>>();
  private readonly onceListeners = new WeakSet<Listener<never>>();
  private readonly queue: ExtensionWebSocketData[] = [];
  private queuedBytes = 0;
  private iterating = 0;
  private wake: (() => void) | undefined;
  private readPaused = false;
  private bucketPaused = false;
  private pendingSend = 0;
  private sendChain: Promise<void> = Promise.resolve();
  private drains: (() => void)[] = [];
  private state: 1 | 2 | 3 = 1;
  private kernelClosed: KernelClose | undefined;
  private callerClosed = false;
  private readonly ended = new AbortController();
  private readonly guard: ConnectionGuard;

  constructor(
    private readonly ws: WebSocket,
    readonly url: string,
    guard: (close: (close: KernelClose) => void, ping: () => void) => ConnectionGuard,
    private readonly onClosed: (why: UpgradeCloseReason) => void,
  ) {
    this.guard = guard(
      (close) => this.closeByKernel(close),
      () => {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.ping();
      },
    );
    ws.on("message", (data, isBinary) => this.received(data, isBinary));
    ws.on("pong", () => this.guard.pong());
    ws.on("ping", () => this.guard.serverPing());
    ws.on("error", (error) => {
      // a received message over maxPayload: ws closes with 1009, which the kernel reports
      if ((error as { code?: unknown }).code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") {
        this.kernelClosed ??= { code: 1009, reason: "message too big", why: "too_big" };
      }
      this.dispatch("error", { type: "error", error, message: error.message });
    });
    ws.on("close", (code, reason) => this.closed(code, reason.toString()));
    this.guard.start();
    // the handshake paused the socket until these listeners were in place
    this.resumeIfRoom();
  }

  get protocol(): string {
    return this.ws.protocol;
  }

  get readyState(): 0 | 1 | 2 | 3 {
    return this.state;
  }

  get bufferedAmount(): number {
    return this.pendingSend + this.ws.bufferedAmount;
  }

  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    if (this.state !== 1) throw new Error("The WebSocket is not open");
    let payload: string | Uint8Array;
    if (typeof data === "string") payload = data;
    else if (data instanceof ArrayBuffer) payload = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) {
      payload = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else throw new TypeError("Send a string, an ArrayBuffer or bytes (not a Blob)");
    const size = typeof payload === "string" ? Buffer.byteLength(payload) : payload.byteLength;
    if (size > this.guard.policy.maxMessageBytes) {
      this.closeByKernel({ code: 1009, reason: "message too big", why: "too_big" });
      throw new Error(
        `The message (${size} bytes) is larger than net.upgrades.maxMessageBytes (${this.guard.policy.maxMessageBytes}); the connection was closed`,
      );
    }
    if (this.bufferedAmount + size > UPGRADE_BUFFER_BYTES && this.bufferedAmount > 0) {
      throw new Error("More than 1 MiB is waiting to be sent: await drain() before sending more");
    }
    const wait = this.guard.sending(size);
    if (wait < 0) throw new Error("The WebSocket was closed: its sent byte limit is reached");
    this.pendingSend += size;
    this.sendChain = this.sendChain.then(async () => {
      await bucketDelay(wait, this.ended.signal);
      if (this.ws.readyState === WebSocket.OPEN) {
        await new Promise<void>((resolve) => {
          this.ws.send(payload, { binary: typeof payload !== "string" }, () => resolve());
        });
      }
      this.pendingSend -= size;
      this.settleDrains();
    });
  }

  drain(): Promise<void> {
    if (this.bufferedAmount === 0 || this.state === 3) return Promise.resolve();
    return new Promise((resolve) => this.drains.push(resolve));
  }

  close(code = 1000, reason = ""): void {
    if (code !== 1000 && (code < 3000 || code > 4999)) {
      throw new RangeError("The close code must be 1000 or between 3000 and 4999");
    }
    if (Buffer.byteLength(reason) > 123) throw new SyntaxError("The close reason is too long");
    if (this.state !== 1) return;
    this.callerClosed = true;
    this.state = 2;
    this.ws.close(code, reason);
  }

  addEventListener<K extends keyof ExtensionWebSocketEventMap>(
    type: K,
    listener: Listener<K>,
    options?: { once?: boolean },
  ): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as Listener<never>);
    if (options?.once) this.onceListeners.add(listener as Listener<never>);
  }

  removeEventListener<K extends keyof ExtensionWebSocketEventMap>(
    type: K,
    listener: Listener<K>,
  ): void {
    this.listeners.get(type)?.delete(listener as Listener<never>);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<ExtensionWebSocketData> {
    this.iterating++;
    try {
      for (;;) {
        const next = this.queue.shift();
        if (next !== undefined) {
          this.queuedBytes -= typeof next === "string" ? Buffer.byteLength(next) : next.byteLength;
          this.resumeIfRoom();
          yield next;
          continue;
        }
        if (this.state === 3) {
          if (this.kernelClosed !== undefined && this.kernelClosed.why !== "retired") {
            throw new Error(
              `The WebSocket was closed by the kernel (${this.kernelClosed.code} ${this.kernelClosed.reason})`,
            );
          }
          return;
        }
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
    } finally {
      this.iterating--;
    }
  }

  /** Ends the connection with a kernel close code (revocation, retirement, a ceiling). */
  closeByKernel(close: KernelClose): void {
    if (this.state === 3) return;
    this.kernelClosed ??= close;
    this.state = 2;
    this.ended.abort();
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close(close.code, close.reason);
    else this.ws.terminate();
    // A revocation never waits for the peer: the socket goes after the close frame is sent
    setTimeout(() => this.ws.terminate(), CLOSE_TIMEOUT_MS).unref();
  }

  private received(data: RawData, isBinary: boolean): void {
    if (this.state === 3) return;
    const bytes = isBinary ? bytesOf(data) : undefined;
    const size = bytes?.byteLength ?? (Array.isArray(data) ? 0 : (data as Buffer).byteLength);
    const wait = this.guard.received(size);
    if (wait < 0) return;
    const text = bytes === undefined ? data.toString() : undefined;
    const value: ExtensionWebSocketData = text ?? (bytes as Uint8Array);
    const hasListener = this.onmessage !== null || (this.listeners.get("message")?.size ?? 0) > 0;
    if (this.iterating > 0 || !hasListener) {
      this.queue.push(value);
      this.queuedBytes += size;
      this.wake?.();
      this.wake = undefined;
    }
    if (hasListener) {
      const payload =
        text ??
        (this.binaryType === "arraybuffer"
          ? (bytes as Uint8Array).slice().buffer
          : Buffer.from(bytes as Uint8Array));
      this.dispatch("message", { type: "message", data: payload });
    }
    if (this.queuedBytes > UPGRADE_BUFFER_BYTES && !this.readPaused) {
      this.readPaused = true;
      this.ws.pause();
    }
    if (wait > 0 && !this.bucketPaused) {
      this.bucketPaused = true;
      this.ws.pause();
      void bucketDelay(wait, this.ended.signal).then(() => {
        this.bucketPaused = false;
        this.resumeIfRoom();
      });
    }
  }

  private resumeIfRoom(): void {
    if (this.readPaused && this.queuedBytes <= UPGRADE_BUFFER_BYTES / 2) this.readPaused = false;
    if (!this.readPaused && !this.bucketPaused && this.ws.isPaused) this.ws.resume();
  }

  private closed(code: number, reason: string): void {
    if (this.state === 3) return;
    this.state = 3;
    this.guard.stop();
    this.ended.abort();
    const kernel = this.kernelClosed;
    let why: UpgradeCloseReason;
    if (kernel !== undefined) why = kernel.why;
    else if (code === 1009) why = "too_big";
    else why = this.callerClosed ? "caller" : "peer";
    if (kernel === undefined && code === 1009) {
      this.kernelClosed = { code, reason: "message too big", why: "too_big" };
    }
    const shown = kernel?.code ?? code;
    this.settleDrains(true);
    this.wake?.();
    this.wake = undefined;
    this.onClosed(why);
    this.dispatch("close", {
      type: "close",
      code: shown,
      reason: kernel?.reason ?? reason,
      wasClean: kernel === undefined && code !== 1006,
    });
  }

  private settleDrains(all = false): void {
    if (!all && this.bufferedAmount > 0) return;
    const waiting = this.drains;
    this.drains = [];
    for (const resolve of waiting) resolve();
  }

  private dispatch<K extends keyof ExtensionWebSocketEventMap>(
    type: K,
    event: ExtensionWebSocketEventMap[K],
  ): void {
    const handler = this[`on${type}` as `on${K}`] as Listener<K> | null;
    const call = (listener: Listener<K>) => {
      try {
        listener(event);
      } catch {
        // a throwing listener never stops the kernel's delivery to the others
      }
    };
    if (handler) call(handler);
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      if (this.onceListeners.has(listener)) this.listeners.get(type)?.delete(listener);
      call(listener as Listener<K>);
    }
  }
}
