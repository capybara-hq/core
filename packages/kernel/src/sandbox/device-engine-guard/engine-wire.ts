import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import { GuardRefusal, refuse } from "./reasons.js";

/** The API prefix the guard measures and forwards on (spec §2.5: exactly `/v1.44/`). */
export const DEVICE_ENGINE_API = "/v1.44";
/** The largest JSON response the guard reads for itself (spec §6). */
export const MAX_JSON_RESPONSE = 4 * 1024 * 1024;
const MAX_HEAD = 64 * 1024;
const HIGH_WATER = 1024 * 1024;

/**
 * Buffered reads over one stream, with backpressure: the stream pauses while more than 1 MiB waits
 * unread. EOF in the middle of a read refuses (`engine_closed`).
 */
export class ByteReader {
  private pending: Buffer = Buffer.alloc(0);
  private ended = false;
  private wake: (() => void) | undefined;
  private readonly onData = (chunk: Buffer) => {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    if (this.pending.length > HIGH_WATER) this.stream.pause();
    this.notify();
  };
  private readonly onEnd = () => {
    this.ended = true;
    this.notify();
  };

  constructor(private readonly stream: Readable) {
    stream.on("data", this.onData);
    stream.once("end", this.onEnd);
    stream.once("close", this.onEnd);
    stream.once("error", this.onEnd);
  }

  get buffered() {
    return this.pending.length;
  }

  /** True once the stream ended and every buffered byte was read. */
  get done() {
    return this.ended && this.pending.length === 0;
  }

