import type { RouteSocket, RouteSocketMessage } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { closeByKernel, ROUTE_SOCKET_CLOSE } from "../routes/socket.js";
import { ISOLATED_STREAM_CHUNK } from "./child-protocol.js";
import { IsolatedRpcError, RpcByteChunk } from "./rpc.js";

/**
 * The kernel side of one isolated HTTP route invocation beyond its single frames (plan task
 * 3.2b): a request body the child pulls in chunks, a response the child writes in chunks (each
 * write resolves once the kernel's consumer took it, which is the credit), and a WebSocket the
 * child drives. It lives on the invocation (`Invocation.http`), so the invocation's end, its
 * abort or a revocation fences every `http.*` call: a late one finds no invocation and is
 * refused.
 */

/**
 * The longest a child's broker call waits here (for write credit or a socket message): a broker
 * call is unary, so a longer wait answers `{ waiting: true }` and the child asks again.
 */
export const HTTP_EXCHANGE_WAIT_MS = 20_000;

/** Waits for `promise`, answering `{ waiting: true }` after `ms`; rejects when `signal` aborts. */
export async function bounded<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  ms: number,
): Promise<T | { waiting: true }> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<{ waiting: true }>((resolve) => {
        timer = setTimeout(() => resolve({ waiting: true }), ms);
      }),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new IsolatedRpcError("cancelled"));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Messages the child has not received yet; more close the socket (1008). */
const SOCKET_BACKLOG_MAX = 64;
const MAX_HEADERS = 64;

const headerList = z
  .array(z.tuple([z.string().min(1).max(256), z.string().max(8192)]))
  .max(MAX_HEADERS);
const responseHead = z.tuple([z.number().int().min(200).max(599), headerList]);
const closeArgs = z.tuple([z.number().int(), z.string().max(123)]);

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

/** A socket message as it travels to the child: text, or bytes with `{ binary: true }`. */
type Received = { text: string } | { binary: true } | { closed: number; reason: string };

export class HttpExchange {
  private offset = 0;
  private headSet = false;
  private ended = false;
  private resolveHead!: (head: { status: number; headers: [string, string][] }) => void;
  /** Resolves when the child answered the head of a written response. */
  readonly head: Promise<{ status: number; headers: [string, string][] }>;
  /** The written response body, read by the kernel's response path. */
  readonly body: ReadableStream<Uint8Array>;
  private pending: { chunk: Uint8Array; resolve(): void; reject(e: Error): void } | undefined;
  private puller: (() => void) | undefined;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private cancelled = false;
  private readonly backlog: RouteSocketMessage[] = [];
  private receiver: ((m: Received) => void) | undefined;
  private closedWith: { closed: number; reason: string } | undefined;
  private receiving = false;

