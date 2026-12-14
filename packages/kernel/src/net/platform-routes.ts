import { createHash } from "node:crypto";
import type { ExtensionPermissions } from "@capybara-hq/plugin-sdk";
import type { PrivateEndpoint } from "./private-endpoints.js";

type Endpoints = Readonly<Record<string, PrivateEndpoint>> | undefined;
type Permissions = Pick<ExtensionPermissions, "channelCredentials" | "net">;
export interface PlatformRoute {
  readonly plugin: string;
  readonly alias: string;
  readonly field: string;
  readonly consentPrefix: string;
  readonly reviewField: string;
  readonly publicOrigin: string;
  readonly error: string;
  declared(permissions: Permissions): boolean;
  purpose(origin: string): { en: string; zh: string };
  policy(
    operation: string,
    method: string,
    credential: string,
    verb: string | undefined,
  ): string | undefined;
}

const methods: Readonly<Record<string, readonly string[]>> = {
  "channel.verify": ["getMe", "getWebhookInfo"],
  "channel.connect": ["getMe", "getWebhookInfo", "getUpdates", "answerCallbackQuery"],
  "channel.webhook": ["getMe", "answerCallbackQuery"],
  "channel.send": ["sendMessage", "sendRichMessage"],
  "channel.update": ["editMessageText"],
  "channel.sendFile": ["sendPhoto", "sendDocument"],
};

export const telegramRoute = {
  plugin: "telegram",
  alias: "telegram-api",
  field: "apiUrl",
  consentPrefix: "permissions.net.credential-exchange:telegram-origin-v1:",
  reviewField: "telegramOrigin",
  publicOrigin: "https://api.telegram.org",
  error: "Telegram endpoint refused",
  declared: (p) => p.channelCredentials?.some((d) => d.scheme === "telegram-bot") === true,
  policy(operation, method, credential, verb) {
    if (
      verb !== "POST" ||
      !/^\d+:[A-Za-z0-9_-]+$/.test(credential) ||
      !Object.hasOwn(methods, operation) ||
      !methods[operation]?.includes(method)
    )
      return;
    return `/bot${credential}/${method}`;
  },
  purpose(origin) {
    const plain = origin.startsWith("http:");
    return {
      en: `Organization channel calls use the platform's private telegram-api endpoint ${origin}. ${plain ? "HTTP sends the bot token in clear text to this origin." : "The host sends the bot token to this origin over HTTPS."}`,
      zh: `组织渠道调用使用平台配置的专用端点 telegram-api（${origin}）。${plain ? "HTTP 会以明文向该地址发送机器人令牌。" : "平台通过 HTTPS 向该地址发送机器人令牌。"}`,
    };
  },
} as const satisfies PlatformRoute;
export { methods as telegramMethods };

// A revision has at most one platform route. No lookup takes a caller-selected alias.
const routes = [telegramRoute] as const;
export type PlatformReview = { [K in (typeof routes)[number]["reviewField"]]?: string | undefined };
export function platformRoute(
  plugin: string,
  permissions?: Permissions,
): PlatformRoute | undefined {
  return routes.find((row) => row.plugin === plugin && (!permissions || row.declared(permissions)));
}
export function platformHiddenPaths(plugin: string, permissions: Permissions | undefined) {
  const row = platformRoute(plugin, permissions ?? {});
  return row ? [row.field] : [];
}
export function platformOrigin(route: PlatformRoute, endpoints: Endpoints) {
  const endpoint = endpoints?.[route.alias];
  if (!endpoint?.plugins.includes(route.plugin)) return;
  const origin = new URL(endpoint.origin).origin;
  return origin === route.publicOrigin ? undefined : origin;
}
export function platformOriginKey(route: PlatformRoute, origin: string) {
  return route.consentPrefix + createHash("sha256").update(origin).digest("hex");
}
export function isPlatformOriginKey(key: string) {
  return routes.some((row) => key.startsWith(row.consentPrefix));
}
export function reviewedOrigins(plugin: string, read: () => Endpoints): PlatformReview {
  const row = platformRoute(plugin);
  return row ? { [row.reviewField]: platformOrigin(row, read()) } : {};
}
export function reviewOriginsFor(plugin: string, review: PlatformReview): PlatformReview {
  const row = routes.find((route) => route.plugin === plugin);
  return row ? { [row.reviewField]: review[row.reviewField] } : {};
}
export function platformPurpose(plugin: string, permissions: Permissions, review: PlatformReview) {
  const row = routes.find((route) => route.plugin === plugin && route.declared(permissions));
  if (!row || !permissions.net?.privateEndpoints?.some((e) => e.alias === row.alias)) return;
  const origin = review[row.reviewField];
  if (!origin) return;
  return { key: platformOriginKey(row, origin), ...row.purpose(origin) };
}

export type PlatformCall = {
  origin: string;
  org: string;
  operation: string;
  method: string;
  credential: string;
  init: RequestInit;
};
export type PlatformTransport = (call: PlatformCall, current: () => boolean) => Promise<Response>;
export type PlatformBoundFetch = (
  call: PlatformCall,
  bindGrant: (key: string) => Promise<void>,
  privateValues: string[],
) => Promise<Response>;

/** Captured by one revision's host broker. Its grant and live config never cross RPC. */
export function bindPlatformRoute(
  route: PlatformRoute,
  readLive: () => unknown,
  send: PlatformTransport,
): PlatformBoundFetch {
  return async (call, bindGrant, privateValues) => {
    // The broker owns this input. Capture it before any asynchronous grant check.
    const request = { ...call, init: { ...call.init } };
    const { origin, operation, method, credential, init } = request;
    const current = () => {
      const value = readLive();
      return value === origin || value === `${origin}/`;
    };
    try {
      if (
        !current() ||
        new URL(origin).origin !== origin ||
        origin === route.publicOrigin ||
        init.redirect !== "error" ||
        !route.policy(operation, method, credential, init.method)
      )
        throw new Error(route.error);
      await bindGrant(platformOriginKey(route, origin));
      if (!current()) throw new Error(route.error);
      privateValues.push(origin, new URL(origin).hostname, credential);
      return await send(request, current);
    } catch {
      // Neither the operator origin nor credential-bearing paths belong in broker errors.
      throw new Error(route.error);
    }
  };
}
