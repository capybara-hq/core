import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import type { channelCredentialsSchema } from "../src/channel-credentials.js";
import {
  type ChannelCredentialDeclaration,
  channelCredentialKey,
  ISOLATED_EXTENSION_POINTS,
  identityExchangeKey,
  identityPolicySchema,
  identityTenantExchangeKey,
  lintPermissionPurposes,
  parsePluginManifest,
  permissionCatalogMatches,
  permissionKeys,
  SLACK_SOCKET_PROFILE,
  validatePermissions,
} from "../src/index.js";

const purpose = { en: "Verify a connection.", zh: "验证连接。" };
const bot = { scheme: "slack-bot", operation: "channel.verify", purpose } as const;
const validate = (channelCredentials: unknown) =>
  validatePermissions("example", { channelCredentials }, ["channel@1"]);

describe("channel credential grants", () => {
  it("keeps the public union identical to the runtime declaration schema", () => {
    type Parsed = z.infer<typeof channelCredentialsSchema>[number];
    expectTypeOf<ChannelCredentialDeclaration>().toEqualTypeOf<Parsed>();
  });

  it("binds each reviewed operation to a separate sensitive key without marking channel", () => {
    const send = { ...bot, operation: "channel.send" } as const;
    const input = { permissions: { channelCredentials: [bot, send] } };
    expect(validate(input.permissions.channelCredentials)).toEqual([]);
    const keys = permissionKeys(input);
    expect(new Set(keys)).toEqual(new Set([channelCredentialKey(bot), channelCredentialKey(send)]));
    expect(keys).toHaveLength(2);
    expect(channelCredentialKey(bot)).not.toBe(channelCredentialKey(send));
    for (const key of keys) {
      expect(permissionCatalogMatches(key)).toMatchObject([{ risk: "sensitive" }]);
      expect(lintPermissionPurposes(input).purposes.get(key)).toEqual(purpose);
    }
    expect(ISOLATED_EXTENSION_POINTS).not.toContain("channel@1");
  });

  it.each(["slack-signature", "lark-event", "telegram-secret-header"])(
    "limits %s to inbound authentication",
    (scheme) => {
      const hook = { scheme, operation: "channel.webhook", purpose };
      expect(validate([hook])).toEqual([]);
      expect(validate([{ ...hook, operation: "channel.send" }])).not.toEqual([]);
      expect(validate([{ ...hook, header: "arbitrary" }])).not.toEqual([]);
    },
  );

  it("restricts setup probes to their declared check and credential", () => {
    const app = { scheme: "slack-app-probe", operation: "channel.setup.app-token", purpose };
    expect(validate([app])).not.toEqual([]);
    expect(
      validatePermissions("example", { channelCredentials: [app], setupChecks: ["app-token"] }, [
        "channel@1",
      ]),
    ).toEqual([]);
    expect(validate([{ ...app, operation: "channel.connect" }])).not.toEqual([]);
  });

  it("binds discovery, the WSS host family and socket-local heartbeat into approval", () => {
    const item = {
      scheme: "slack-socket",
      operation: "channel.connect",
      purpose,
      profile: SLACK_SOCKET_PROFILE,
    } as const;
    expect(validate([item])).toEqual([]);
    expect(validate([{ scheme: item.scheme, operation: item.operation, purpose }])).not.toEqual([]);
    expect(item.profile).toMatchObject({
      version: 1,
      discoveryOrigin: "https://slack.com",
      discoveryPath: "/api/apps.connections.open",
      method: "POST",
      selector: "url",
      protocol: "wss:",
      port: 443,
      redirect: "error",
      pingIntervalMs: 5000,
      initialMisses: 3,
      pongTimeoutMs: 5000,
      serverPingTimeoutMs: 30000,
      activity: "control-frames-only",
    });
    const hosts = new RegExp(item.profile.hostPattern);
    for (const host of ["wss-primary.slack.com", "wss-backup.slack.com", "wss-111.slack.com"])
      expect(hosts.test(host)).toBe(true);
    for (const host of [
      "slack.com",
      "wss-x.slack.com",
      "other.wss-1.slack.com",
      "wss-1.slack.com.example",
      "wss-1Xslack.com",
    ])
      expect(hosts.test(host)).toBe(false);
    for (const edit of [
      { version: 2 },
      { discoveryOrigin: "https://other.example" },
      { method: "GET" },
      { selector: "alternate" },
      { hostPattern: ".*" },
      { port: 444 },
      { redirect: "follow" },
      { pingIntervalMs: 100 },
      { initialMisses: 4 },
      { pongTimeoutMs: 100 },
      { serverPingTimeoutMs: 60000 },
      { activity: "all" },
      { rawPing: true },
    ]) {
      // Model a future SDK's changed profile. Today's parser must refuse it.
      const changed = structuredClone(item);
      Object.assign(changed.profile, edit);
      expect(validate([changed])).not.toEqual([]);
      expect(channelCredentialKey(changed)).not.toBe(channelCredentialKey(item));
    }
    expect(channelCredentialKey({ ...item, purpose: { ...purpose, en: "New wording" } })).toBe(
      channelCredentialKey(item),
    );
  });

  it("rejects unverified long connections, mixed platforms and configurable placement paths", () => {
    expect(validatePermissions("example", { channelCredentials: [bot] })).not.toEqual([]);
    const poll = { ...bot, scheme: "telegram-bot", operation: "channel.connect" };
    expect(validate([poll])).toEqual([]);
    for (const invalid of [
      [],
      [bot, bot],
      [bot, poll],
      [{ ...poll, path: "/bot{token}/anything" }],
      [{ ...bot, field: "clientSecret" }],
      [{ ...bot, purpose: { en: "Only" } }],
      [{ ...poll, scheme: "lark-socket" }],
      [{ ...poll, scheme: "feishu-socket" }],
      [{ ...poll, scheme: "slack-socket", host: "*.slack.com" }],
    ])
      expect(validate(invalid)).not.toEqual([]);
  });
});

