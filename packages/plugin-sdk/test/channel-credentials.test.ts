import { describe, expect, it } from "vitest";
import {
  channelCredentialKey,
  ISOLATED_EXTENSION_POINTS,
  identityExchangeKey,
  identityPolicySchema,
  identityTenantExchangeKey,
  lintPermissionPurposes,
  permissionCatalogMatches,
  permissionKeys,
  validatePermissions,
} from "../src/index.js";

const purpose = { en: "Verify a connection.", zh: "验证连接。" };
const bot = { scheme: "slack-bot", operation: "channel.verify", purpose } as const;
const validate = (channelCredentials: unknown) =>
  validatePermissions("example", { channelCredentials }, ["channel@1"]);

describe("channel credential grants", () => {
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

  it("rejects unverified long connections, mixed platforms and configurable placement paths", () => {
    expect(validatePermissions("example", { channelCredentials: [bot] })).not.toEqual([]);
    expect(validate([{ ...bot, scheme: "slack-socket", operation: "channel.connect" }])).toEqual(
      [],
    );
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
