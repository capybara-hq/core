import { createHash, timingSafeEqual } from "node:crypto";
import {
  type ChannelApiRequest,
  type ChannelCredentialDeclaration as Declaration,
  type SetupCheckTarget,
  SLACK_SOCKET_PROFILE as slack,
  validateConfigUi,
} from "@capybara-hq/plugin-sdk";
import { configFields } from "../../config/fields.js";
import type { KernelExtensionNet } from "../../ctx/net.js";
import { isolatedDeploymentSchema } from "../../extensions/isolated/admission.js";
import type { PlatformBoundFetch } from "../../net/platform-routes.js";
import { telegramMethods } from "../../net/telegram-endpoint.js";
import type { EventRefusal } from "../lark-codec.js";

// Keep decimal IDs as strings. Only the first capture is public.
export const telegramToken = /^([0-9]{1,20}):([A-Za-z0-9_-]+)$/;

export function telegramParts(token: unknown) {
  return typeof token === "string" && token.length <= 4096 ? telegramToken.exec(token) : null;
}

export type Fields = Record<string, unknown>;
export type Scheme = Declaration["scheme"];
export type Operation = Declaration["operation"];
export type Probe = NonNullable<Extract<SetupCheckTarget, { kind: "channel-connection" }>["probe"]>;
export type RecordEvent = (refusal?: EventRefusal) => Promise<void>;

export type Environment = {
  fixture?: ReturnType<typeof import("../../extensions/isolation-test-seam.js").channelFixtureFor>;
  net: KernelExtensionNet;
  platformFetch?: PlatformBoundFetch | undefined;
  declarations: readonly Declaration[];
  network: readonly string[];
  deployment: unknown;
  grant: (key: string) => Promise<AbortSignal>;
  version?: string;
  org: string;
  signal: AbortSignal;
  config: unknown;
  operation: Operation;
};

export type Host = Pick<
  Environment,
  "fixture" | "net" | "network" | "declarations" | "grant" | "platformFetch"
> & {
  deployment: () => unknown;
  org: () => string;
  version: (config: unknown) => string;
};

export function deny(): never {
  throw new Error("Channel operation refused");
}

export function object(value: unknown): Fields {
  if (typeof value !== "object" || !value || Array.isArray(value)) return deny();
  return value as Fields;
}

export function field(data: Fields, key: string) {
  const value = data[key];
  return typeof value === "string" && value.length > 0 && value.length <= 4096 ? value : deny();
}

export const sources: Record<Scheme, string[]> = {
  "slack-bot": ["botToken"],
  "slack-signature": ["signingSecret"],
  "slack-socket": ["appToken"],
  "slack-app-probe": ["appToken"],
  "telegram-bot": ["botToken"],
  "telegram-secret-header": ["webhookSecret"],
  "lark-login-tenant": [],
  "lark-tenant": ["appSecret"],
  "lark-socket": ["appSecret"],
  "lark-event": ["encryptKey", "verificationToken"],
};

function vendorFormats(vendor: string | undefined): Record<string, RegExp> {
  if (vendor === "slack") return { botToken: /^xoxb-/, appToken: /^xapp-/ };
  if (vendor === "telegram")
    return { botToken: telegramToken, webhookSecret: /^[A-Za-z0-9_-]{1,256}$/ };
  if (vendor === "lark") return { appId: /^cli_[0-9a-fA-F]{16}$/ };
  return {};
}

export function channelSchema(raw: unknown, items: readonly Declaration[]) {
  const schema = isolatedDeploymentSchema(raw);
  const marks = new Set(
    configFields(schema)
      .filter((f) => f.meta?.secret)
      .map((f) => f.path),
  );
  const expected = new Set(items.flatMap((d) => sources[d.scheme]));
  if (
    marks.size !== expected.size ||
    [...marks].some((path) => !expected.has(path)) ||
    validateConfigUi(object(raw), "connection").length
  )
    return deny();
  const vendor = items[0]?.scheme.split("-")[0];
  return schema.superRefine((value, ctx) => {
    const fields = object(value);
    const formats = vendorFormats(vendor);
    for (const key of new Set([...expected, ...Object.keys(formats)])) {
      const v = fields[key];
      if (
        v !== undefined &&
        (typeof v !== "string" || !v.length || v.length > 4096 || formats[key]?.test(v) === false)
      )
        ctx.addIssue({ code: "custom", path: [key], message: "Invalid channel credential format" });
    }
  });
}

