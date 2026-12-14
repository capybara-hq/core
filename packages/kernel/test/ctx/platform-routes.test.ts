import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createExtensionNet } from "../../src/ctx/net.js";
import { readPlatformReview } from "../../src/extensions/platform-route-review.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import {
  bindPlatformRoute,
  type PlatformBoundFetch,
  type PlatformCall,
  platformHiddenPaths,
  platformOrigin,
  platformOriginKey,
  platformPurpose,
  platformPurposes,
  platformRoute,
  reviewedOrigins,
  telegramRoute,
} from "../../src/net/platform-routes.js";

const origin = "https://gateway.internal";
const purpose = { en: "Bot API", zh: "机器人接口" };
const permissions = {
  channelCredentials: [
    { scheme: "telegram-bot" as const, operation: "channel.verify" as const, purpose },
  ],
  net: { privateEndpoints: [{ alias: "telegram-api", purpose }] },
};
const endpoint = { plugins: ["telegram"], origin, pathPrefix: "/", allowLoopback: false };
const call: PlatformCall = {
  origin,
  org: "one",
  operation: "channel.webhook",
  method: "getMe",
  credential: "123:fixture",
  init: { method: "POST", redirect: "error" },
};
const grant = async () => {};

describe("platform routes", () => {
  it("uses the same declaration for projection and review, and never selects another plugin or alias", () => {
    const endpoints = { "telegram-api": { ...endpoint, origin: "https://GATEWAY.internal:443/" } };
    expect(platformRoute("telegram", permissions)).toBe(telegramRoute);
    expect(platformHiddenPaths("telegram", permissions)).toEqual(["apiUrl"]);
    expect(platformHiddenPaths("telegram", {})).toEqual([]);
    expect(platformHiddenPaths("other", permissions)).toEqual([]);
    expect(platformRoute("other", permissions)).toBeUndefined();
    expect(platformOrigin(telegramRoute, { other: endpoints["telegram-api"] })).toBeUndefined();
    expect(
      platformOrigin(telegramRoute, { "telegram-api": { ...endpoint, plugins: ["other"] } }),
    ).toBeUndefined();
    const review = reviewedOrigins("telegram", () => endpoints);
    expect(platformPurpose("telegram", permissions, review)?.key).toBe(
      platformOriginKey(telegramRoute, origin),
    );
    expect(platformPurpose("other", permissions, review)).toBeUndefined();
    expect(
      platformPurpose("telegram", { channelCredentials: permissions.channelCredentials }, review),
    ).toBeUndefined();
  });
  it("refuses a live origin change during authorization before transport", async () => {
    let live = origin;
    const send = vi.fn(async () => new Response());
    const fetch = bindPlatformRoute(telegramRoute, () => live, send);
    await expect(
      fetch(
        call,
        async (key) => {
          expect(key).toBe(platformOriginKey(telegramRoute, origin));
          live = "https://new.internal";
        },
        [],
      ),
    ).rejects.toThrow(telegramRoute.error);
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    { operation: "channel.send" },
    { method: "getMe?query" },
    { operation: "constructor" },
    { credential: "123:bad/path" },
    { init: { method: "POST", redirect: "follow" as const } },
  ])("refuses an invalid operation or request before transport %#", async (change) => {
    const send = vi.fn(async () => new Response());
    const fetch = bindPlatformRoute(telegramRoute, () => origin, send);
    await expect(fetch({ ...call, ...change }, grant, [])).rejects.toThrow(telegramRoute.error);
    expect(send).not.toHaveBeenCalled();
  });
  it("masks the destination and credential when the transport fails", async () => {
    const values: string[] = [];
    const fetch = bindPlatformRoute(
      telegramRoute,
      () => origin,
      async () => {
        throw new Error(origin + call.credential);
      },
    );
    await expect(fetch(call, grant, values)).rejects.toThrow(/^Telegram endpoint refused$/);
    expect(values).toEqual(expect.arrayContaining([origin, "gateway.internal", call.credential]));
  });
  it("revokes a response after headers and refuses later calls without a fallback", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.method ?? "");
      res.writeHead(200);
      res.write("first");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const lease = new AbortController();
    const closed = new AbortController();
    let live = local;
    let operator = local;
    let onAliasGrant = () => {};
    let fetch: PlatformBoundFetch | undefined;
    const net = createExtensionNet({
      plugin: "telegram",
      signal: closed.signal,
      log: { warn() {} },
      config: {
        get: () => ({
          net: {
            privateEndpoints: {
              "telegram-api": { ...endpoint, origin: operator, allowLoopback: true },
            },
            noProxy: [],
            allowInsecureLoopback: false,
          },
        }),
      } as unknown as KernelConfigService,
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      privateEndpointDeclared: (alias) => alias === "telegram-api",
      privateEndpointGranted: async () => {
        onAliasGrant();
        return { allowed: true, signal: lease.signal };
      },
      bindPlatform(send) {
        fetch = bindPlatformRoute(telegramRoute, () => live, send);
      },
    });
    try {
      expect(net).not.toHaveProperty("bindPlatform");
      if (!fetch) throw new Error("Missing host route");
      const send = fetch;
      const run = () => withOrgScope("one", () => send({ ...call, origin: local }, grant, []));
      // Both sides are re-read after the asynchronous alias grant.
      onAliasGrant = () => {
        live = origin;
      };
      await expect(run()).rejects.toThrow(telegramRoute.error);
      live = local;
      onAliasGrant = () => {
        operator = origin;
      };
      await expect(run()).rejects.toThrow(telegramRoute.error);
      expect(seen).toEqual([]);
      operator = local;
      onAliasGrant = () => {};
      const response = await run();
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing body");
      expect((await reader.read()).done).toBe(false);
      lease.abort();
      await expect(reader.read()).rejects.toThrow();
      await expect(run()).rejects.toThrow(telegramRoute.error);
      expect(seen).toEqual(["POST"]);
    } finally {
      closed.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("model platform routes", () => {
  const gateway = { "llm-gateway": { ...endpoint, plugins: ["openai-compatible", "anthropic"] } };
  const perms = {
    net: { privateEndpoints: [{ alias: "llm-gateway", purpose }] },
    credentialPlacements: [
      {
        id: "chat",
        scheme: "bearer",
        field: "apiKeys",
        operation: "model-provider.stream",
        method: "POST",
        pathPrefix: "/chat/completions",
        destination: { kind: "model-endpoint", field: "endpoints" },
        placement: { kind: "bearer" },
        purpose,
      } as const,
    ],
  };
  const config = (prefix = "/v1") => ({
    endpoints: ["west", "east"].map((name) => ({
      name,
      baseUrl: origin + prefix,
      models: [{ id: "chat" }],
    })),
  });
  it("binds separate consent to each named endpoint and its exact prefix", () => {
    const rows = (prefix: string) =>
      platformPurposes(
        "openai-compatible",
        perms,
        reviewedOrigins("openai-compatible", () => gateway, config(prefix)),
      );
    const before = rows("/v1");
    expect(before).toHaveLength(2);
    expect(before[0]?.key).not.toBe(before[1]?.key);
    expect(rows("/v2").some((row) => before.some((b) => b.key === row.key))).toBe(false);
    expect(
      platformPurposes(
        "openai-compatible",
        { ...perms, credentialPlacements: [] },
        reviewedOrigins("openai-compatible", () => gateway, config()),
      ),
    ).toEqual([]);
  });
  it("reviews the effective file prefix ahead of the stored prefix and excludes secrets", async () => {
    const plugin = "openai-compatible";
    const query = {
      selectFrom: () => query,
      select: () => query,
      where: () => query,
      executeTakeFirst: async () => ({ config: config("/stored") }),
    };
    const review = (file: object) =>
      readPlatformReview(
        plugin,
        { net: { privateEndpoints: gateway }, extensionConfig: { [plugin]: file } } as never,
        () => query as never,
      );
    for (const [file, prefix] of [
      [{}, "/stored"],
      [config("/file"), "/file"],
    ] as const) {
      expect(await review({ ...file, apiKeys: { west: "hidden" } })).toEqual({
        modelBindings: ["west", "east"].map((endpoint) => ({ endpoint, origin, prefix })),
      });
    }
  });
  it("refuses ambiguous names and noncanonical prefixes at review", () => {
    const review = (fields: object) => reviewedOrigins("openai-compatible", () => gateway, fields);
    const [west] = config().endpoints;
    expect(review({ endpoints: [west, west] })).toEqual({});
    for (const path of ["/v1/../v2", "//v2", "/v2?", "/v2#fragment", "/%76"]) {
      expect(review(config(path))).toEqual({});
    }
  });
  it("chooses credential placement solely from the operation table", () => {
    expect(telegramRoute.policy("channel.verify", "getMe", call.credential, "POST")).toEqual({
      path: "/bot123:fixture/getMe",
      placement: { kind: "path" },
    });
    expect(
      platformRoute("openai-compatible")?.policy(
        "model-provider.stream",
        "/chat/completions",
        "",
        "POST",
      ),
    ).toEqual({ path: "/chat/completions", placement: { kind: "bearer" } });
    expect(
      platformRoute("anthropic")?.policy("model-provider.stream", "/v1/messages", "", "POST"),
    ).toEqual({ path: "/v1/messages", placement: { kind: "named-header", name: "x-api-key" } });
  });
});
