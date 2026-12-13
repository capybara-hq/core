import { describe, expect, it } from "vitest";
import {
  CREDENTIAL_PLACEMENT_KEY_PREFIXES,
  type CredentialPlacementDeclaration,
  credentialPlacementKey,
  IDENTITY_EXCHANGE_KEY_PREFIX,
  identityExchangeKey,
  identityPolicySchema,
  PUSH_DELIVERY_KEY_PREFIXES,
  type PushDeliveryEndpoint,
  parseMarketplaceManifest,
  permissionKeys,
  pushDeliveryKey,
  pushExchangeKey,
  SLACK_SOCKET_PROFILE,
} from "../src/index.js";

/** Whether a marketplace entry may list these keys (as reviewed keys and as sensitive ones). */
function listable(keys: string[]) {
  const r = parseMarketplaceManifest({
    schemaVersion: 1,
    name: "Keys",
    plugins: [
      {
        name: "keys",
        summary: { en: "Keys" },
        permissions: { keys, sensitive: keys },
        source: {
          npm: {
            package: "@example/plugin-keys",
            version: "1.0.0",
            integrity: `sha512-${"A".repeat(86)}==`,
          },
        },
      },
    ],
  });
  return "errors" in r ? r.errors : [];
}

const purpose = { en: "Purpose", zh: "用途" };
const origin = "https://push.example";
const endpoints: PushDeliveryEndpoint[] = [
  {
    id: "bearer",
    origin,
    method: "POST",
    path: "/send/__CAPYBARA_PUSH_TOKEN__",
    token: { kind: "path-segment" },
    credential: { scheme: "bearer", field: "token" },
    purpose,
  },
  {
    id: "basic",
    origin,
    method: "POST",
    path: "/send",
    token: { kind: "body-field", pointer: "/to" },
    credential: { scheme: "basic", userField: "user", passwordField: "password" },
    purpose,
  },
  {
    id: "apns",
    origin,
    method: "POST",
    path: "/3/device/__CAPYBARA_PUSH_TOKEN__",
    token: { kind: "path-segment" },
    credential: {
      scheme: "apns-provider-token",
      privateKeyField: "key",
      teamIdField: "teamId",
      keyIdField: "keyId",
    },
    purpose,
  },
  {
    id: "fcm",
    origin,
    method: "POST",
    path: "/v1/projects/__CAPYBARA_PUSH_PROJECT__/messages:send",
    token: { kind: "body-field", pointer: "/message/token" },
    credential: {
      scheme: "google-service-account",
      accountField: "serviceAccount",
      exchange: {
        origin: "https://oauth2.example",
        path: "/token",
        scope: "https://www.googleapis.com/auth/firebase.messaging",
      },
    },
    purpose,
  },
];
const base = {
  operation: "directory.listMembers",
  destination: { kind: "origin", origin },
  pathPrefix: "/api",
  method: "GET",
  purpose,
} as const;
const placements: CredentialPlacementDeclaration[] = [
  { ...base, id: "bearer", scheme: "bearer", field: "token", placement: { kind: "bearer" } },
  {
    ...base,
    id: "header",
    scheme: "bearer",
    field: "token",
    placement: { kind: "named-header", name: "x-api-key" },
  },
  {
    ...base,
    id: "body",
    method: "POST",
    operation: "web-search.search",
    scheme: "bearer",
    field: "token",
    placement: { kind: "body-field", path: ["auth", "key"] },
  },
  {
    ...base,
    id: "exchange",
    scheme: "credential-exchange",
    placement: { kind: "bearer" },
    exchange: {
      destination: { kind: "origin", origin },
      path: "/token",
      fields: [{ name: "app_secret", configField: "secret" }],
      tokenPath: ["token"],
      expiresInPath: ["expire"],
    },
  },
];
const identity = identityPolicySchema.parse({
  label: { en: "Example", zh: "示例" },
  authorizeUrl: "https://id.example/authorize",
  tokenUrl: "https://id.example/token",
  body: "form",
  clientIdField: "clientId",
  clientSecretField: "clientSecret",
  publicFields: [],
  pkce: true,
  purpose,
  verification: {
    kind: "oidc",
    issuers: ["https://id.example"],
    jwksUrl: "https://id.example/keys",
    algorithms: ["RS256"],
    requiredClaims: [],
  },
  mapping: { subject: "sub", tenant: { kind: "claim", field: "hd" } },
});

describe("marketplace permission keys", () => {
  it("lists every push delivery and push exchange key, for every credential scheme", () => {
    const keys = endpoints.flatMap((e) => [pushDeliveryKey(e), pushExchangeKey(e) ?? []].flat());
    expect(keys.some((k) => k.includes("apns-provider-token"))).toBe(true);
    expect(keys.some((k) => k.includes("google-service-account:push-exchange"))).toBe(true);
    expect(listable(keys)).toEqual([]);
  });

  it("lists every credential placement and credential exchange key", () => {
    expect(listable(placements.map(credentialPlacementKey))).toEqual([]);
  });

  it("lists channel connection and setup grants", () => {
    const keys = permissionKeys({
      permissions: {
        channelCredentials: [
          {
            scheme: "slack-socket",
            operation: "channel.connect",
            profile: SLACK_SOCKET_PROFILE,
            purpose,
          },
          { scheme: "slack-app-probe", operation: "channel.setup.app-token", purpose },
          { scheme: "slack-bot", operation: "channel.sendFile", purpose },
        ],
      },
    });
    expect(keys).toHaveLength(3);
    expect(listable(keys)).toEqual([]);
  });

  it("lists the identity exchange key", () => {
    expect(listable([identityExchangeKey(identity)])).toEqual([]);
  });

  it("lists the canonical keys of a manifest with these declarations", () => {
    const keys = permissionKeys({
      provides: ["push-provider@1", "directory@1", "web-search@1", "identity-source@1"],
      permissions: {
        pushDelivery: endpoints,
        credentialPlacements: placements,
        identityPolicy: identity,
      },
    } as never);
    expect(keys.length).toBeGreaterThan(8);
    expect(listable(keys)).toEqual([]);
  });

  it("lists a key under every exported key prefix", () => {
    const prefixes = [
      ...PUSH_DELIVERY_KEY_PREFIXES,
      ...CREDENTIAL_PLACEMENT_KEY_PREFIXES,
      IDENTITY_EXCHANGE_KEY_PREFIX,
    ];
    expect(listable(prefixes.map((p) => `${p}x`))).toEqual([]);
  });

  it.each([
    "Permissions.tools",
    "permissions.Net:x",
    "-permissions.net:x",
    "permissions..net:x",
    "permissions.net.:x",
    ".permissions:x",
    "permissions.-net:x",
    "permissions.net-:x",
    "permissions net:x",
    "permissions.net:",
    "permissions.net:x\ny",
    "",
  ])("refuses the malformed key %j", (key) => {
    expect(listable([key])).not.toEqual([]);
  });
});
