import { z } from "zod";
import type { ExtensionWebSocket } from "./net.js";

const purpose = z.strictObject({
  en: z.string().trim().min(1).max(500),
  zh: z.string().trim().min(1).max(500),
});
const apiOperations = [
  "channel.verify",
  "channel.connect",
  "channel.webhook",
  "channel.send",
  "channel.update",
  "channel.sendFile",
] as const;
const hook = z.literal("channel.webhook");

// Each scheme fixes the host-side field names, destination source and protocol.
// A connection never chooses a deployment field, path template or authentication algorithm.
const placement = z.discriminatedUnion("scheme", [
  z.strictObject({
    scheme: z.literal("slack-bot"),
    operation: z.enum([...apiOperations, "channel.setup.bot-token", "channel.setup.bot-scopes"]),
    purpose,
  }),
  z.strictObject({
    scheme: z.literal("slack-app-probe"),
    operation: z.literal("channel.setup.app-token"),
    purpose,
  }),
  z.strictObject({
    scheme: z.literal("slack-socket"),
    operation: z.literal("channel.connect"),
    purpose,
  }),
  z.strictObject({ scheme: z.literal("slack-signature"), operation: hook, purpose }),
  z.strictObject({ scheme: z.literal("lark-tenant"), operation: z.enum(apiOperations), purpose }),
  z.strictObject({
    scheme: z.literal("lark-login-tenant"),
    operation: z.enum(["channel.verify", "channel.connect"]),
    purpose,
  }),
  z.strictObject({ scheme: z.literal("lark-event"), operation: hook, purpose }),
  z.strictObject({ scheme: z.literal("telegram-bot"), operation: z.enum(apiOperations), purpose }),
  z.strictObject({ scheme: z.literal("telegram-secret-header"), operation: hook, purpose }),
]);

/**
 * One reviewed operation on a channel connection. API calls use the platform-only apiUrl.
 * slack-bot uses botToken, slack-socket and slack-app-probe use appToken. lark-tenant
 * exchanges the connection appId/appSecret, lark-login-tenant checks only the deployment
 * app's tenant. telegram-bot inserts botToken into a fixed Bot API method path.
 * The three webhook authenticators consume the original request in the host, before dispatch.
 */
export type ChannelCredentialDeclaration = z.infer<typeof placement>;

/** Fixed source names for the packer's secret mark check. */
export const channelSecretFields = {
  "slack-bot": ["botToken"],
  "slack-signature": ["signingSecret"],
  "slack-app-probe": ["appToken"],
  "slack-socket": ["appToken"],
  "lark-tenant": ["appSecret"],
  "lark-login-tenant": ["appSecret"],
  "lark-event": ["encryptKey", "verificationToken"],
  "telegram-bot": ["botToken"],
  "telegram-secret-header": ["webhookSecret"],
} satisfies Record<ChannelCredentialDeclaration["scheme"], string[]>;

/** The version binds the closed wire schemes. Widening one requires a new grant. */
export function channelCredentialKey(item: ChannelCredentialDeclaration): string {
  return `permissions.net.credential-exchange:channel-v1:${item.scheme}:${item.operation}`;
}

export const channelCredentialsSchema = z
  .array(placement)
  .min(1)
  .max(16)
  .refine(
    (items) =>
      new Set(items.map(channelCredentialKey)).size === items.length &&
      new Set(items.map(({ scheme }) => scheme.split("-")[0])).size === 1,
  );

/** A signed Slack upload destination kept in the host, usable once in the issuing sendFile call. */
declare const channelUpload: unique symbol;
export type ChannelUploadReference = string & { readonly [channelUpload]: true };

/** Named requests only. The broker validates the current method, payload and approved destination. */
export type ChannelApiRequest =
  | {
      platform: "slack";
      method:
        | "auth.test"
        | "users.info"
        | "conversations.open"
        | "chat.postMessage"
        | "chat.update"
        | "files.getUploadURLExternal"
        | "files.completeUploadExternal";
    }
  | {
      platform: "telegram";
      method:
        | "getMe"
        | "getWebhookInfo"
        | "getUpdates"
        | "answerCallbackQuery"
        | "sendMessage"
        | "sendRichMessage"
        | "editMessageText"
        | "sendPhoto"
        | "sendDocument";
    }
  | {
      platform: "lark";
      method:
        | "bot.info"
        | "tenant.query"
        | "login-tenant.query"
        | "messages.create"
        | "images.create"
        | "files.create";
    }
  | { platform: "lark"; method: "users.get" | "messages.reply" | "messages.update"; id: string };

/**
 * Scoped to the current channel call. The host chooses credentials and returns sanitized
 * responses. A signed Slack upload URL is replaced by a ChannelUploadReference.
 */
export interface ChannelBroker {
  readonly credentialPresent: Readonly<Record<string, boolean>>;
  /** Stable within one connection configuration, changes on credential rotation. */
  readonly configVersion: string;
  request(
    api: ChannelApiRequest,
    body?: Record<string, unknown> | FormData,
    signal?: AbortSignal,
  ): Promise<Response>;
  upload(reference: ChannelUploadReference, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** Discovery and the exact WSS URL stay in the host. Only a gateway connect can open it. */
  openSocket(signal?: AbortSignal): Promise<
    | { platform: "slack"; socket: ExtensionWebSocket }
    | {
        platform: "lark";
        socket: ExtensionWebSocket;
        serviceId: number;
        clientConfig: {
          pingInterval: number;
          reconnectCount: number;
          reconnectInterval: number;
          reconnectNonce: number;
        };
      }
  >;
}
