import { createHash } from "node:crypto";
import { z } from "zod";
import type { ExtensionWebSocket } from "./net.js";
import type { PermissionPurpose } from "./permissions.js";
import { sortedJson } from "./sorted-json.js";

/**
 * Fixed Socket Mode discovery and native heartbeat. The host uses the exact URL from
 * discovery once, after checking its hostname, scheme and port. Server pings arm and
 * reset their own watchdog. Only a pong advances the client ping deadline.
 */
export const SLACK_SOCKET_PROFILE = Object.freeze({
  version: 1,
  discoveryOrigin: "https://slack.com",
  discoveryPath: "/api/apps.connections.open",
  method: "POST",
  selector: "url",
  protocol: "wss:",
  port: 443,
  hostPattern: "^wss-(?:primary|backup|[0-9]+)\\.slack\\.com$",
  redirect: "error",
  pingIntervalMs: 5000,
  initialMisses: 3,
  pongTimeoutMs: 5000,
  serverPingTimeoutMs: 30000,
  activity: "control-frames-only",
} as const);

/** Kernel-owned discovery and event transport. No Lark socket crosses the boundary. */
export const LARK_SOCKET_PROFILE = Object.freeze({
  version: 1,
  feishuOrigin: "https://open.feishu.cn",
  larkOrigin: "https://open.larksuite.com",
  discoveryPath: "/callback/ws/endpoint",
  method: "POST",
  selector: "data.URL",
  protocol: "wss:",
  port: 443,
  pathPrefix: "/ws/",
  feishuHostPattern: "^msg(?:[0-9]+)?-frontier\\.feishu\\.cn$",
  larkHostPattern: "^msg(?:[0-9]+)?-frontier\\.larksuite\\.com$",
  redirect: "error",
} as const);
const larkProfile = z.strictObject({
  version: z.literal(LARK_SOCKET_PROFILE.version),
  feishuOrigin: z.literal(LARK_SOCKET_PROFILE.feishuOrigin),
  larkOrigin: z.literal(LARK_SOCKET_PROFILE.larkOrigin),
  discoveryPath: z.literal(LARK_SOCKET_PROFILE.discoveryPath),
  method: z.literal(LARK_SOCKET_PROFILE.method),
  selector: z.literal(LARK_SOCKET_PROFILE.selector),
  protocol: z.literal(LARK_SOCKET_PROFILE.protocol),
  port: z.literal(LARK_SOCKET_PROFILE.port),
  pathPrefix: z.literal(LARK_SOCKET_PROFILE.pathPrefix),
  feishuHostPattern: z.literal(LARK_SOCKET_PROFILE.feishuHostPattern),
  larkHostPattern: z.literal(LARK_SOCKET_PROFILE.larkHostPattern),
  redirect: z.literal(LARK_SOCKET_PROFILE.redirect),
});

