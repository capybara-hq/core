import { createDecipheriv, createHash, createHmac } from "node:crypto";
import type { ChannelWebhookRequest, ChannelWebhookResult } from "@capybara-hq/plugin-sdk";
import { sanitizedLark } from "../lark-codec.js";
import {
  deny,
  type Fields,
  field,
  fresh,
  object,
  type Scheme,
  same,
  sanitized,
  sources,
  telegramParts,
} from "./shared.js";

const REJECTED = { kind: "reject", status: 401 } as const;

function verifyRequestHeader(scheme: Scheme, c: Fields, r: ChannelWebhookRequest): boolean {
  const h = r.headers;
  if (scheme === "slack-signature") {
    const ts = h["x-slack-request-timestamp"];
    if (!fresh(ts, r.receivedAt)) return false;
    const expected =
      "v0=" +
      createHmac("sha256", field(c, "signingSecret"))
        .update(`v0:${ts}:`)
        .update(r.body)
        .digest("hex");
    return same(h["x-slack-signature"], expected);
  }
  if (scheme === "telegram-secret-header") {
    return same(h["x-telegram-bot-api-secret-token"], c.webhookSecret);
  }
  return scheme === "lark-event" && Boolean(c.encryptKey || c.verificationToken);
}

function parseWebhookPayload(scheme: Scheme, r: ChannelWebhookRequest): Fields {
  const raw = Buffer.from(r.body).toString();
  if (
    scheme === "slack-signature" &&
    r.headers["content-type"]?.split(";")[0] === "application/x-www-form-urlencoded"
  ) {
    const data = Object.fromEntries(new URLSearchParams(raw));
    return data.payload ? object(JSON.parse(data.payload)) : data;
  }
  return object(JSON.parse(raw));
}

function decryptLarkPayload(c: Fields, r: ChannelWebhookRequest, payload: Fields): Fields | null {
  const key = field(c, "encryptKey");
  const signature = r.headers["x-lark-signature"];
  const ts = r.headers["x-lark-request-timestamp"];
  const nonce = r.headers["x-lark-request-nonce"];
  if (signature !== undefined) {
    if (!nonce || !fresh(ts, r.receivedAt)) return null;
    const expected = createHash("sha256")
      .update(ts + nonce + key)
      .update(r.body)
      .digest("hex");
    if (!same(signature.toLowerCase(), expected)) return null;
  }
  if (typeof payload.encrypt !== "string") return null;
  const bytes = Buffer.from(payload.encrypt, "base64");
  const decipher = createDecipheriv(
    "aes-256-cbc",
    createHash("sha256").update(key).digest(),
    bytes.subarray(0, 16),
  );
  const decrypted = object(
    JSON.parse(Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]).toString()),
  );
  if (!signature && decrypted.type !== "url_verification") return null;
  return decrypted;
}

function verifyLarkEvent(c: Fields, r: ChannelWebhookRequest, payload: Fields): Fields | null {
  let resolved = payload;
  if (c.encryptKey) {
    const decrypted = decryptLarkPayload(c, r, payload);
    if (!decrypted) return null;
    resolved = decrypted;
  } else if (payload.encrypt !== undefined) {
    return null;
  }
  if (c.verificationToken) {
    const token =
      resolved.type === "url_verification"
        ? resolved.token
        : ((resolved.header as Fields | undefined)?.token ?? resolved.token);
    if (!same(token, c.verificationToken)) return null;
  }
  return resolved;
}

function collectPrivateValues(scheme: Scheme, c: Fields): string[] {
  const privateValues = Object.values(sources)
    .flat()
    .map((key) => c[key])
    .filter((v): v is string => typeof v === "string" && !!v);
  if (scheme === "telegram-secret-header") {
    const suffix = telegramParts(c.botToken)?.[2];
    if (suffix) privateValues.push(suffix);
  }
  return privateValues;
}

/** Only a host webhook dispatch enters this function. No decrypt or signing RPC exists. */
export function authenticate(
  scheme: Scheme,
  c: Fields,
  r: ChannelWebhookRequest,
): ChannelWebhookRequest | ChannelWebhookResult {
  try {
    if (!verifyRequestHeader(scheme, c, r)) return REJECTED;
    let payload = parseWebhookPayload(scheme, r);
    if (scheme === "lark-event") {
      const verified = verifyLarkEvent(c, r, payload);
      if (!verified) return REJECTED;
      payload = verified;
    }
    const privateValues = collectPrivateValues(scheme, c);
    if (
      (scheme === "slack-signature" || scheme === "lark-event") &&
      payload.type === "url_verification"
    ) {
      if (typeof payload.challenge !== "string") return { kind: "reject", status: 400 };
      return {
        kind: "respond",
        response: {
          status: 200,
          headers: { "content-type": "application/json" },
          body: sanitized({ challenge: payload.challenge }, privateValues),
        },
      };
    }
    return {
      method: "POST",
      receivedAt: r.receivedAt,
      headers: { "content-type": "application/json" },
      body: Buffer.from(
        scheme === "lark-event"
          ? (sanitizedLark(payload, privateValues) ?? deny())
          : sanitized(payload, privateValues),
      ),
    };
  } catch {
    return scheme === "lark-event" && c.encryptKey ? REJECTED : { kind: "reject", status: 400 };
  }
}
