import type {
  ExtensionDuplex,
  ExtensionWebSocket,
  ExtensionWebSocketCloseEvent,
} from "@capybara-hq/plugin-sdk";
import { ISOLATED_STREAM_CHUNK as chunk } from "./child-protocol.js";
import { IsolatedRpcError, RpcByteChunk } from "./rpc.js";

function deny(): never {
  throw new IsolatedRpcError("refused");
}
const limit = 1024 * 1024;

/** A single reservation from before the dial until EOF, cancellation or invocation cleanup. */
export class NetHandle {
  constructor(private project?: (data: string | Uint8Array) => string) {}
  readonly end = new AbortController();
  private ws?: ExtensionWebSocket;
  private duplex?: ExtensionDuplex;
  private writer?: WritableStreamDefaultWriter<Uint8Array>;
  private next?: () => Promise<IteratorResult<Uint8Array | string, unknown>>;
  private pending: Promise<IteratorResult<Uint8Array | string, unknown>> | undefined;
  private closed: { code: number; reason: string; wasClean?: boolean } = { code: 1006, reason: "" };
  private readSequence = 0;
  private writeSequence = 0;
  private reading = false;
  private writing = false;
  private remainder: Buffer | undefined;
  private text = false;
  private assembling: Buffer[] = [];
  private length = 0;
  private encoding: boolean | undefined;

  attach(socket: ExtensionWebSocket | ExtensionDuplex) {
    if (this.end.signal.aborted) {
      socket.close();
      return deny();
    }
    if ("send" in socket) {
      this.ws = socket;
      const iterator = socket[Symbol.asyncIterator]();
      this.next = () => iterator.next();
      socket.addEventListener("close", (event: ExtensionWebSocketCloseEvent) => {
        this.closed = this.project ? { ...event, reason: "" } : event;
      });
    } else {
      this.duplex = socket;
      const reader = socket.readable.getReader();
      this.next = async () => {
        const part = await reader.read();
        return part.done ? { done: true, value: undefined } : part;
      };
      this.writer = socket.writable.getWriter();
    }
  }
  async release() {
    if (this.end.signal.aborted) return;
    this.end.abort();
    this.ws?.close();
    this.duplex?.close();
  }
  async read(sequence: unknown) {
    if (!this.next || this.end.signal.aborted || this.reading || sequence !== this.readSequence)
      return deny();
    this.readSequence++;
    this.reading = true;
    try {
      if (!this.remainder) {
        this.pending ??= this.next();
        let timer: NodeJS.Timeout | undefined;
        const next = await Promise.race([
          this.pending,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), 20000);
            timer.unref();
          }),
        ]).finally(() => clearTimeout(timer));
        if (!next) return { wait: true };
        this.pending = undefined;
        if (next.done)
          return { done: true, close: this.duplex ? await this.duplex.closed : this.closed };
        const value = this.project ? this.project(next.value) : next.value;
        this.text = typeof value === "string";
        this.remainder =
          typeof value === "string"
            ? Buffer.from(value)
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      }
      const bytes = this.remainder.subarray(0, chunk);
      this.remainder = this.remainder.length > chunk ? this.remainder.subarray(chunk) : undefined;
      if (this.end.signal.aborted) return deny();
      const header = { text: this.text, final: !this.remainder };
      return bytes.length ? new RpcByteChunk(header, bytes) : { ...header, empty: true };
    } finally {
      this.reading = false;
    }
  }
  async write(sequence: unknown, flags: unknown, data: unknown) {
    if (
      this.end.signal.aborted ||
      this.writing ||
      sequence !== this.writeSequence ||
      typeof flags !== "number" ||
      ![0, 1, 2, 3].includes(flags) ||
      !(data instanceof Uint8Array) ||
      data.length > chunk
    )
      return deny();
    const text = Boolean(flags & 1),
      final = Boolean(flags & 2);
    if (
      (!final && data.length !== chunk) ||
      this.length + data.length > limit ||
      (this.encoding !== undefined && text !== this.encoding)
    )
      return deny();
    this.writing = true;
    try {
      if (this.writer && flags === 2) {
        this.writeSequence++;
        await this.writer.write(data);
      } else if (this.ws) {
        this.writeSequence++;
        this.encoding = text;
        this.assembling.push(Buffer.from(data));
        this.length += data.length;
        if (final) {
          const payload = Buffer.concat(this.assembling);
          this.assembling = [];
          this.length = 0;
          this.encoding = undefined;
          this.ws.send(text ? new TextDecoder("utf-8", { fatal: true }).decode(payload) : payload);
          await this.ws.drain();
        }
      } else return deny();
      return null;
    } finally {
      this.writing = false;
    }
  }
  close(code: unknown, reason: unknown) {
    if (!this.ws) return this.duplex?.close();
    if (
      typeof code !== "number" ||
      !Number.isInteger(code) ||
      (code !== 1000 && (code < 3000 || code > 4999)) ||
      typeof reason !== "string" ||
      Buffer.byteLength(reason) > 123
    )
      return deny();
    this.ws.close(code, reason);
  }
}