const socketProfile = z.strictObject({
  version: z.literal(SLACK_SOCKET_PROFILE.version),
  discoveryOrigin: z.literal(SLACK_SOCKET_PROFILE.discoveryOrigin),
  discoveryPath: z.literal(SLACK_SOCKET_PROFILE.discoveryPath),
  method: z.literal(SLACK_SOCKET_PROFILE.method),
  selector: z.literal(SLACK_SOCKET_PROFILE.selector),
  protocol: z.literal(SLACK_SOCKET_PROFILE.protocol),
  port: z.literal(SLACK_SOCKET_PROFILE.port),
  hostPattern: z.literal(SLACK_SOCKET_PROFILE.hostPattern),
  redirect: z.literal(SLACK_SOCKET_PROFILE.redirect),
  pingIntervalMs: z.literal(SLACK_SOCKET_PROFILE.pingIntervalMs),
  initialMisses: z.literal(SLACK_SOCKET_PROFILE.initialMisses),
  pongTimeoutMs: z.literal(SLACK_SOCKET_PROFILE.pongTimeoutMs),
  serverPingTimeoutMs: z.literal(SLACK_SOCKET_PROFILE.serverPingTimeoutMs),
  activity: z.literal(SLACK_SOCKET_PROFILE.activity),
});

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
    scheme: z.literal("lark-socket"),
    profile: larkProfile,
    operation: z.literal("channel.connect"),
    purpose,
  }),
  z.strictObject({
    scheme: z.literal("slack-socket"),
    profile: socketProfile,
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
 * One reviewed credential use in `permissions.channelCredentials`. Each scheme names a
 * fixed host operation. The purpose explains the grant in both review languages.
 * API calls use the platform-only `apiUrl`. Webhook authentication runs on the original
 * request before the host dispatches a sanitized event.
 */
export type ChannelCredentialDeclaration =
  | {
      /** Attach the connection's botToken to an approved Slack Web API call. */
      scheme: "slack-bot";
      operation:
        | "channel.verify"
        | "channel.connect"
        | "channel.webhook"
        | "channel.send"
        | "channel.update"
        | "channel.sendFile"
        | "channel.setup.bot-token"
        | "channel.setup.bot-scopes";
      purpose: PermissionPurpose;
    }
  | {
      /** Check appToken without opening a socket or returning a discovery URL. */
      scheme: "slack-app-probe";
      operation: "channel.setup.app-token";
      purpose: PermissionPurpose;
    }
  | {
      /** Receive sanitized events over the kernel-managed long connection. */
      scheme: "lark-socket";
      operation: "channel.connect";
      /** Supply {@link LARK_SOCKET_PROFILE}. All fields are bound to the grant. */
      profile: {
        -readonly [K in keyof typeof LARK_SOCKET_PROFILE]: (typeof LARK_SOCKET_PROFILE)[K];
      };
      purpose: PermissionPurpose;
    }
  | {
      /** Discover and open one socket with appToken under the reviewed profile. */
      scheme: "slack-socket";
      operation: "channel.connect";
      /** Supply {@link SLACK_SOCKET_PROFILE}. All fields are bound to the grant. */
      profile: {
        -readonly [K in keyof typeof SLACK_SOCKET_PROFILE]: (typeof SLACK_SOCKET_PROFILE)[K];
      };
      purpose: PermissionPurpose;
    }
  | {
      /** Authenticate the timestamp and body with the connection's signingSecret. */
      scheme: "slack-signature";
      operation: "channel.webhook";
      purpose: PermissionPurpose;
    }
  | {
      /** Exchange the connection's appId and appSecret for a tenant token. */
      scheme: "lark-tenant";
      operation:
        | "channel.verify"
        | "channel.connect"
        | "channel.webhook"
        | "channel.send"
        | "channel.update"
        | "channel.sendFile";
      purpose: PermissionPurpose;
    }
  | {
      /** Read the deployment sign-in app's tenant for the channel's same-app check. */
      scheme: "lark-login-tenant";
      operation: "channel.verify" | "channel.connect";
      purpose: PermissionPurpose;
    }
  | {
      /** Authenticate Lark events using the configured encryptKey and verificationToken. */
      scheme: "lark-event";
      operation: "channel.webhook";
      purpose: PermissionPurpose;
    }
  | {
      /** Place botToken in the path of a fixed Telegram Bot API method. */
      scheme: "telegram-bot";
      operation:
        | "channel.verify"
        | "channel.connect"
        | "channel.webhook"
        | "channel.send"
        | "channel.update"
        | "channel.sendFile";
      purpose: PermissionPurpose;
    }
  | {
      /** Compare the Telegram secret header with the connection's webhookSecret. */
      scheme: "telegram-secret-header";
      operation: "channel.webhook";
      purpose: PermissionPurpose;
    };

/** Fixed source names for the packer's secret mark check. */
export const channelSecretFields = {
  "slack-bot": ["botToken"],
  "slack-signature": ["signingSecret"],
  "slack-app-probe": ["appToken"],
  "slack-socket": ["appToken"],
  "lark-socket": ["appSecret"],
  "lark-tenant": ["appSecret"],
  "lark-login-tenant": ["appSecret"],
  "lark-event": ["encryptKey", "verificationToken"],
  "telegram-bot": ["botToken"],
  "telegram-secret-header": ["webhookSecret"],
} satisfies Record<ChannelCredentialDeclaration["scheme"], string[]>;

/** The version binds the closed wire schemes. Widening one requires a new grant. */
export function channelCredentialKey(item: ChannelCredentialDeclaration): string {
  const key = `permissions.net.credential-exchange:channel-v1:${item.scheme}:${item.operation}`;
  if (item.scheme !== "slack-socket" && item.scheme !== "lark-socket") return key;
  const digest = createHash("sha256").update(sortedJson(item.profile)).digest("hex");
  return `${key}:${digest}`;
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
  /** Public identity derived by the host for this operation, when the vendor supports it.
   * Telegram supplies the decimal bot ID for stable storage keys across token rotation.
   * This is not proof of authentication or a grant. */
  readonly identity?: { readonly botId: string };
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
  openSocket(signal?: AbortSignal): Promise<{ platform: "slack"; socket: ExtensionWebSocket }>;
}
