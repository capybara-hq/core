import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { hex, obj, walkCard } from "./frame.js";
import type { FakeLarkButton, FakeLarkMessage } from "./types.js";

/** Builds a schema 2.0 `im.message.receive_v1` event (`text` uses `@_user_N` placeholders for mentions). */
export function larkMessageEvent(o: {
  openId: string;
  chatId: string;
  chatType: "p2p" | "group";
  text?: string;
  messageId?: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  mentions?: { key: string; openId: string; name: string }[];
  tenantKey?: string;
  messageType?: string;
  content?: string;
}): Record<string, unknown> {
  return {
    schema: "2.0",
    header: {
      event_id: `ev_${hex(8)}`,
      event_type: "im.message.receive_v1",
      create_time: String(Date.now()),
      token: "verification-token",
      ...(o.tenantKey !== undefined && { tenant_key: o.tenantKey }),
    },
    event: {
      sender: {
        sender_id: { open_id: o.openId, union_id: `on_${o.openId}` },
        sender_type: "user",
        ...(o.tenantKey !== undefined && { tenant_key: o.tenantKey }),
      },
      message: {
        message_id: o.messageId ?? `om_${hex(12)}`,
        ...(o.rootId !== undefined && { root_id: o.rootId }),
        ...((o.parentId ?? o.rootId) !== undefined && { parent_id: o.parentId ?? o.rootId }),
        ...(o.threadId !== undefined && { thread_id: o.threadId }),
        create_time: String(Date.now()),
        chat_id: o.chatId,
        chat_type: o.chatType,
        message_type: o.messageType ?? "text",
        content: o.content ?? JSON.stringify({ text: o.text ?? "" }),
        ...(o.mentions !== undefined && {
          mentions: o.mentions.map((m) => ({
            key: m.key,
            id: { open_id: m.openId, union_id: `on_${m.openId}` },
            name: m.name,
            ...(o.tenantKey !== undefined && { tenant_key: o.tenantKey }),
          })),
        }),
      },
    },
  };
}

/** Finds a button in a card (expanding `column_set` / `form` containers). */
export function findLarkButton(
  card: unknown,
  match: (b: FakeLarkButton) => boolean,
): FakeLarkButton | undefined {
  for (const e of walkCard(card)) {
    if (e.tag !== "button") continue;
    const behaviors = Array.isArray(e.behaviors) ? (e.behaviors as Record<string, unknown>[]) : [];
    const cb = behaviors.find((b) => b.type === "callback");
    const open = behaviors.find((b) => b.type === "open_url");
    const b: FakeLarkButton = {
      text: String(obj(e.text)?.content ?? ""),
      ...(typeof e.type === "string" && { type: e.type }),
      ...(typeof e.name === "string" && { name: e.name }),
      ...(cb !== undefined && { value: cb.value }),
      ...(typeof open?.default_url === "string" && { url: open.default_url }),
    };
    if (match(b)) return b;
  }
  return undefined;
}

/** Builds a schema 2.0 `card.action.trigger` event for a user clicking a card button. */
export function larkCardAction(
  user: { openId: string; tenantKey?: string },
  message: FakeLarkMessage,
  button: FakeLarkButton,
  opts: { eventId?: string; formValue?: Record<string, unknown> } = {},
): Record<string, unknown> {
  return {
    schema: "2.0",
    header: {
      event_id: opts.eventId ?? `evt_${hex(8)}`,
      token: "verification-token",
      create_time: String(Date.now() * 1000),
      event_type: "card.action.trigger",
      ...(user.tenantKey !== undefined && { tenant_key: user.tenantKey }),
    },
    event: {
      operator: {
        open_id: user.openId,
        union_id: `on_${user.openId}`,
        ...(user.tenantKey !== undefined && { tenant_key: user.tenantKey }),
      },
      token: `c-${hex(8)}`,
      action: {
        tag: "button",
        ...(button.value !== undefined && { value: button.value }),
        ...(button.name !== undefined && { name: button.name }),
        ...(opts.formValue !== undefined && { form_value: opts.formValue }),
      },
      host: "im_message",
      context: { open_message_id: message.messageId, open_chat_id: message.chatId },
    },
  };
}

/**
 * Encrypts a Lark webhook payload the way Lark does when an Encrypt Key is set:
 * AES-256-CBC with key = SHA-256(encryptKey), a random 16-byte IV prepended to the ciphertext,
 * base64. Returns the request body `{"encrypt":"<base64>"}`.
 */
export function encryptLarkWebhook(payload: unknown, encryptKey: string): string {
  const key = createHash("sha256").update(encryptKey).digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return JSON.stringify({ encrypt: Buffer.concat([iv, enc]).toString("base64") });
}

/**
 * Signs a Lark webhook request: returns the `x-lark-request-timestamp` (seconds),
 * `x-lark-request-nonce` and `x-lark-signature` headers, where the signature is
 * hex SHA-256(timestamp + nonce + encryptKey + raw body).
 */
export function signLarkWebhook(
  body: string | Uint8Array,
  encryptKey: string,
  opts: { timestamp?: number; nonce?: string } = {},
): Record<string, string> {
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const nonce = opts.nonce ?? hex(8);
  const sig = createHash("sha256")
    .update(ts + nonce + encryptKey)
    .update(typeof body === "string" ? Buffer.from(body) : Buffer.from(body))
    .digest("hex");
  return {
    "x-lark-request-timestamp": ts,
    "x-lark-request-nonce": nonce,
    "x-lark-signature": sig,
  };
}
