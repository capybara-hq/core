import { createHash } from "node:crypto";
import type { ExtensionPermissions } from "@capybara-hq/plugin-sdk";
import type { KernelNetCredential } from "../ctx/net.js";
import {
  type ModelBinding,
  type ModelIds,
  type ModelPlacement,
  type ModelRoute,
  modelBindings,
  modelConsentKey,
  modelRoutes,
} from "./model-routes.js";
import type { PrivateEndpoint } from "./private-endpoints.js";

type Endpoints = Readonly<Record<string, PrivateEndpoint>> | undefined;
type Permissions = Pick<
  ExtensionPermissions,
  "channelCredentials" | "net" | "credentialPlacements"
>;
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
    models?: ModelIds,
  ): { path: string; placement: { kind: "path" } | ModelPlacement; declared?: string } | undefined;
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
    return { path: `/bot${credential}/${method}`, placement: { kind: "path" as const } };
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
const routes = [telegramRoute, ...modelRoutes] as const;
export type PlatformReview = {
  telegramOrigin?: string | undefined;
  modelBindings?: ModelBinding[] | undefined;
};
export function platformRoute(
  plugin: string,
  permissions?: Permissions,
): PlatformRoute | undefined {
  return routes.find((row) => row.plugin === plugin && (!permissions || row.declared(permissions)));
}
export function platformHiddenPaths(
  plugin: string,
  permissions: Permissions | undefined,
  isolated = false,
) {
  const row = platformRoute(plugin, permissions ?? {});
  return row && (isolated || !("model" in row)) ? [row.field] : [];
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
export function modelRoute(plugin: string, permissions?: Permissions): ModelRoute | undefined {
  return modelRoutes.find((r) => r.plugin === plugin && (!permissions || r.declared(permissions)));
}
// Before adding a third route shape, move review generation onto each route row.
export function reviewedOrigins(
  plugin: string,
  read: () => Endpoints,
  config?: unknown,
): PlatformReview {
  const route = modelRoute(plugin);
  if (route) {
    const origin = platformOrigin(route, read());
    const bindings = origin ? modelBindings(route, origin, config) : [];
    return bindings.length ? { modelBindings: bindings } : {};
  }
  return plugin === telegramRoute.plugin
    ? { telegramOrigin: platformOrigin(telegramRoute, read()) }
    : {};
}
export function reviewOriginsFor(plugin: string, review: PlatformReview): PlatformReview {
  if (modelRoute(plugin))
    return review.modelBindings ? { modelBindings: review.modelBindings } : {};
  return plugin === telegramRoute.plugin ? { telegramOrigin: review.telegramOrigin } : {};
}
export function platformPurpose(plugin: string, permissions: Permissions, review: PlatformReview) {
  const row = telegramRoute;
  if (
    plugin !== row.plugin ||
    !row.declared(permissions) ||
    !permissions.net?.privateEndpoints?.some((e) => e.alias === row.alias)
  )
    return;
  const origin = review.telegramOrigin;
  if (origin) return { key: platformOriginKey(row, origin), ...row.purpose(origin) };
}
export function platformPurposes(plugin: string, permissions: Permissions, review: PlatformReview) {
  const single = platformPurpose(plugin, permissions, review);
  if (single) return [single];
  const route = modelRoute(plugin, permissions);
  if (!route || !permissions.net?.privateEndpoints?.some((e) => e.alias === route.alias)) return [];
  return (review.modelBindings ?? []).map((b) => ({
    key: modelConsentKey(route, b),
    ...route.purpose((b.endpoint ? b.endpoint + " @ " : "") + b.origin + b.prefix),
  }));
}

export type PlatformCall = {
  origin: string;
  org: string;
  operation: string;
  method: string;
  credential: string;
  model?: {
    keyless: boolean;
    binding: ModelBinding;
    /** The model ids a `{model}` path segment may name in this call ({@link modelIds}). */
    ids: ModelIds;
    credential: KernelNetCredential;
    authority?: AbortSignal | undefined;
  };
  init: RequestInit;
  /** The response body's idle bound (`ctx.net.fetch`'s `opts.idleTimeoutMs`), already accepted. */
  idleTimeoutMs?: number;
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
    const binding = request.model?.binding;
    const model = modelRoute(route.plugin);
    const current = () => {
      const value = readLive();
      if (model)
        return (
          !!binding &&
          binding.origin === origin &&
          modelBindings(model, origin, value).some(
            (b) => b.endpoint === binding.endpoint && b.prefix === binding.prefix,
          )
        );
      return !binding && (value === origin || value === `${origin}/`);
    };
    try {
      if (
        !current() ||
        new URL(origin).origin !== origin ||
        origin === route.publicOrigin ||
        init.redirect !== "error" ||
        !route.policy(operation, method, credential, init.method, request.model?.ids)
      )
        throw new Error(route.error);
      await bindGrant(
        model && binding ? modelConsentKey(model, binding) : platformOriginKey(route, origin),
      );
      if (!current()) throw new Error(route.error);
      privateValues.push(origin, new URL(origin).hostname);
      if (credential) privateValues.push(credential);
      return await send(request, current);
    } catch {
      // Neither the operator origin nor credential-bearing paths belong in broker errors.
      throw new Error(route.error);
    }
  };
}
