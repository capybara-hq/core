import { createHash } from "node:crypto";
import type { PrivateEndpoint } from "./private-endpoints.js";

export const TELEGRAM_ALIAS = "telegram-api";
export const TELEGRAM_PUBLIC = "https://api.telegram.org";
export const TELEGRAM_ORIGIN_PREFIX = "permissions.net.credential-exchange:telegram-origin-v1:";

/** Only the operator's alias, never an extension setting, supplies the review destination. */
export function telegramOrigin(endpoints: Readonly<Record<string, PrivateEndpoint>> | undefined) {
  const endpoint = endpoints?.[TELEGRAM_ALIAS];
  if (!endpoint?.plugins.includes("telegram")) return;
  const origin = new URL(endpoint.origin).origin;
  return origin === TELEGRAM_PUBLIC ? undefined : origin;
}

export function telegramOriginKey(origin: string) {
  return TELEGRAM_ORIGIN_PREFIX + createHash("sha256").update(origin).digest("hex");
}

export const telegramMethods = {
  "channel.verify": ["getMe", "getWebhookInfo"],
  "channel.connect": ["getMe", "getWebhookInfo", "getUpdates", "answerCallbackQuery"],
  "channel.webhook": ["getMe", "answerCallbackQuery"],
  "channel.send": ["sendMessage", "sendRichMessage"],
  "channel.update": ["editMessageText"],
  "channel.sendFile": ["sendPhoto", "sendDocument"],
};
