import type { RouteSocket, RouteSocketMessage } from "@capybara-hq/plugin-sdk";
import { ISOLATED_STREAM_CHUNK } from "./child-protocol.js";
import type { InvokeBroker } from "./child-streams.js";
import type { HttpResponseWriter } from "./codecs/http.js";
import { RpcByteChunk } from "./rpc.js";

/**
 * The child side of an isolated HTTP route invocation beyond its single frames (plan task
 * 3.2b): the kernel holds the request body, the response consumer and the socket
 * (`http-exchange.ts`); the child reaches them only through `http.*` broker calls of the current
 * invocation.
 */

type Waiting = { waiting: true };
const waiting = (value: unknown): value is Waiting =>
  typeof value === "object" && value !== null && (value as Waiting).waiting === true;

/** Pulls the next chunk of a body over the frame limit (`http.read`); null at its end. */
export function bodyPuller(broker: InvokeBroker): () => Promise<Uint8Array | null> {
  return async () => {
    const part = await broker<RpcByteChunk | { done: true }>("http", "read", []);
    if (part instanceof RpcByteChunk) {
      if (part.bytes.byteLength === 0 || part.bytes.byteLength > ISOLATED_STREAM_CHUNK)
        throw new Error("The kernel exceeded the body chunk");
      return part.bytes;
    }
    if ((part as { done?: unknown })?.done !== true)
      throw new Error("The kernel sent an invalid body");
    return null;
  };
}

/** Writes a response through the kernel: each write resolves once the kernel took it. */
export function responseWriter(broker: InvokeBroker): HttpResponseWriter {
  return {
    async respond(status, headers) {
      await broker("http", "respond", [status, headers]);
    },
    async write(chunk) {
      let reply = await broker<unknown>("http", "write", [], undefined, chunk);
      while (waiting(reply)) reply = await broker<unknown>("http", "wait", []);
    },
    async end() {
      await broker("http", "end", []);
    },
  };
}

/** Client messages held until the handler listens; more end the socket. */
const EARLY_MESSAGES_MAX = 64;

/**
 * A `RouteSocket` for an isolated handler: sends, closes and receives through the kernel's
 * socket. `closed` resolves once the kernel reported the socket closed (the invocation then
 * answers).
 */
export function childRouteSocket(broker: InvokeBroker): {
  socket: RouteSocket;
  closed: Promise<void>;
} {
  const ac = new AbortController();
  const messageListeners: ((m: RouteSocketMessage) => void)[] = [];
  const closeListeners: ((code: number, reason: string) => void)[] = [];
  const early: RouteSocketMessage[] = [];
  let sending: Promise<unknown> = Promise.resolve();
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const deliver = (message: RouteSocketMessage) => {
    for (const listener of messageListeners) listener(message);
  };
  const finish = (code: number, reason: string) => {
    if (ac.signal.aborted) return;
    ac.abort();
    for (const listener of closeListeners.splice(0)) {
      try {
        listener(code, reason);
      } catch {
        // the socket is gone; a failing listener changes nothing
      }
    }
    resolveClosed();
  };

  void (async () => {
    try {
      for (;;) {
        const reply = await broker<unknown>("http", "ws.receive", []);
        if (waiting(reply)) continue;
        let message: RouteSocketMessage;
        if (reply instanceof RpcByteChunk) {
          message = reply.bytes;
        } else if (typeof reply === "object" && reply !== null && "text" in reply) {
          message = String((reply as { text: unknown }).text);
        } else if (typeof reply === "object" && reply !== null && "closed" in reply) {
          const { closed: code, reason } = reply as { closed: unknown; reason: unknown };
          finish(Number(code), String(reason));
          return;
        } else {
          throw new Error("The kernel sent an invalid socket message");
        }
        if (messageListeners.length > 0) deliver(message);
        else if (early.length < EARLY_MESSAGES_MAX) early.push(message);
        else throw new Error("The handler does not read its socket");
      }
    } catch {
      // the invocation ended or the kernel refused: the socket is over for this handler
      finish(1006, "");
    }
  })();

  const socket: RouteSocket = {
    signal: ac.signal,
    send(message) {
      if (ac.signal.aborted) return;
      const binary = typeof message !== "string";
      // in order, one at a time; a failed send means the socket is closing
      sending = sending
        .then(() =>
          binary
            ? broker("http", "ws.send", [], undefined, message)
            : broker("http", "ws.send", [message]),
        )
        .catch(() => {});
    },
    close(code = 1000, reason = "") {
      if (code !== 1000 && (code < 3000 || code > 4999 || !Number.isInteger(code))) {
        throw new RangeError("A route socket closes with 1000 or a code from 3000 to 4999");
      }
      if (ac.signal.aborted) return;
      sending = sending.then(() => broker("http", "ws.close", [code, reason])).catch(() => {});
    },
    onMessage(listener) {
      messageListeners.push(listener);
      if (messageListeners.length === 1) for (const m of early.splice(0)) deliver(m);
    },
    onClose(listener) {
      if (!ac.signal.aborted) closeListeners.push(listener);
    },
  };
  return { socket, closed };
}
