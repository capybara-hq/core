import type {
  ExtensionUpgradeInit,
  ExtensionUpgradeResult,
  ExtensionWebSocket,
  ExtensionWebSocketData,
  ExtensionWebSocketEventMap,
  ExtensionWebSocketOptions,
} from "@capybara-hq/plugin-sdk";
import { type LinkedSignal, linkSignals } from "../../linked-signal.js";
import { ISOLATED_STREAM_CHUNK as chunk } from "./child-protocol.js";
import type { InvokeBroker } from "./child-streams.js";
import { RpcByteChunk } from "./rpc.js";

type Close = ExtensionWebSocketEventMap["close"];
type Part =
  | RpcByteChunk<{ text: boolean; final: boolean }>
  | { empty: true; text: boolean; final: true }
  | { wait: true }
  | { done: true; close: Close };
const limit = 1024 * 1024;
class Port {
  private rx = 0;
  private tx = 0;
  constructor(
    readonly call: InvokeBroker,
    readonly id: string,
    readonly link: LinkedSignal,
  ) {
    link.signal.addEventListener("abort", () => this.release(), { once: true });
  }
  release() {
    this.link.dispose();
    void this.call("net", "close", [this.id]).catch(() => {});
  }
  async receive(): Promise<ExtensionWebSocketData | Close> {
    const parts: Buffer[] = [];
    let length = 0;
    for (;;) {
      const result = await this.call<Part>(
        "net",
        "receive",
        [this.id, this.rx++],
        this.link.signal,
      );
      if ("wait" in result) continue;
      if ("done" in result) {
        this.link.dispose();
        return result.close;
      }
      const { text, final } = result instanceof RpcByteChunk ? result.metadata : result;
      if (result instanceof RpcByteChunk) {
        length += result.bytes.length;
        if (length > limit) throw new Error("Socket message too large");
        parts.push(Buffer.from(result.bytes));
      }
      if (final) {
        const bytes = Buffer.concat(parts);
        return text ? bytes.toString() : bytes;
      }
    }
  }
  async send(data: Buffer, text: boolean, raw = false) {
    for (let at = 0; at < data.length || at === 0; at += chunk) {
      const flags = (text ? 1 : 0) + (raw || at + chunk >= data.length ? 2 : 0);
      await this.call(
        "net",
        "send",
        [this.id, this.tx++, flags],
        this.link.signal,
        data.subarray(at, at + chunk),
      );
    }
  }
}

type Events = ExtensionWebSocketEventMap;
type Handler<K extends keyof Events> = (event: Events[K]) => void;

export class ChildSocket implements ExtensionWebSocket {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readonly extensions = "";
  binaryType: ExtensionWebSocket["binaryType"] = "arraybuffer";
  readyState: 1 | 2 | 3 = 1;
  bufferedAmount = 0;
  onopen: Handler<"open"> | null = null;
  onclose: Handler<"close"> | null = null;
  onerror: Handler<"error"> | null = null;
  onmessage: Handler<"message"> | null = null;
  private listeners = new Map<string, Map<Handler<never>, boolean>>();
  private queue: ExtensionWebSocketData[] = [];
  private size = 0;
  private wake: (() => void) | undefined;
  private room: (() => void) | undefined;
  private iterating = false;
  private writes = Promise.resolve();
  private pending = 0;
  constructor(
    private port: Port,
    readonly url: string,
    readonly protocol: string,
  ) {
    void this.pump();
  }
  addEventListener<K extends keyof Events>(type: K, fn: Handler<K>, opts?: { once?: boolean }) {
    let list = this.listeners.get(type);
    if (!list) {
      list = new Map();
      this.listeners.set(type, list);
    }
    list.set(fn, !!opts?.once);
  }
  removeEventListener<K extends keyof Events>(type: K, fn: Handler<K>) {
    this.listeners.get(type)?.delete(fn);
  }
  private emit<K extends keyof Events>(type: K, event: Events[K]) {
    const direct = this[`on${type}`] as Handler<K> | null;
    direct?.call(this, event);
    for (const [listener, once] of this.listeners.get(type) ?? []) {
      if (once) this.listeners.get(type)?.delete(listener);
      (listener as Handler<K>).call(this, event);
    }
  }
  private async pump() {
    let close: Close = { type: "close", code: 1006, reason: "", wasClean: false };
    const signal = this.port.link.signal;
    const resume = () => this.room?.();
    signal.addEventListener("abort", resume, { once: true });
    try {
      while (!signal.aborted) {
        const value = await this.port.receive();
        if (typeof value !== "string" && !(value instanceof Uint8Array)) {
          close = value;
          break;
        }
        const listening = this.onmessage || this.listeners.get("message")?.size;
        if (this.iterating || !listening) {
          this.size += Buffer.byteLength(value);
          this.queue.push(value);
          this.wake?.();
        }
        if (listening)
          this.emit("message", {
            type: "message",
            data:
              typeof value === "string" || this.binaryType !== "arraybuffer"
                ? value
                : new Uint8Array(value).buffer,
          });
        if (!signal.aborted && (this.size >= limit || this.queue.length >= 1024))
          await new Promise<void>((r) => {
            this.room = r;
          });
      }
    } catch {
      this.port.release();
      const message = "Socket closed";
      this.emit("error", { type: "error", error: new Error(message), message });
    } finally {
      signal.removeEventListener("abort", resume);
      this.readyState = 3;
      this.wake?.();
      this.emit("close", close);
    }
  }
  async *[Symbol.asyncIterator]() {
    if (this.iterating) throw new Error("Already reading this socket");
    this.iterating = true;
    try {
      for (;;) {
        const next = this.queue.shift();
        if (next !== undefined) {
          this.size -= Buffer.byteLength(next);
          this.room?.();
          yield next;
        } else if (this.readyState === 3) return;
        else
          await new Promise<void>((r) => {
            this.wake = r;
          });
      }
    } finally {
      this.iterating = false;
    }
  }
  send(value: string | ArrayBuffer | ArrayBufferView | Blob) {
    if (this.readyState !== 1) throw new Error("Socket is not open");
    const size = wsPayloadSize(value);
    if (size + this.bufferedAmount > limit || this.pending >= 1024)
      throw new Error("Await drain before sending more");
    const bytes = wsPayloadBytes(value);
    this.pending++;
    this.bufferedAmount += size;
    this.writes = this.writes
      .then(async () =>
        this.port.send(
          bytes instanceof Blob ? Buffer.from(await bytes.arrayBuffer()) : bytes,
          typeof value === "string",
        ),
      )
      .catch(() => this.port.link.abort())
      .finally(() => {
        this.pending--;
        this.bufferedAmount -= size;
      });
  }
  drain() {
    return this.writes;
  }
  close(code = 1000, reason = "") {
    if (
      !Number.isInteger(code) ||
      (code !== 1000 && (code < 3000 || code > 4999)) ||
      Buffer.byteLength(reason) > 123
    )
      throw new RangeError("Invalid close");
    if (this.readyState !== 1) return;
    this.readyState = 2;
    this.room?.();
    void this.writes
      .then(() => this.port.call("net", "disconnect", [this.port.id, code, reason]))
      .catch(() => this.port.link.abort());
  }
}