const origin = "https://open.larksuite.com/open-apis";
const verification = {
  kind: "lark-profile",
  profileUrl: `${origin}/authen/v1/user_info`,
  envelope: "data",
  requiredClaims: ["open_id", "tenant_key"],
  tenantTokenUrl: `${origin}/auth/v3/tenant_access_token/internal`,
  tenantQueryUrl: `${origin}/tenant/v2/tenant/query`,
  purpose: { en: "Check the sign-in app tenant.", zh: "核对登录应用的租户。" },
};
const policy = {
  label: { en: "Lark", zh: "飞书" },
  authorizeUrl: "https://accounts.larksuite.com/open-apis/authen/v1/authorize",
  tokenUrl: `${origin}/authen/v2/oauth/token`,
  body: "json",
  clientIdField: "appId",
  clientSecretField: "appSecret",
  publicFields: [],
  pkce: true,
  purpose,
  verification,
  mapping: { subject: "open_id", tenant: { kind: "claim", field: "tenant_key" } },
};

describe("reviewed Lark profile and sign-in app tenant exchange", () => {
  it("ties the channel's login-app comparison to its sign-in policy", () => {
    const channelCredentials = [
      { scheme: "lark-login-tenant", operation: "channel.verify", purpose },
    ];
    expect(validate(channelCredentials)).not.toEqual([]);
    expect(
      validatePermissions("lark", { channelCredentials, identityPolicy: policy }, [
        "channel@1",
        "identity-source@1",
      ]),
    ).toEqual([]);
  });

  it("requires two grants with their own purposes and no configured tenant", () => {
    const parsed = identityPolicySchema.parse(policy);
    const input = { permissions: { identityPolicy: parsed } };
    const aux = identityTenantExchangeKey(parsed);
    if (!aux) throw new Error("Missing tenant exchange grant");
    expect(aux).not.toBe(identityExchangeKey(parsed));
    expect(permissionKeys(input).sort()).toEqual([identityExchangeKey(parsed), aux].sort());
    expect(lintPermissionPurposes(input).purposes.get(aux)).toEqual(verification.purpose);
    expect(permissionCatalogMatches(aux)).toMatchObject([{ risk: "sensitive" }]);
  });

  it("binds both exchanges to reviewed destinations and excludes descriptive text", () => {
    const keys = (input: unknown) => {
      const parsed = identityPolicySchema.parse(input);
      return [identityExchangeKey(parsed), identityTenantExchangeKey(parsed)];
    };
    const original = keys(policy);
    expect(keys({ ...policy, verification: { ...verification, purpose } })).toEqual(original);
    const changed = keys(
      JSON.parse(JSON.stringify(policy).replaceAll("open.larksuite.com", "open.example")),
    );
    expect(changed[0]).not.toEqual(original[0]);
    expect(changed[1]).not.toEqual(original[1]);
  });

  it("rejects substitutions, fallback claims, unverified email authority and weaker OAuth", () => {
    for (const change of [
      { pkce: false },
      { tokenUrl: "invalid" },
      { authorizeUrl: "https://accounts.example/other" },
      { body: "form" },
      { clientSecretField: "directory.appSecret" },
      { authorizeParams: { scope: "extra" } },
      { mapping: { ...policy.mapping, emailVerified: "verified" } },
      { mapping: { ...policy.mapping, tenant: { ...policy.mapping.tenant, fallback: "other" } } },
    ])
      expect(identityPolicySchema.safeParse({ ...policy, ...change }).success).toBe(false);
    for (const change of [
      { expectedTenantField: "display_id" },
      { requiredClaims: ["open_id"] },
      { tenantQueryUrl: "https://other.example/open-apis/tenant/v2/tenant/query" },
      { tenantTokenUrl: `${origin}/auth/v3/other` },
      { tenantQueryUrl: `${verification.tenantQueryUrl}?tenant=other` },
    ])
      expect(
        identityPolicySchema.safeParse({ ...policy, verification: { ...verification, ...change } })
          .success,
      ).toBe(false);
  });
});

