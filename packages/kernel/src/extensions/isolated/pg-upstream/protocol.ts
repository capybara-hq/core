import { POSTGRES_VERSION } from "./types.js";

const decoder = new TextDecoder("utf-8", { fatal: true });

export function isStartup(packet: Buffer, login: string, database: string): boolean {
  // SSLRequest, GSSENCRequest and CancelRequest carry other codes: the gate refuses them.
  if (packet.readUInt32BE(4) !== POSTGRES_VERSION) return false;
  let fields: string[];
  try {
    fields = decoder.decode(packet.subarray(8)).split("\0");
  } catch {
    return false;
  }
  if (fields.pop() !== "" || fields.pop() !== "" || fields.length % 2 !== 0) return false;
  const settings = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) {
    const name = fields[i];
    const value = fields[i + 1];
    if (
      name === undefined ||
      value === undefined ||
      settings.has(name) ||
      !["user", "database", "application_name", "client_encoding"].includes(name)
    )
      return false;
    settings.set(name, value);
  }
  return (
    settings.get("user") === login &&
    settings.get("database") === database &&
    (settings.get("client_encoding") ?? "UTF8") === "UTF8"
  );
}

export function startupPacket(login: string, database: string): Buffer {
  const fields = Buffer.from(
    [
      "user",
      login,
      "database",
      database,
      "application_name",
      "capybara-extension",
      "client_encoding",
      "UTF8",
      "",
      "",
    ].join("\0"),
  );
  const packet = Buffer.allocUnsafe(8 + fields.length);
  packet.writeUInt32BE(packet.length);
  packet.writeUInt32BE(POSTGRES_VERSION, 4);
  fields.copy(packet, 8);
  return packet;
}

/** A typed frontend or backend message: type byte, length, body. */
export function message(type: string, body: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out.write(type, 0, "latin1");
  out.writeUInt32BE(4 + body.length, 1);
  body.copy(out, 5);
  return out;
}

export function authentication(code: number): Buffer {
  const body = Buffer.alloc(4);
  body.writeUInt32BE(code);
  return message("R", body);
}

/** The gate's own refusal to the child. It never names a password or token. */
export function errorResponse(code: string, text: string): Buffer {
  return message("E", Buffer.from(`SFATAL\0VFATAL\0C${code}\0M${text}\0\0`));
}

export function sqlState(body: Buffer): string | undefined {
  let offset = 0;
  while (offset < body.length && body[offset] !== 0) {
    const type = body[offset];
    const end = body.indexOf(0, offset + 1);
    if (end < 0) return undefined;
    if (type === 67) return body.toString("utf8", offset + 1, end);
    offset = end + 1;
  }
  return undefined;
}

/** Splits a byte stream into complete messages without trusting their lengths beyond a bound. */
export class MessageReader {
  /** Received bytes not yet framed, in arrival order; each byte is copied at most once. */
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly limit: number) {}

  /** Bytes held: complete messages not yet taken and the partial message being received. */
  get buffered(): number {
    return this.size;
  }

  push(bytes: Buffer): void {
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.size += bytes.length;
  }

  next(): { type: number; body: Buffer; raw: Buffer } | undefined {
    if (this.size < 5) return undefined;
    const head = this.peek(5);
    const length = head.readUInt32BE(1);
    if (length < 4 || length > this.limit) throw new Error("PostgreSQL message out of bounds");
    if (this.size < length + 1) return undefined;
    const raw = this.take(length + 1);
    return { type: raw[0] as number, body: raw.subarray(5), raw };
  }

  rest(): Buffer {
    const rest =
      this.chunks.length === 1 ? (this.chunks[0] as Buffer) : Buffer.concat(this.chunks, this.size);
    this.chunks = [];
    this.size = 0;
    return rest;
  }

  /** The first `n` bytes (n ≤ size), copying only when they span chunks. */
  private peek(n: number): Buffer {
    const first = this.chunks[0] as Buffer;
    if (first.length >= n) return first.subarray(0, n);
    const out = Buffer.allocUnsafe(n);
    let at = 0;
    for (const chunk of this.chunks) {
      const used = chunk.copy(out, at, 0, Math.min(chunk.length, n - at));
      at += used;
      if (at === n) break;
    }
    return out;
  }

  /** Removes and returns the first `n` bytes (n ≤ size): one copy at most. */
  private take(n: number): Buffer {
    this.size -= n;
    const first = this.chunks[0] as Buffer;
    if (first.length >= n) {
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
      return first.subarray(0, n);
    }
    const out = Buffer.allocUnsafe(n);
    let at = 0;
    while (at < n) {
      const chunk = this.chunks[0] as Buffer;
      const want = n - at;
      if (chunk.length <= want) {
        chunk.copy(out, at);
        at += chunk.length;
        this.chunks.shift();
      } else {
        chunk.copy(out, at, 0, want);
        this.chunks[0] = chunk.subarray(want);
        at += want;
      }
    }
    return out;
  }
}
