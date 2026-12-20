import { z } from "zod";

// Image contract v2, plugins a1226ff486922f893afa1ea17d0b9827ebe6c947, /opt/cap with
// init and supervisor installed at 0755. The VM must independently compute this digest.
export const AGENT_DIGEST = "2b95437ca41e91c0c9b0c45057e3dc8e2cbb28f2ee571691caadcc76062b3d57";
const limit = 8 * 1024 * 1024 + 64 * 1024;
function invalid(): never {
  throw new Error("Invalid E2B supervisor frame");
}

function canonical(data: unknown): string {
  if (Array.isArray(data)) return "[" + data.map(canonical).join(",") + "]";
  if (data !== null && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    return (
      "{" +
      Object.keys(obj)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(obj[k]))
        .join(",") +
      "}"
    );
  }
  if (
    data === null ||
    typeof data === "boolean" ||
    Number.isSafeInteger(data) ||
    (typeof data === "string" && Buffer.from(data).toString() === data)
  )
    return JSON.stringify(data);
  invalid();
}

export function decodeAgentBytes(value: unknown) {
  if (typeof value !== "string") invalid();
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) invalid();
  return bytes;
}

export function agentFrame(fields: Record<string, unknown>) {
  if ("agentDigest" in fields || "v" in fields) invalid();
  if ("stdin" in fields) decodeAgentBytes(fields.stdin).fill(0);
  const body = canonical({ ...fields, v: 2, agentDigest: AGENT_DIGEST });
  const size = Buffer.byteLength(body);
  if (size > limit) throw new Error("E2B agent input exceeds 8 MiB + 64 KiB");
  const frame = Buffer.alloc(4 + size);
  frame.writeUInt32BE(size);
  frame.write(body, 4);
  return frame;
}

// The pinned supervisor spools command output for tail. Each verb returns one result.
export function agentResult(frame: Buffer): unknown {
  if (frame.length < 5 || frame.length > 2 * limit + 4 || frame.readUInt32BE() !== frame.length - 4)
    invalid();
  try {
    const text = new TextDecoder("utf8", { fatal: true }).decode(frame.subarray(4));
    const parsed = JSON.parse(text);
    if (canonical(parsed) !== text) invalid();
    return z
      .strictObject({ ok: z.literal(true), t: z.literal("result"), value: z.unknown() })
      .parse(parsed).value;
  } catch {
    invalid();
  }
}
