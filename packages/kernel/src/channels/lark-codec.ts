import { createDecipheriv, createHash } from "node:crypto";
import protobuf from "protobufjs";

// pbbp2.Frame uses uint64 identifiers. Keep them as strings during decode
// so the acknowledgement preserves every bit of the vendor IDs.
const maxBytes = 1024 * 1024;
export const fragmentLifetime = 30000;
export function invalid(): never {
  throw new Error("socket_frame_invalid");
}
const header = new protobuf.Type("Header")
  .add(new protobuf.Field("key", 1, "string", "required"))
  .add(new protobuf.Field("value", 2, "string", "required"));
const wire = new protobuf.Type("Frame").add(header);
for (const [i, name] of ["SeqID", "LogID", "service", "method"].entries())
  wire.add(new protobuf.Field(name, i + 1, i < 2 ? "uint64" : "int32", "required"));
wire
  .add(new protobuf.Field("headers", 5, "Header", "repeated"))
  .add(new protobuf.Field("payload", 8, "bytes"))
  .add(new protobuf.Field("LogIDNew", 9, "string"));
type Frame = {
  SeqID: string | number;
  LogID: string | number;
  service: number;
  method: number;
  headers: { key: string; value: string }[];
  payload: Uint8Array;
  LogIDNew?: string;
};
export function encode(frame: Frame) {
  return Buffer.from(wire.encode(wire.fromObject(frame)).finish());
}
export function decode(bytes: Uint8Array): Frame {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length > maxBytes) return invalid();
    const frame = wire.toObject(wire.decode(bytes), {
      longs: String,
      bytes: Buffer,
      defaults: true,
    }) as Frame;
    if (
      frame.headers.length > 64 ||
      new Set(frame.headers.map((h) => h.key)).size !== frame.headers.length ||
      frame.headers.some((h) => !h.key || h.key.length > 128 || h.value.length > 2048)
    )
      return invalid();
    return frame;
  } catch {
    return invalid();
  }
}
export function headers(frame: Frame) {
  return Object.fromEntries(frame.headers.map((h) => [h.key, h.value]));
}
/** One connection, at most 256 pending parts (128 per event) and 1 MiB in total.
 * Map insertion order gives the oldest unfinished event, even with interleaving. */
export class Fragments {
  private readonly pending = new Map<
    string,
    { start: number; parts: Map<number, Buffer>; count: number }
  >();
  private total = 0;
  private count = 0;
  get deadline() {
    return (this.pending.values().next().value?.start ?? Infinity) + fragmentLifetime;
  }
  add(frame: Frame, now: number) {
    const { message_id: id, sum, seq, type } = headers(frame);
    if (
      now >= this.deadline ||
      !id ||
      type !== "event" ||
      !/^\d{1,3}$/.test(sum ?? "") ||
      !/^\d{1,3}$/.test(seq ?? "")
    )
      return invalid();
    const n = Number(sum),
      i = Number(seq);
    const item = this.pending.get(id) ?? { start: now, parts: new Map<number, Buffer>(), count: n };
    if (
      n > 128 ||
      n !== item.count ||
      i >= n ||
      item.parts.has(i) ||
      !frame.payload.length ||
      this.count >= 256 ||
      this.total + frame.payload.length > maxBytes
    )
      return invalid();
    this.count++;
    this.total += frame.payload.length;
    item.parts.set(i, Buffer.from(frame.payload));
    if (item.parts.size < n) {
      this.pending.set(id, item);
      return;
    }
    this.pending.delete(id);
    const data = Buffer.concat(
      Array.from({ length: n }, (_, index) => item.parts.get(index) ?? invalid()),
    );
    this.total -= data.length;
    this.count -= n;
    return data;
  }
}
function parse(data: Buffer) {
  const obj: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return invalid();
  return obj as Record<string, unknown>;
}
export function eventBody(
  data: Buffer,
  config: Record<string, unknown>,
  privateValues: readonly string[] = [],
) {
  try {
    let value = parse(data);
    if (config.encryptKey) {
      if (typeof config.encryptKey !== "string" || typeof value.encrypt !== "string")
        return invalid();
      const encrypted = Buffer.from(value.encrypt, "base64");
      const decipher = createDecipheriv(
        "aes-256-cbc",
        createHash("sha256").update(config.encryptKey).digest(),
        encrypted.subarray(0, 16),
      );
      value = parse(Buffer.concat([decipher.update(encrypted.subarray(16)), decipher.final()]));
    } else if (value.encrypt !== undefined) return invalid();
    const clean = JSON.stringify(value, (k, v) =>
      /^(?:token|.*_token|response_urls?|upload_url|authorization|app_?secret|secret|encrypt|encrypt_?key|verificationToken|ticket|access_key|device_id)$/i.test(
        k,
      )
        ? undefined
        : v,
    );
    for (const secret of [
      config.encryptKey,
      config.verificationToken,
      config.appSecret,
      ...privateValues,
    ])
      if (
        typeof secret === "string" &&
        secret &&
        (clean.includes(secret) || clean.includes(encodeURIComponent(secret)))
      )
        return invalid();
    return Buffer.from(clean);
  } catch {
    return invalid();
  }
}