function wsPayloadSize(value: string | ArrayBuffer | ArrayBufferView | Blob): number {
  if (value instanceof Blob) return value.size;
  if (typeof value === "string") return Buffer.byteLength(value);
  return value.byteLength;
}

function wsPayloadBytes(value: string | ArrayBuffer | ArrayBufferView | Blob): Blob | Buffer {
  if (value instanceof Blob) return value;
  if (typeof value === "string") return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
}
export type Opened = { id: string; url: string; protocol: string };
export function childSocket(call: InvokeBroker, opened: Opened, link: LinkedSignal) {
  return new ChildSocket(new Port(call, opened.id, link), opened.url, opened.protocol);
}
export async function dialSocket(
  call: InvokeBroker,
  current: AbortSignal,
  url: string,
  opts: ExtensionWebSocketOptions = {},
) {
  const { signal, headers, ...init } = opts;
  const link = linkSignals([signal, current]);
  try {
    const opened = await call<Opened>(
      "net",
      "websocket",
      [url, { ...init, headers: [...new Headers(headers)] }],
      link.signal,
    );
    return childSocket(call, opened, link);
  } catch (e) {
    link.dispose();
    throw e;
  }
}
export async function dialUpgrade(
  call: InvokeBroker,
  current: AbortSignal,
  url: string,
  opts: ExtensionUpgradeInit,
): Promise<ExtensionUpgradeResult> {
  const { signal, headers, body, ...init } = opts;
  const link = linkSignals([signal, current]);
  try {
    const result = await call<{ status: number; headers: [string, string][]; id?: string }>(
      "net",
      "upgrade",
      [
        url,
        {
          ...init,
          headers: [...new Headers(headers)],
          ...(body !== undefined && { body: Buffer.from(body).toString("base64") }),
        },
      ],
      link.signal,
    );
    const response = { status: result.status, headers: new Headers(result.headers) };
    if (!result.id) {
      link.dispose();
      return response;
    }
    const port = new Port(call, result.id, link);
    let finish!: (close: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      finish = resolve;
    });
    const close = () => {
      port.release();
      finish({ code: 1000, reason: "" });
    };
    link.signal.addEventListener("abort", () => finish({ code: 1006, reason: "" }), { once: true });
    const readable = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const part = await port.receive();
          if (part instanceof Uint8Array) controller.enqueue(part);
          else if (typeof part !== "string") {
            controller.close();
            finish(part);
          }
        } catch (e) {
          finish({ code: 1006, reason: "" });
          port.release();
          throw e;
        }
      },
      cancel: close,
    });
    const writable = new WritableStream<Uint8Array>({
      write: (data) => port.send(Buffer.from(data), false, true),
      close,
      abort: close,
    });
    return { ...response, socket: { readable, writable, closed, close } };
  } catch (e) {
    link.dispose();
    throw e;
  }
}