  private notify() {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private async more(): Promise<boolean> {
    if (this.ended) return false;
    this.stream.resume();
    await new Promise<void>((resolve) => {
      this.wake = resolve;
    });
    return true;
  }

  private consume(size: number): Buffer {
    const out = this.pending.subarray(0, size);
    this.pending = this.pending.subarray(size);
    if (this.pending.length <= HIGH_WATER && !this.ended) this.stream.resume();
    return out;
  }

  /** The bytes before `delimiter` (which is consumed); refuses when it is not within `max`. */
  async readUntil(delimiter: string, max: number): Promise<Buffer> {
    for (;;) {
      const at = this.pending.indexOf(delimiter, 0, "latin1");
      if (at >= 0 && at <= max) {
        const out = this.consume(at);
        this.consume(delimiter.length);
        return Buffer.from(out);
      }
      if (this.pending.length > max + delimiter.length) refuse("engine_response_invalid");
      if (!(await this.more())) refuse("engine_closed");
    }
  }

  async readExact(size: number): Promise<Buffer> {
    while (this.pending.length < size) if (!(await this.more())) refuse("engine_closed");
    return Buffer.from(this.consume(size));
  }

  /** Up to `max` bytes as soon as any are available; undefined at EOF. */
  async readSome(max: number): Promise<Buffer | undefined> {
    while (this.pending.length === 0) if (!(await this.more())) return undefined;
    return Buffer.from(this.consume(Math.min(max, this.pending.length)));
  }

  /** Stops reading and hands back the unread bytes (a tunnel takes the stream over). */
  detach(): Buffer {
    this.stream.off("data", this.onData);
    this.stream.off("end", this.onEnd);
    this.stream.off("close", this.onEnd);
    this.stream.off("error", this.onEnd);
    return this.consume(this.pending.length);
  }
}

export type Framing =
  | { kind: "length"; length: number }
  | { kind: "chunked" }
  | { kind: "close" }
  | { kind: "none" }
  | { kind: "upgrade" };

export interface ResponseHead {
  status: number;
  /** Lower-case name to value; the framing headers are known to be single. */
  headers: Map<string, string>;
  rawHeaders: [string, string][];
  framing: Framing;
}

const STATUS_LINE = /^HTTP\/1\.1 ([1-5][0-9]{2})(?: [\t\x20-\x7e]*)?$/;
const HEADER_LINE =
  /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[\t ]*((?:[\x21-\x7e](?:[\t\x20-\x7e]*[\x21-\x7e])?)?)[\t ]*$/;

function parseResponseHeaders(lines: readonly string[]): {
  headers: Map<string, string>;
  rawHeaders: [string, string][];
  counts: Map<string, number>;
} {
  const headers = new Map<string, string>();
  const rawHeaders: [string, string][] = [];
  const counts = new Map<string, number>();
  for (const line of lines) {
    const match = HEADER_LINE.exec(line);
    if (!match) refuse("engine_response_invalid");
    const name = match[1] as string;
    const value = match[2] ?? "";
    const lower = name.toLowerCase();
    counts.set(lower, (counts.get(lower) ?? 0) + 1);
    headers.set(lower, value);
    rawHeaders.push([name, value]);
  }
  return { headers, rawHeaders, counts };
}

function resolveResponseFraming(
  code: number,
  length: string | undefined,
  coding: string | undefined,
): Framing {
  if (code === 101) return { kind: "upgrade" };
  if (code < 200) refuse("engine_response_invalid");
  if (code === 204 || code === 304) {
    if (coding !== undefined || (length !== undefined && Number(length) !== 0)) {
      refuse("engine_response_invalid");
    }
    return { kind: "none" };
  }
  if (coding !== undefined) return { kind: "chunked" };
  if (length !== undefined) return { kind: "length", length: Number(length) };
  return { kind: "close" };
}

/**
 * An HTTP/1.1 response head with unambiguous framing: CRLF lines only, no folding, at most one
 * Content-Length (digits only) and at most one Transfer-Encoding (exactly `chunked`), never both.
 */
export async function readResponseHead(reader: ByteReader): Promise<ResponseHead> {
  const block = (await reader.readUntil("\r\n\r\n", MAX_HEAD)).toString("latin1");
  const [statusLine = "", ...lines] = block.split("\r\n");
  const status = STATUS_LINE.exec(statusLine);
  if (!status) refuse("engine_response_invalid");
  const { headers, rawHeaders, counts } = parseResponseHeaders(lines);
  const code = Number(status[1]);
  const length = headers.get("content-length");
  const coding = headers.get("transfer-encoding");
  if ((counts.get("content-length") ?? 0) > 1 || (counts.get("transfer-encoding") ?? 0) > 1)
    refuse("engine_response_invalid");
  if (length !== undefined && coding !== undefined) refuse("engine_response_invalid");
  if (length !== undefined && !/^[0-9]{1,15}$/.test(length)) refuse("engine_response_invalid");
  if (coding !== undefined && coding.toLowerCase() !== "chunked") refuse("engine_response_invalid");
  const framing = resolveResponseFraming(code, length, coding);
  return { status: code, headers, rawHeaders, framing };
}

async function* readExactChunks(reader: ByteReader, size: number): AsyncGenerator<Buffer> {
  let left = size;
  while (left > 0) {
    const chunk = await reader.readSome(Math.min(left, 64 * 1024));
    if (!chunk) refuse("engine_closed");
    left -= chunk.length;
    yield chunk;
  }
}

async function* readChunkedBody(
  reader: ByteReader,
  count: (size: number) => void,
): AsyncGenerator<Buffer> {
  for (;;) {
    const line = (await reader.readUntil("\r\n", 8)).toString("latin1");
    if (!/^[0-9a-fA-F]{1,8}$/.test(line)) refuse("engine_response_invalid");
    const size = Number.parseInt(line, 16);
    if (size === 0) {
      if ((await reader.readExact(2)).toString("latin1") !== "\r\n") {
        refuse("engine_response_invalid");
      }
      return;
    }
    count(size);
    yield* readExactChunks(reader, size);
    if ((await reader.readExact(2)).toString("latin1") !== "\r\n") {
      refuse("engine_response_invalid");
    }
  }
}

/**
 * The body as it arrives, at most `max` bytes in total for the bounded framings. A chunked body
 * takes no chunk extensions and no trailers; a close-delimited one runs to EOF.
 */
export async function* bodyChunks(
  reader: ByteReader,
  framing: Framing,
  max = Number.POSITIVE_INFINITY,
): AsyncGenerator<Buffer> {
  let total = 0;
  const count = (size: number) => {
    total += size;
    if (total > max) refuse("engine_response_invalid");
  };
  if (framing.kind === "length") {
    count(framing.length);
    yield* readExactChunks(reader, framing.length);
    return;
  }
  if (framing.kind === "chunked") {
    yield* readChunkedBody(reader, count);
    return;
  }
  if (framing.kind === "close") {
    for (;;) {
      const chunk = await reader.readSome(64 * 1024);
      if (!chunk) return;
      count(chunk.length);
      yield chunk;
    }
  }
}

export interface StrictResponse {
  status: number;
  headers: Map<string, string>;
  body: Buffer;
}

/**
 * One whole response with a bounded body and unambiguous framing: no upgrade, no close-delimited
 * body, and (unless `allowLeftover`) no bytes after the message. Any doubt refuses
 * `engine_response_invalid`.
 */
export async function readStrictResponse(
  reader: ByteReader,
  max: number,
  options: { allowLeftover?: boolean } = {},
): Promise<StrictResponse> {
  try {
    const head = await readResponseHead(reader);
    if (head.framing.kind === "upgrade" || head.framing.kind === "close")
      refuse("engine_response_invalid");
    const parts: Buffer[] = [];
    for await (const chunk of bodyChunks(reader, head.framing, max)) parts.push(chunk);
    if (!options.allowLeftover && reader.buffered > 0) refuse("engine_response_invalid");
    return { status: head.status, headers: head.headers, body: Buffer.concat(parts) };
  } catch (error) {
    if (error instanceof GuardRefusal) refuse("engine_response_invalid");
    throw error;
  }
}

/** One Unix connection to an Engine and its reader. */
export interface EngineConnection {
  socket: Socket;
  reader: ByteReader;
}

export function requestHead(
  method: string,
  target: string,
  headers: readonly (readonly [string, string])[],
): string {
  const lines = headers.map(([name, value]) => `${name}: ${value}\r\n`).join("");
  return `${method} ${target} HTTP/1.1\r\nHost: docker\r\n${lines}\r\n`;
}

/** The guard's own bounded request on a held Engine connection. */
export async function engineCall(
  engine: EngineConnection,
  method: "GET" | "POST",
  target: string,
  max = MAX_JSON_RESPONSE,
): Promise<StrictResponse> {
  // Unsolicited bytes would desynchronise the exchange.
  if (engine.reader.buffered > 0 || engine.socket.destroyed) refuse("engine_response_invalid");
  engine.socket.write(requestHead(method, target, []));
  return readStrictResponse(engine.reader, max);
}
