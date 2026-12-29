import type { IncomingMessage, ServerResponse } from "node:http";
import type { FakeSlackState } from "./types.js";

export const readRaw = (req: IncomingMessage): Promise<Buffer> =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

export const reply = (
  res: ServerResponse,
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const JSON_FIELDS = new Set(["blocks", "attachments", "metadata"]);

// Only the text parameters exercised by this fake. A signed binary upload goes
// to /upload, never through this Web API form parser.
const MULTIPART_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["auth.test", []],
  ["apps.connections.open", []],
  ["conversations.open", ["users"]],
  ["users.info", ["user", "include_locale"]],
  ["users.list", ["cursor", "limit", "include_locale", "team_id"]],
  ["chat.postMessage", ["channel", "text", "blocks", "attachments", "metadata", "thread_ts"]],
  ["chat.update", ["channel", "ts", "text", "blocks", "attachments", "metadata"]],
  ["files.getUploadURLExternal", ["filename", "length", "alt_txt", "snippet_type"]],
  ["files.completeUploadExternal", ["files", "channel_id", "thread_ts", "initial_comment"]],
  ["openid.connect.token", ["client_id", "client_secret", "code", "redirect_uri", "grant_type"]],
]);

function validateMultipartFieldName(
  method: string,
  key: string,
  seen: ReadonlyMap<string, unknown>,
): string | undefined {
  if (!/^[a-zA-Z0-9_]+$/.test(key)) return "invalid_arg_name";
  const allowed = MULTIPART_FIELDS.get(method);
  if (allowed === undefined || (key !== "token" && !allowed.includes(key))) {
    return "invalid_arg_name";
  }
  if (seen.has(key)) return "invalid_arguments";
  return undefined;
}

function validateMultipartJsonValue(key: string, value: unknown): string | undefined {
  if (key === "metadata") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return "invalid_metadata_format";
    }
    return undefined;
  }
  if (!Array.isArray(value)) {
    return key === "blocks" ? "invalid_blocks_format" : "invalid_arguments";
  }
  return undefined;
}

async function readFormFields(
  raw: Buffer,
  contentType: string,
  multipart: boolean,
): Promise<
  { fields: FormData | URLSearchParams } | { body: Record<string, unknown> } | { error: string }
> {
  if (multipart) {
    try {
      const fields = await new Response(new Uint8Array(raw), {
        headers: { "content-type": contentType },
      }).formData();
      return { fields };
    } catch {
      return { error: "invalid_form_data" };
    }
  }
  if (!raw.length) return { body: {} };
  if (contentType.includes("application/json")) return { body: JSON.parse(raw.toString()) };
  if (contentType.split(";")[0]?.trim().toLowerCase() === "text/plain") {
    return { error: "invalid_post_type" };
  }
  return { fields: new URLSearchParams(raw.toString()) };
}

export async function parseBody(
  req: IncomingMessage,
  method: string,
): Promise<{ body: Record<string, unknown> } | { error: string }> {
  const raw = await readRaw(req);
  const contentType = req.headers["content-type"] ?? "";
  const multipart = contentType.split(";")[0]?.trim().toLowerCase() === "multipart/form-data";
  const extracted = await readFormFields(raw, contentType, multipart);
  if ("error" in extracted || "body" in extracted) return extracted;

  const out = new Map<string, unknown>();
  for (const [k, v] of extracted.fields) {
    if (typeof v !== "string") return { error: "invalid_arguments" };
    if (multipart) {
      const nameErr = validateMultipartFieldName(method, k, out);
      if (nameErr) return { error: nameErr };
    }
    let parsed: unknown = v;
    if (JSON_FIELDS.has(k)) {
      try {
        parsed = JSON.parse(v);
      } catch {
        // Keep the original string for the existing URL-encoded method handlers.
      }
      if (multipart) {
        const valErr = validateMultipartJsonValue(k, parsed);
        if (valErr) return { error: valErr };
      }
    }
    out.set(k, parsed);
  }
  if (multipart && out.size === 0) return { error: "invalid_form_data" };
  return { body: Object.fromEntries(out) };
}

/** `POST /upload/<id>`: the raw bytes or one multipart file part; the length must match. */
export async function handleUpload(
  state: FakeSlackState,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
): Promise<void> {
  const raw = await readRaw(req);
  const wait = state.delays.get("upload") ?? 0;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const f = state.failures.find((x) => x.method === "upload" && x.left > 0);
  if (f) {
    f.left--;
    const { status, retryAfter } = f.failure;
    const headers: Record<string, string> = { "content-type": "text/plain" };
    if (retryAfter !== undefined) headers["retry-after"] = String(retryAfter);
    res.writeHead(status ?? 500, headers).end("upload failed");
    return;
  }
  const u = state.uploads.get(id);
  if (!u) return reply(res, { ok: false, error: "invalid_arguments" }, 404);
  const type = req.headers["content-type"];
  let data = raw;
  if (type?.includes("multipart/form-data")) {
    const form = await new Response(new Uint8Array(raw), {
      headers: { "content-type": type },
    }).formData();
    const part = [...form.values()].find((v) => typeof v !== "string") as File | undefined;
    if (!part) return reply(res, { ok: false, error: "invalid_arguments" }, 400);
    data = Buffer.from(await part.arrayBuffer());
  }
  if (data.length !== u.length) {
    res.writeHead(400, { "content-type": "text/plain" }).end("length mismatch");
    return;
  }
  u.data = data;
  res.writeHead(200, { "content-type": "text/plain" }).end(`OK - ${data.length}`);
}