export function same(value: unknown, expected: unknown) {
  if (typeof value !== "string" || typeof expected !== "string" || !expected) return false;
  return timingSafeEqual(
    createHash("sha256").update(value).digest(),
    createHash("sha256").update(expected).digest(),
  );
}

export function fresh(ts: string | undefined, now: number): ts is string {
  return !!ts && /^\d{1,12}$/.test(ts) && Math.abs(now / 1000 - Number(ts)) <= 300;
}

export function sanitized(value: unknown, privateValues: readonly string[] = []): string {
  const json = JSON.stringify(value, (key, v) =>
    /^(?:token|.*_token|response_urls?|upload_url|authorization|app_secret|secret)$/i.test(key)
      ? undefined
      : v,
  );
  if (
    !json ||
    privateValues.some(
      (secret) => secret && (json.includes(secret) || json.includes(encodeURIComponent(secret))),
    )
  )
    return deny();
  return json;
}

export function slackDestination(value: unknown) {
  if (typeof value !== "string" || !/^wss:\/\/[^@#\\\s]+$/.test(value)) return deny();
  const url = new URL(value);
  if (
    url.protocol !== slack.protocol ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !new RegExp(slack.hostPattern).test(url.hostname)
  )
    return deny();
  return url;
}

export const allowed: Record<
  ChannelApiRequest["platform"],
  Partial<Record<Operation, readonly string[]>>
> = {
  slack: {
    "channel.verify": ["auth.test"],
    "channel.connect": ["auth.test", "users.info"],
    "channel.webhook": ["auth.test", "users.info"],
    "channel.send": ["conversations.open", "chat.postMessage"],
    "channel.update": ["chat.update"],
    "channel.sendFile": [
      "conversations.open",
      "files.getUploadURLExternal",
      "files.completeUploadExternal",
    ],
  },
  telegram: telegramMethods,
  lark: {
    "channel.verify": ["bot.info", "tenant.query", "login-tenant.query"],
    "channel.connect": ["bot.info", "tenant.query", "login-tenant.query", "users.get"],
    "channel.webhook": ["bot.info", "tenant.query", "users.get"],
    "channel.send": ["messages.create", "messages.reply"],
    "channel.update": ["messages.update"],
    "channel.sendFile": ["images.create", "files.create", "messages.create", "messages.reply"],
  },
};

export function larkRoute(api: Extract<ChannelApiRequest, { platform: "lark" }>): [string, string] {
  const id =
    "id" in api && typeof api.id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(api.id)
      ? api.id
      : undefined;
  switch (api.method) {
    case "bot.info":
      return ["GET", "bot/v3/info"];
    case "tenant.query":
    case "login-tenant.query":
      return ["GET", "tenant/v2/tenant/query"];
    case "users.get":
      return ["GET", `contact/v3/users/${id ?? deny()}?user_id_type=open_id`];
    case "messages.create":
      return ["POST", "im/v1/messages?receive_id_type=chat_id"];
    case "messages.reply":
      return ["POST", `im/v1/messages/${id ?? deny()}/reply`];
    case "messages.update":
      return ["PATCH", `im/v1/messages/${id ?? deny()}`];
    case "images.create":
      return ["POST", "im/v1/images"];
    case "files.create":
      return ["POST", "im/v1/files"];
    default:
      return deny();
  }
}

export async function read(response: Response, limit = 4 * 1024 * 1024) {
  if (!response.body) return deny();
  const reader = response.body.getReader(),
    parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > limit) return deny();
      parts.push(next.value);
    }
    return object(JSON.parse(Buffer.concat(parts).toString()));
  } finally {
    await reader.cancel().catch(() => {});
  }
}