describe("packaged Lark app identity", () => {
  const marked = { type: "string", "x-secret": true };
  const platform = { "x-platform-only": true };
  const publicId = { type: "string" };
  function errors(
    login: boolean,
    appId?: Record<string, unknown>,
    {
      other = false,
      declaration = "public",
      root = false,
    }: {
      other?: boolean;
      declaration?: "public" | "secret" | "absent";
      root?: boolean;
    } = {},
  ) {
    const fields = [{ path: "apiUrl", secret: false, hot: false }];
    if (login) fields.push({ path: "appSecret", secret: true, hot: false });
    if (declaration !== "absent" && (login || other))
      fields.push({ path: "appId", secret: declaration === "secret", hot: false });
    const result = parsePluginManifest({
      schemaVersion: 1,
      name: "lark",
      version: "1.0.0",
      publisher: "Example",
      description: "Lark fixture",
      extension: {
        entry: "./dist/index.mjs",
        manifest: {
          name: "lark",
          version: "1.0.0",
          sdk: "^0.1.0-rc.0",
          provides: ["channel@1", ...(login ? ["identity-source@1"] : [])],
          requires: [],
          optional: [],
          config: { deployment: fields },
          permissions: {
            ...(login && { identityPolicy: policy }),
            channelCredentials: [
              {
                scheme: login ? "lark-login-tenant" : "lark-tenant",
                operation: "channel.verify",
                purpose,
              },
            ],
          },
        },
        configSchemas: {
          deployment: {
            type: "object",
            ...(root && platform),
            properties: {
              apiUrl: { type: "string", ...platform },
              ...(login && { appSecret: { ...marked, ...platform } }),
              ...(login && appId && { appId }),
              ...(!login && other && { appId: { ...publicId, ...platform } }),
            },
          },
          channel: {
            type: "object",
            properties: {
              ...(!login && { appSecret: marked }),
              ...(!login && appId && { appId }),
              ...(login && other && { appId: publicId }),
            },
          },
        },
      },
    });
    return "errors" in result ? result.errors.join(" ") : "";
  }

  it.each([false, true])(
    "checks the public appId on its own credential source (login %s)",
    (login) => {
      const level = login ? platform : {};
      expect(errors(login, { ...publicId, ...level })).toBe("");
      expect(errors(login)).toContain("appId");
      expect(errors(login, undefined, { other: true })).toContain("appId");
      expect(errors(login, { ...marked, ...level })).toContain("appId");
      expect(errors(login, { type: "number", ...level })).toContain("appId");
    },
  );

  it("requires a public deployment field and accepts an optional login ID under a platform-only root", () => {
    expect(errors(true, publicId)).toContain("appId");
    for (const declaration of ["secret", "absent"] as const) {
      expect(errors(true, { ...publicId, ...platform }, { declaration })).toContain("appId");
    }
    expect(errors(true, publicId, { root: true })).toBe("");
  });
});

it("binds the closed Lark profile to connect only", async () => {
  const { LARK_SOCKET_PROFILE: profile } = await import("../src/index.js");
  const item = { scheme: "lark-socket", operation: "channel.connect", profile, purpose } as const;
  expect(validate([item])).toEqual([]);
  expect(channelCredentialKey(item)).toMatch(/:channel.connect:[a-f0-9]{64}$/);
  for (const override of [
    { operation: "channel.send" },
    { profile: { ...profile, redirect: "follow" } },
    { profile: { ...profile, url: "https://example.org" } },
  ])
    expect(validate([{ ...item, ...override }])).not.toEqual([]);
});