  constructor(
    /** A request body over the frame limit, already read and validated by the kernel. */
    private readonly requestBody?: Uint8Array,
    /** A `websocket` route's kernel-owned socket. */
    private readonly socket?: RouteSocket,
  ) {
    this.head = new Promise((resolve) => {
      this.resolveHead = resolve;
    });
    // never unhandled: a frame-answered invocation leaves it pending
    this.head.catch(() => {});
    this.body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.controller = controller;
        },
        pull: () =>
          new Promise<void>((resolve) => {
            const take = () => {
              const p = this.pending;
              if (!p) return false;
              this.pending = undefined;
              this.controller.enqueue(p.chunk);
              p.resolve();
              resolve();
              return true;
            };
            if (take() || this.ended) {
              resolve();
              return;
            }
            this.puller = () => {
              this.puller = undefined;
              if (!take()) resolve();
            };
          }),
        cancel: () => {
          this.cancelled = true;
          this.pending?.reject(new IsolatedRpcError("cancelled"));
          this.pending = undefined;
        },
      },
      { highWaterMark: 0 },
    );
    if (socket) {
      socket.onMessage((m) => {
        if (this.receiver) {
          const deliver = this.receiver;
          this.receiver = undefined;
          deliver(this.wire(m));
          return;
        }
        if (this.backlog.length >= SOCKET_BACKLOG_MAX) {
          // the extension does not read
          closeByKernel(socket, ROUTE_SOCKET_CLOSE.policy, "messages not read");
          return;
        }
        this.backlog.push(m);
      });
      socket.onClose((code, reason) => {
        this.closedWith = { closed: code, reason };
        const deliver = this.receiver;
        this.receiver = undefined;
        deliver?.(this.closedWith);
      });
    }
  }

  /** Bytes of a pending binary message, sent beside its `{ binary: true }` marker. */
  private binaryBytes: Uint8Array | undefined;

  private wire(m: RouteSocketMessage): Received {
    if (typeof m === "string") return { text: m };
    this.binaryBytes = m;
    return { binary: true };
  }

  /** `http.read`: the next chunk of the request body, or `{ done: true }`. One read at a time. */
  read(): RpcByteChunk | { done: true } {
    const body = this.requestBody;
    if (!body) return refuse();
    if (this.offset >= body.byteLength) return { done: true };
    const chunk = body.subarray(this.offset, this.offset + ISOLATED_STREAM_CHUNK);
    this.offset += chunk.byteLength;
    return new RpcByteChunk({ done: false }, chunk);
  }

  /** Whether the child answered the head of a written response. */
  get responded(): boolean {
    return this.headSet;
  }

  /** `http.respond`: the head of a written response, once. */
  respond(args: unknown[]): void {
    const parsed = responseHead.safeParse(args);
    if (!parsed.success || this.headSet || this.socket) refuse();
    this.headSet = true;
    const [status, headers] = parsed.data;
    this.resolveHead({ status, headers });
  }

  /** The chunk written last, until the kernel's consumer took it. */
  private taken: Promise<void> | undefined;
  /**
   * A child call waits for write credit (`http.write` or `http.wait`): at most one at a time, so
   * an invocation holds at most one of the lane's wait slots for its writes (#1859 M1).
   */
  private awaitingCredit = false;

  private creditWait(wait: () => Promise<unknown>): Promise<unknown> {
    if (this.awaitingCredit) return refuse();
    this.awaitingCredit = true;
    return wait().finally(() => {
      this.awaitingCredit = false;
    });
  }

  /**
   * `http.write`: one chunk, once the previous one was taken. Resolves when the kernel's consumer
   * took it (the credit), or `{ waiting: true }`: the child then calls `http.wait`.
   */
  write(chunk: unknown, signal: AbortSignal, waitMs: number): Promise<unknown> {
    if (this.awaitingCredit) return refuse();
    const taken = this.put(chunk);
    this.taken = taken;
    taken.catch(() => {});
    return this.creditWait(() => bounded(taken, signal, waitMs));
  }

  /** `http.wait`: waits again for the last chunk to be taken. */
  wait(signal: AbortSignal, waitMs: number): Promise<unknown> {
    const taken = this.taken;
    if (!taken) return refuse();
    return this.creditWait(() => bounded(taken, signal, waitMs));
  }

  private put(chunk: unknown): Promise<void> {
    if (
      !this.headSet ||
      this.ended ||
      this.pending ||
      !(chunk instanceof Uint8Array) ||
      chunk.byteLength === 0 ||
      chunk.byteLength > ISOLATED_STREAM_CHUNK
    )
      return refuse();
    if (this.cancelled) return Promise.reject(new IsolatedRpcError("cancelled"));
    return new Promise<void>((resolve, reject) => {
      this.pending = { chunk, resolve, reject };
      this.puller?.();
    });
  }

  /** `http.end`: the written response is complete. */
  end(): void {
    if (!this.headSet || this.ended || this.pending) refuse();
    this.finish();
  }

  /**
   * The invocation ended: a written response still open ends with it, and every later `http.*`
   * call is refused (the lane also forgets the invocation; this is the exchange's own fence).
   */
  finish(error?: unknown): void {
    this.finished = true;
    if (this.ended) return;
    this.ended = true;
    this.puller?.();
    if (this.cancelled) return;
    try {
      if (error === undefined) this.controller.close();
      else this.controller.error(error);
    } catch {
      // already closed by its consumer
    }
  }

  /** `http.ws.send`: one message to the client (text in `args`, or the bytes beside them). */
  async wsSend(args: unknown[]): Promise<void> {
    const socket = this.socket;
    if (!socket) return refuse();
    const [message] = args;
    if (typeof message !== "string" && !(message instanceof Uint8Array)) return refuse();
    socket.send(message);
  }

  /** `http.ws.receive`: the next client message (bytes beside a binary marker) or the close. */
  async wsReceive(
    signal: AbortSignal,
    waitMs: number,
  ): Promise<Received | RpcByteChunk | { waiting: true }> {
    if (!this.socket || this.receiving) return refuse();
    this.receiving = true;
    try {
      const next = this.backlog.shift();
      const received =
        next !== undefined
          ? this.wire(next)
          : (this.closedWith ??
            (await bounded(
              new Promise<Received>((resolve) => {
                this.receiver = resolve;
              }),
              signal,
              waitMs,
            )));
      if ("waiting" in received) {
        this.receiver = undefined;
        return received;
      }
      if ("binary" in received) {
        const bytes = this.binaryBytes ?? new Uint8Array();
        this.binaryBytes = undefined;
        return new RpcByteChunk(received, bytes);
      }
      return received;
    } finally {
      this.receiver = undefined;
      this.receiving = false;
    }
  }

  /** `http.ws.close`: the extension closes (1000 or 3000–4999, checked by the socket). */
  wsClose(args: unknown[]): void {
    const parsed = closeArgs.safeParse(args);
    if (!this.socket || !parsed.success) refuse();
    try {
      this.socket.close(parsed.data[0], parsed.data[1]);
    } catch {
      refuse();
    }
  }

  /** The invocation ended ({@link finish}): every later call is refused. */
  private finished = false;

  /** Dispatches a `http.*` broker method of this invocation. */
  dispatch(
    name: string,
    args: unknown[],
    signal: AbortSignal,
    waitMs = HTTP_EXCHANGE_WAIT_MS,
  ): unknown {
    if (this.finished || signal.aborted) return refuse();
    switch (name) {
      case "http.read":
        if (args.length !== 0) return refuse();
        return this.read();
      case "http.respond":
        return this.respond(args);
      case "http.write":
        if (args.length !== 1) return refuse();
        return this.write(args[0], signal, waitMs);
      case "http.wait":
        if (args.length !== 0) return refuse();
        return this.wait(signal, waitMs);
      case "http.end":
        if (args.length !== 0) return refuse();
        return this.end();
      case "http.ws.send":
        if (args.length !== 1) return refuse();
        return this.wsSend(args);
      case "http.ws.receive":
        if (args.length !== 0) return refuse();
        return this.wsReceive(signal, waitMs);
      case "http.ws.close":
        return this.wsClose(args);
      default:
        return refuse();
    }
  }
}
