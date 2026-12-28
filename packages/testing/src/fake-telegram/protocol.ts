import type { IncomingMessage, ServerResponse } from "node:http";
import type { FakeTelegramBot, UploadedPart } from "./types.js";

export const MAX_TEXT = 4096;
export const MAX_CAPTION = 1024;
const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"' };
const JSON_PARAMS = new Set(["reply_markup", "reply_parameters", "allowed_updates", "entities"]);

export const DEFAULT_BOT: FakeTelegramBot = {
  token: "123456:fake-telegram-token",
  id: 123456,
  username: "capybara_bot",
  firstName: "Capybara",
};

/**
 * The text length Telegram limits: UTF-16 code units after entity parsing. With `parse_mode`
 * HTML, tags (including `<a href>`) are removed and character references decoded.
 */
export function telegramTextLength(text: string, parseMode?: string): number {
  if (parseMode?.toUpperCase() !== "HTML") return text.length;
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot);/g, (_, ref: string) => {
      if (ref.startsWith("#x")) return String.fromCodePoint(Number.parseInt(ref.slice(2), 16));
      if (ref.startsWith("#")) return String.fromCodePoint(Number.parseInt(ref.slice(1), 10));
      return ENTITIES[ref] ?? "";
    }).length;
}

/** Extracts the bot's numeric id from `<id>:<secret>`, falling back to `bot.id`. */
export function botIdOf(bot: FakeTelegramBot): number {
  const colon = bot.token.indexOf(":");
  if (colon > 0) {
    const prefix = bot.token.slice(0, colon);
    if (/^\d+$/.test(prefix)) {
      const parsed = Number(prefix);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
  }
  return bot.id;
}

export class TelegramError extends Error {
  constructor(
    readonly code: number,
    description: string,
  ) {
    super(description);
  }
}

export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function applyFormParams(out: Record<string, unknown>, form: URLSearchParams): void {
  for (const [k, v] of form) {
    if (JSON_PARAMS.has(k)) {
      try {
        out[k] = JSON.parse(v);
        continue;
      } catch {
        // keep the raw string
      }
    }
    out[k] = v;
  }
}

async function parseMultipartParams(
  out: Record<string, unknown>,
  rawBytes: Buffer,
  contentType: string,
  uploads: UploadedPart[],
): Promise<void> {
  let form: FormData;
  try {
    form = await new Response(new Uint8Array(rawBytes), {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    throw new TelegramError(400, "Bad Request: invalid multipart body");
  }
  for (const [k, v] of form) {
    if (typeof v === "string") {
      const one = new URLSearchParams();
      one.set(k, v);
      applyFormParams(out, one);
    } else {
      uploads.push({
        field: k,
        name: v.name,
        contentType: v.type,
        data: Buffer.from(await v.arrayBuffer()),
      });
    }
  }
}

export async function parseParams(
  url: URL,
  rawBytes: Buffer,
  contentType: string | undefined,
  uploads: UploadedPart[],
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  applyFormParams(out, url.searchParams);
  if (contentType?.includes("multipart/form-data")) {
    await parseMultipartParams(out, rawBytes, contentType, uploads);
    return out;
  }
  const raw = rawBytes.toString();
  if (raw === "") return out;
  if (contentType?.includes("application/json")) {
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new TelegramError(400, "Bad Request: invalid JSON");
    }
    if (body !== null && typeof body === "object") Object.assign(out, body);
  } else {
    applyFormParams(out, new URLSearchParams(raw));
  }
  return out;
}

export function num(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** The update's type: its one field besides `update_id`. */
export function updateType(u: Record<string, unknown>): string | undefined {
  return Object.keys(u).find((k) => k !== "update_id");
}

export function botUser(bot: FakeTelegramBot): Record<string, unknown> {
  return {
    id: bot.id,
    is_bot: true,
    first_name: bot.firstName ?? bot.username,
    username: bot.username,
  };
}

export function replyJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function okJson(res: ServerResponse, result: unknown): void {
  replyJson(res, 200, { ok: true, result });
}

export function failJson(res: ServerResponse, code: number, description: string): void {
  replyJson(res, code, { ok: false, error_code: code, description });
}
