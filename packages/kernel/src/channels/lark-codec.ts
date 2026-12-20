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
export type EventRefusal = {
  messageId: string;
  reason: "event_refused_decrypt" | "event_refused_secret_echo" | "event_refused_shape";
};

export function normalizeEcho(text: string) {
  return text
    .replace(/\p{Cf}/gu, "")
    .normalize("NFKC")
    .trim();
}

// Lark's app secrets, verification tokens and encryption keys are opaque and
// case-sensitive. Compare only concrete values, never token-shaped patterns.
export function reflectsSecret(text: string, secrets: readonly string[]) {
  const normalized = normalizeEcho(text);
  return secrets.some((value) => {
    const secret = normalizeEcho(value);
    return (
      secret.length > 0 &&
      (normalized.includes(secret) || normalized.includes(encodeURIComponent(secret)))
    );
  });
}

/** Both Lark transports share a projection, but authenticate independently. */
export function sanitizedLark(
  value: unknown,
  secrets: readonly string[],
  exact?: ReadonlySet<string>,
) {
  let echoed = false;
  const json = JSON.stringify(value, (key, v) => {
    if (
      /^(?:token|.*_token|response_urls?|upload_url|authorization|app_?secret|secret|encrypt|encrypt_?key|verificationToken|ticket|access_key|device_id)$/i.test(
        key,
      )
    )
      return undefined;
    if (exact?.size && typeof v === "string" && exact.has(normalizeEcho(v))) echoed = true;
    return v;
  });
  if (!json) throw new Error("event_refused_shape");
  return echoed || reflectsSecret(json, secrets) ? undefined : json;
}

function record(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function eventBody(
  data: Buffer,
  key: unknown,
  secrets: readonly string[],
  exact?: ReadonlySet<string>,
): Buffer | EventRefusal["reason"] {
  try {
    let value = parse(data);
    // Discovery authenticates the WSS connection. A configured webhook key
    // does not require a plaintext WSS push to carry an encrypted envelope.
    // https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case
    if (Object.hasOwn(value, "encrypt")) {
      if (typeof key !== "string" || !key || typeof value.encrypt !== "string")
        return "event_refused_decrypt";
      try {
        const encrypted = Buffer.from(value.encrypt, "base64");
        const decipher = createDecipheriv(
          "aes-256-cbc",
          createHash("sha256").update(key).digest(),
          encrypted.subarray(0, 16),
        );
        value = parse(Buffer.concat([decipher.update(encrypted.subarray(16)), decipher.final()]));
      } catch {
        return "event_refused_decrypt";
      }
    }
    if (!record(value.header) || !record(value.event)) return "event_refused_shape";
    const clean = sanitizedLark(value, secrets, exact);
    return clean === undefined ? "event_refused_secret_echo" : Buffer.from(clean);
  } catch {
    return "event_refused_shape";
  }
}
