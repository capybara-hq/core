import { AsyncResource } from "node:async_hooks";
import type { RouteSocket, RouteSocketMessage } from "@capybara-hq/plugin-sdk";

/**
 * The kernel-owned socket of a `websocket` extension route (plan task 3.2b): the route's message
 * limits both ways, a ping that ends a silent client, and the close codes the SDK documents.
 */

/** What the kernel uses of a `ws` WebSocket (a fake one in unit tests). */
export interface WsSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | Buffer, opts: { binary: boolean }): void;
  close(code?: number, reason?: string): void;
  ping(): void;
  terminate(): void;
  on(
    event: "message",
    listener: (data: Buffer | ArrayBuffer | Buffer[], binary: boolean) => void,
  ): unknown;
  on(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  on(event: "pong", listener: () => void): unknown;
}

/** The kernel's close codes. */
export const ROUTE_SOCKET_CLOSE = {
  goingAway: 1001,
  policy: 1008,
  tooBig: 1009,
  internal: 1011,
} as const;

/** `ws`'s `OPEN` ready state. */
const OPEN = 1;
/** Seconds between pings; a client that answered none since the previous ping is dropped. */
export const ROUTE_SOCKET_PING_MS = 30_000;
/** Client messages held until the handler listens; more close the socket (1008). */
const EARLY_MESSAGES_MAX = 64;
/** Unsent bytes past this many messages' worth: the client is not reading (1008). */
const BUFFERED_MESSAGES_MAX = 16;
/** A close reason is at most 123 bytes (RFC 6455 §5.5). */
const REASON_BYTES_MAX = 123;

export interface RouteSocketLimits {
  messageBytes: number;
  messagesPerSecond: number;
}

/** A per-second message counter. */
function rateWindow(perSecond: number, now: () => number): () => boolean {
  let start = 0;
  let count = 0;
  return () => {
    const t = now();
    if (t - start >= 1000) {
      start = t;
      count = 0;
    }
    count += 1;
    return count <= perSecond;
  };
}

function shortReason(reason: string): string {
  const bytes = Buffer.from(reason, "utf8");
  if (bytes.byteLength <= REASON_BYTES_MAX) return reason;
  // cut on a character boundary
  return new TextDecoder().decode(bytes.subarray(0, REASON_BYTES_MAX)).replace(/�+$/, "");
}

/**
 * Wraps an accepted `ws` socket for an extension. Listeners run in the async context they were
 * registered in (the request's org scope). Returns the socket and `end`, the kernel's own close
 * (life over, route withdrawn, shutdown, handler failure).
 */
export function createRouteSocket(
  ws: WsSocket,
  limits: RouteSocketLimits,
  opts: { pingMs?: number; now?: () => number } = {},
): { socket: RouteSocket; end(code: number, reason: string): void } {
  const now = opts.now ?? Date.now;
  const ac = new AbortController();
  const messageListeners: ((m: RouteSocketMessage) => void)[] = [];
  const closeListeners: ((code: number, reason: string) => void)[] = [];
  const early: RouteSocketMessage[] = [];
  const inbound = rateWindow(limits.messagesPerSecond, now);
  const outbound = rateWindow(limits.messagesPerSecond, now);
  /** The kernel or the extension asked to close: no more messages either way. */
  let closing = false;
  let alive = true;

  const end = (code: number, reason: string) => {
    if (closing) return;
    closing = true;
    ws.close(code, shortReason(reason));
  };
  const deliver = (message: RouteSocketMessage) => {
    for (const listener of messageListeners) {
      if (closing) return;
      try {
        listener(message);
      } catch {
        end(ROUTE_SOCKET_CLOSE.internal, "handler failed");
        return;
      }
    }
  };

  const ping = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    ws.ping();
  }, opts.pingMs ?? ROUTE_SOCKET_PING_MS);
  ping.unref?.();

  ws.on("pong", () => {
    alive = true;
  });
  ws.on("message", (data, binary) => {
    alive = true;
    if (closing) return;
    let bytes: Buffer;
    if (Array.isArray(data)) {
      bytes = Buffer.concat(data);
    } else if (Buffer.isBuffer(data)) {
      bytes = data;
    } else {
      bytes = Buffer.from(data);
    }
    if (bytes.byteLength > limits.messageBytes) {
      end(ROUTE_SOCKET_CLOSE.tooBig, "message too big");
      return;
    }
    if (!inbound()) {
      end(ROUTE_SOCKET_CLOSE.policy, "too many messages");
      return;
    }
    const message: RouteSocketMessage = binary
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : bytes.toString("utf8");
    if (messageListeners.length > 0) {
      deliver(message);
      return;
    }
    if (early.length >= EARLY_MESSAGES_MAX) {
      end(ROUTE_SOCKET_CLOSE.policy, "messages not read");
      return;
    }
    early.push(message);
  });
  ws.on("close", (code, reason) => {
    closing = true;
    clearInterval(ping);
    ac.abort();
    const text = reason.toString("utf8");
    for (const listener of closeListeners.splice(0)) {
      try {
        listener(code, text);
      } catch {
        // the socket is gone; a failing listener changes nothing
      }
    }
  });

  const socket: RouteSocket = {
    signal: ac.signal,
    send(message) {
      if (closing || ws.readyState !== OPEN) return;
      const binary = typeof message !== "string";
      const size = binary ? message.byteLength : Buffer.byteLength(message, "utf8");
      if (size > limits.messageBytes) {
        end(ROUTE_SOCKET_CLOSE.tooBig, "message too big");
        return;
      }
      if (!outbound()) {
        end(ROUTE_SOCKET_CLOSE.policy, "too many messages");
        return;
      }
      if (ws.bufferedAmount + size > limits.messageBytes * BUFFERED_MESSAGES_MAX) {
        end(ROUTE_SOCKET_CLOSE.policy, "client not reading");
        return;
      }
      ws.send(
        binary ? Buffer.from(message.buffer, message.byteOffset, message.byteLength) : message,
        {
          binary,
        },
      );
    },
    close(code = 1000, reason = "") {
      if (code !== 1000 && (code < 3000 || code > 4999 || !Number.isInteger(code))) {
        throw new RangeError("A route socket closes with 1000 or a code from 3000 to 4999");
      }
      end(code, reason);
    },
    onMessage(listener) {
      messageListeners.push(AsyncResource.bind(listener));
      if (messageListeners.length === 1 && early.length > 0) {
        for (const message of early.splice(0)) deliver(message);
      }
    },
    onClose(listener) {
      if (ac.signal.aborted) return;
      closeListeners.push(AsyncResource.bind(listener));
    },
  };
  Object.defineProperty(socket, KERNEL_CLOSE, { value: end });
  return { socket, end };
}

/** The kernel's own close of a socket it created (any code); never on the SDK surface. */
const KERNEL_CLOSE = Symbol("kernelClose");

/** Closes a kernel-created socket with a kernel close code (1001, 1008, …). */
export function closeByKernel(socket: RouteSocket, code: number, reason: string): void {
  const end = (socket as unknown as Record<symbol, ((c: number, r: string) => void) | undefined>)[
    KERNEL_CLOSE
  ];
  if (end) end(code, reason);
  else socket.close(1000, reason);
}
