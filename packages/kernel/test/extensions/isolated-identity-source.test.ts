import { createHash } from "node:crypto";
import {
  configJsonSchema,
  identityExchangeKey,
  identityPolicySchema,
  identityTenantExchangeKey,
  permissionKeys,
  platformOnly as platformOnlyRoot,
  secret,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import {
  executionDecision,
  IDENTITY_SHAPE_UNSUPPORTED_KEY,
  identitySourceShapeFits,
} from "../../src/extensions/execution-realm.js";
import {
  assertIsolatedSection,
  isolatedDeploymentSchema,
} from "../../src/extensions/isolated/admission.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  checkIdentityAuthorizeUrl,
  IdentityExchange,
  IdentityJwks,
  IsolatedIdentityRefused,
  identityConfig,
  identityExchange,
} from "../../src/extensions/isolated/codecs/identity-source.js";
import { identityCallbackReply } from "../../src/extensions/isolated/codecs/identity-wire.js";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import { permissionSetOfSection } from "../../src/extensions/package.js";
import { permissionKeys as kernelPermissionKeys } from "../../src/extensions/permission-set.js";

const issuer = "https://identity.example";
const endpoint = `${issuer}/token`;
const jwksUrl = `${issuer}/jwks`;
const platformOnly = { platformOnly: true, description: "Fixture" };
const schema = z.object({
  clientId: z.string().meta(platformOnly),
  credential: secret(z.string()).meta({ ...platformOnly, secret: true }),
  tenant: z.string().meta(platformOnly),
  ignored: z.string().meta(platformOnly),
});
const config = { clientId: "client", credential: "host-secret", tenant: "org-a", ignored: "omit" };
const policy = identityPolicySchema.parse({
  label: { en: "Example", zh: "示例" },
  authorizeUrl: `${issuer}/authorize`,
  tokenUrl: endpoint,
  body: "form",
  clientIdField: "clientId",
  clientSecretField: "credential",
  publicFields: [],
  pkce: true,
  purpose: { en: "Sign in with Example.", zh: "使用示例登录。" },
  verification: {
    kind: "oidc",
    issuers: [issuer],
    jwksUrl,
    algorithms: ["RS256"],
    requiredClaims: [],
  },
  mapping: {
    subject: "sub",
    tenant: { kind: "claim", field: "hd" },
    email: "email",
    emailVerified: "email_verified",
  },
});
const redirectUri = "https://capybara.example/api/v1/auth/sso/fixture/callback";
const verifier = "host-verifier";
const nonce = "host-nonce";
const oauth = { query: { code: "host-code" }, redirectUri, nonce, codeVerifier: verifier };
let signing: Awaited<ReturnType<typeof generateKeyPair>>;

beforeAll(async () => {
  signing = await generateKeyPair("RS256", { extractable: true });
});

const projection = () => identityConfig(schema, config, policy);

async function sign(override: Record<string, unknown> = {}, kid = "key") {
  return new SignJWT({
    iss: issuer,
    aud: config.clientId,
    sub: "person",
    nonce,
    hd: "org-a",
    email: "person@example.com",
    email_verified: true,
    ...override,
  })
    .setProtectedHeader({ alg: "RS256", kid })
    .setIssuedAt()
    .setExpirationTime("2m")
    .sign(signing.privateKey);
}

it("reads a platformOnly root as marking every field, and refuses unmarked fields", () => {
  // the SDK's documented form for a deployment config: one mark on the root object
  const rooted = platformOnlyRoot(
    z.object({
      clientId: z.string(),
      credential: secret(z.string()),
      tenant: z.string(),
      ignored: z.string(),
    }),
  );
  expect(identityConfig(rooted, config, policy).projection).toEqual({ clientId: "client" });
  const unmarked = z.object({
    clientId: z.string(),
    credential: secret(z.string()),
    tenant: z.string(),
    ignored: z.string(),
  });
  expect(() => identityConfig(unmarked, config, policy)).toThrow();
});

it("reads the root mark of a packaged schema the kernel compiles from JSON (the isolated path)", () => {
  // as an isolated revision's deployment schema: the package's JSON schema, compiled by the kernel
  const packaged = (root: boolean) =>
    isolatedDeploymentSchema(
      configJsonSchema(
        (root ? platformOnlyRoot : <T>(x: T) => x)(
          z.object({
            clientId: z.string(),
            credential: root ? secret(z.string()) : platformOnlyRoot(secret(z.string())),
            tenant: z.string(),
            ignored: z.string(),
          }),
        ),
      ),
    );
  expect(identityConfig(packaged(true), config, policy).projection).toEqual({ clientId: "client" });
  // no root mark: the secret is marked, but the client ID is an unmarked top-level key
  expect(() => identityConfig(packaged(false), config, policy)).toThrow();
});

it("binds the exact reviewed policy to a sensitive exchange key", () => {
  const key = identityExchangeKey(policy);
  expect(permissionKeys({ permissions: { identityPolicy: policy } })).toContain(key);
  expect(identityExchangeKey({ ...policy, body: "json" })).not.toBe(key);
  expect(
    identityExchangeKey({ ...policy, mapping: { ...policy.mapping, emailVerified: "other" } }),
  ).not.toBe(key);
  expect(projection().projection).toEqual({ clientId: "client" });
  expect(() =>
    identityConfig(schema, config, { ...policy, publicFields: ["credential"] }),
  ).toThrow();
  expect(
    identityPolicySchema.safeParse({ ...policy, tokenUrl: "https://user@identity.example/token" })
      .success,
  ).toBe(false);
});

it("checks the browser redirect and all kernel transaction bindings", () => {
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const args = { state: "state", nonce, redirectUri, codeChallenge: challenge };
  const authorize = new URL(policy.authorizeUrl);
  authorize.search = new URLSearchParams({
    client_id: config.clientId,
    response_type: "code",
    state: args.state,
    nonce,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  expect(checkIdentityAuthorizeUrl(authorize.href, policy, config.clientId, args)).toBe(
    authorize.href,
  );
  authorize.searchParams.append("redirect_uri", redirectUri);
  expect(() => checkIdentityAuthorizeUrl(authorize.href, policy, config.clientId, args)).toThrow();
});

async function source(token: string, reviewed = policy) {
  const fetch = vi.fn<KernelExtensionContext["net"]["fetch"]>(async (url) => {
    if (url === endpoint) return Response.json({ id_token: token, access_token: "never-return" });
    if (url === jwksUrl) {
      return Response.json({ keys: [{ ...(await exportJWK(signing.publicKey)), kid: "key" }] });
    }
    throw new Error("Unexpected endpoint");
  });
  const identityExchangeGrant = vi.fn(async () => new AbortController().signal);
  const net = { fetch };
  const warn = vi.fn();
  const ctx = {
    net,
    identityExchangeGrant,
    log: { warn } as unknown as KernelExtensionContext["log"],
  };
  return {
    exchange: identityExchange(ctx, "fixture", reviewed, projection(), oauth, {
      network: async () => true,
      jwks: new IdentityJwks(),
    }),
    fetch,
    identityExchangeGrant,
  };
}

it("consumes an exchange before awaiting and returns only host-verified evidence", async () => {
  const { exchange, fetch, identityExchangeGrant } = await source(await sign());
  const lifetime = new AbortController();
  const bound = {
    mode: "deployment",
    orgId: undefined,
    invocation: "call",
    lane: "lane",
    role: "api",
    revision: "sha",
  } as const;
  const codec = new CodecInvocation(bound, {
    parentDeadline: performance.now() + 15_000,
    maxTimeoutMs: 15_000,
    maxReferences: 1,
    signal: lifetime.signal,
  });
  const handle = codec.issueHandle(exchange);
  const broker = createIsolatedBroker({
    plugin: "fixture",
    revision: "sha",
    ctx: {} as KernelExtensionContext,
    current: () => true,
    network: async () => false,
    effects() {
      throw Error("Unexpected effect");
    },
    keys() {
      throw Error("Unexpected keyring");
    },
  });
  try {
    const scope = { mode: "deployment", codec, signal: lifetime.signal } as const;
    const redeem = () => broker("broker.net.exchangeIdentity", [handle], scope, lifetime.signal);
    const first = redeem();
    await expect(redeem()).rejects.toMatchObject({ code: "refused" });
    const result = await first;
    expect(result).toMatchObject({
      evidence: expect.stringMatching(/^[a-f0-9]{32}$/),
      identity: { externalId: "person" },
    });
    expect(JSON.stringify(result)).not.toMatch(/host-secret|host-code|host-verifier|never-return/);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([endpoint, jwksUrl]);
    expect(Object.fromEntries(fetch.mock.calls[0]?.[1]?.body as URLSearchParams)).toEqual({
      grant_type: "authorization_code",
      code: "host-code",
      client_id: "client",
      redirect_uri: redirectUri,
      client_secret: "host-secret",
      code_verifier: verifier,
    });
    expect(identityExchangeGrant).toHaveBeenCalledWith(identityExchangeKey(policy));
    const evidence = (result as { evidence: string }).evidence;
    expect(exchange.redeem({ evidence })).toMatchObject({
      source: "fixture:org-a",
      emailVerified: true,
    });
    expect(() => exchange.redeem({ evidence })).toThrow();
  } finally {
    codec.close();
  }
});

it.each([
  { nonce: "wrong" },
  { iss: "https://other.example" },
  { aud: ["client", "other"] },
  { sub: 1 },
])("refuses evidence whose verified claims do not match the transaction: %j", async (overrides) => {
  const { exchange } = await source(await sign(overrides));
  await expect(exchange.run(new AbortController().signal)).rejects.toMatchObject({
    code: "refused",
  });
  expect(() => exchange.redeem({ evidence: "a".repeat(32) })).toThrow();
});

it("accepts only the evidence or the one closed refusal as a callback reply", () => {
  const evidence = "0".repeat(32);
  expect(identityCallbackReply({ evidence })).toEqual({ evidence });
  expect(identityCallbackReply({ refused: "account_not_allowed" })).toEqual({
    refused: "account_not_allowed",
  });
  for (const forged of [
    { refused: "custom text" },
    { refused: "account_not_allowed", message: "custom text" },
    { evidence, refused: "account_not_allowed" },
    { refused: true },
  ]) {
    expect(() => identityCallbackReply(forged)).toThrow();
  }
});

it("refuses the account on a closed refusal reply even after a successful exchange", async () => {
  const exchange = new IdentityExchange(async () => ({
    source: "isolated:team",
    externalId: "verified",
    tenantId: "team",
    emailVerified: false,
    displayName: "verified",
  }));
  const { evidence } = await exchange.run(new AbortController().signal);
  expect(evidence).toMatch(/^[0-9a-f]{32}$/);
  // the plugin may refuse an identity the kernel verified, never turn a refusal into a sign-in
  expect(() => exchange.redeem({ refused: "account_not_allowed" })).toThrow(
    IsolatedIdentityRefused,
  );
  expect(() => exchange.redeem({ evidence })).toThrow(); // consumed: no identity afterwards
});

it("marks an account the kernel's allowed tenants refuse", async () => {
  const exchange = new IdentityExchange(async () => {
    throw new IsolatedIdentityRefused("allowed_tenants");
  });
  await expect(exchange.run(new AbortController().signal)).rejects.toMatchObject({
    code: "refused",
  });
  expect(exchange.accountRefused).toBe(true);
  const other = new IdentityExchange(async () => {
    throw new Error("exchange failed");
  });
  await expect(other.run(new AbortController().signal)).rejects.toMatchObject({ code: "refused" });
  expect(other.accountRefused).toBe(false);
});

it("refuses a fabricated identity reply even after a successful exchange", async () => {
  const { exchange } = await source(await sign());
  const { evidence } = await exchange.run(new AbortController().signal);
  expect(() =>
    exchange.redeem({ evidence, source: "fixture:org-b", externalId: "target" }),
  ).toThrow();
});

it("keeps the exchange grant when authorization parameters are reordered", () => {
  const first = { ...policy, authorizeParams: { scope: "openid email", prompt: "consent" } };
  const reordered = { ...policy, authorizeParams: { prompt: "consent", scope: "openid email" } };
  expect(identityExchangeKey(first)).toBe(identityExchangeKey(reordered));
  expect(identityExchangeKey({ ...first, authorizeParams: { scope: "openid" } })).not.toBe(
    identityExchangeKey(first),
  );
});

it("requires HTTPS issuers and omits an unsafe avatar from verified claims", async () => {
  expect(
    identityPolicySchema.safeParse({
      ...policy,
      verification: { ...policy.verification, issuers: ["http://identity.example"] },
    }).success,
  ).toBe(false);
  const withAvatar = { ...policy, mapping: { ...policy.mapping, avatarUrl: "picture" } };
  const { exchange } = await source(await sign({ picture: "javascript:ignored" }), withAvatar);
  const { identity } = await exchange.run(new AbortController().signal);
  expect(identity).not.toHaveProperty("avatarUrl");
});

it("maps collision-resistant URI claim names from verified claims", async () => {
  const slack = identityPolicySchema.parse({
    ...policy,
    verification: { ...policy.verification, requiredClaims: ["https://slack.com/team_id"] },
    mapping: {
      ...policy.mapping,
      subject: "https://slack.com/user_id",
      tenant: { kind: "claim" as const, field: "https://slack.com/team_id" },
    },
  });
  const { exchange } = await source(
    await sign({ "https://slack.com/team_id": "T123", "https://slack.com/user_id": "U1" }),
    slack,
  );
  const { identity } = await exchange.run(new AbortController().signal);
  expect(identity).toMatchObject({ source: "fixture:T123", tenantId: "T123", externalId: "U1" });
  const missing = await source(await sign({ "https://slack.com/user_id": "U1" }), slack);
  await expect(missing.exchange.run(new AbortController().signal)).rejects.toMatchObject({
    code: "refused",
  });
});

it("narrows email_verified by the reviewed Google-style rule and keeps it without one", async () => {
  const google = identityPolicySchema.parse({
    ...policy,
    mapping: {
      ...policy.mapping,
      tenant: { kind: "claim", field: "hd", fallback: "consumer" },
      emailVerifiedRequireAny: [{ claimPresent: "hd" }, { emailDomain: ["gmail.com"] }],
    },
  });
  const verified = async (claims: Record<string, unknown>, reviewed = google) => {
    const { exchange } = await source(await sign(claims), reviewed);
    const { identity } = await exchange.run(new AbortController().signal);
    return identity;
  };
  // A hosted domain makes the verified email authoritative.
  expect(await verified({})).toMatchObject({
    email: "person@example.com",
    emailVerified: true,
    tenantId: "org-a",
  });
  // A consumer Gmail address is authoritative without a hosted domain, in any case.
  expect(await verified({ hd: undefined, email: "Person@GMail.com" })).toMatchObject({
    email: "Person@GMail.com",
    emailVerified: true,
    tenantId: "consumer",
  });
  // An external address on a consumer account signs in, but its email is not verified.
  expect(await verified({ hd: undefined, email: "person@example.com" })).toMatchObject({
    email: "person@example.com",
    emailVerified: false,
    tenantId: "consumer",
  });
  expect(await verified({ hd: undefined, email: "person@mail.gmail.com" })).toMatchObject({
    emailVerified: false,
  });
  expect(await verified({ hd: undefined, email: "gmail.com@example.com" })).toMatchObject({
    emailVerified: false,
  });
  // The rule only narrows: an unverified email stays unverified even with a hosted domain.
  expect(await verified({ email_verified: false })).toMatchObject({ emailVerified: false });
  expect(await verified({ email_verified: "true" })).toMatchObject({ emailVerified: false });
  // Without a rule the provider's email_verified decides, as before.
  const plain = { ...google, mapping: { ...google.mapping, emailVerifiedRequireAny: undefined } };
  expect(await verified({ hd: undefined, email: "person@example.com" }, plain)).toMatchObject({
    emailVerified: true,
  });
});

it("holds claimPresent only for a non-empty string claim", async () => {
  const marked = identityPolicySchema.parse({
    ...policy,
    mapping: { ...policy.mapping, emailVerifiedRequireAny: [{ claimPresent: "org_marker" }] },
  });
  const verified = async (marker: unknown) => {
    const { exchange } = await source(await sign({ org_marker: marker }), marked);
    return (await exchange.run(new AbortController().signal)).identity.emailVerified;
  };
  expect(await verified("acme")).toBe(true);
  for (const marker of ["", [], ["example.com"], 1, null, undefined, { value: "acme" }]) {
    expect(await verified(marker)).toBe(false);
  }
});

it("admits up to 64 allowed tenants and refuses a longer list", async () => {
  const allowedSchema = schema.extend({
    allowed: z.array(z.string()).meta(platformOnly),
  });
  const reviewed = identityPolicySchema.parse({ ...policy, allowedTenantsField: "allowed" });
  const domains = (count: number, last = "org-a") => [
    ...Array.from({ length: count - 1 }, (_, i) => `d${i}.example`),
    last,
  ];
  const run = async (allowed: string[], tenant = "org-a") => {
    const projected = identityConfig(allowedSchema, { ...config, allowed }, reviewed);
    const exchange = identityExchange(
      {
        net: {
          fetch: vi.fn<KernelExtensionContext["net"]["fetch"]>(async (url) => {
            if (url === endpoint) {
              return Response.json({
                id_token: await sign({ hd: tenant }),
                access_token: "never-return",
              });
            }
            return Response.json({
              keys: [{ ...(await exportJWK(signing.publicKey)), kid: "key" }],
            });
          }),
        },
        identityExchangeGrant: vi.fn(async () => new AbortController().signal),
        log: { warn: vi.fn() } as unknown as KernelExtensionContext["log"],
      },
      "fixture",
      reviewed,
      projected,
      oauth,
      { network: async () => true, jwks: new IdentityJwks() },
    );
    return (await exchange.run(new AbortController().signal)).identity;
  };
  // Google allows up to 50 hosted domains.
  expect(await run(domains(50))).toMatchObject({ tenantId: "org-a" });
  expect(await run(domains(64))).toMatchObject({ tenantId: "org-a" });
  await expect(run(domains(50, "org-b"))).rejects.toMatchObject({ code: "refused" });
  expect(() =>
    identityConfig(allowedSchema, { ...config, allowed: domains(65) }, reviewed),
  ).toThrow();
});

it("caps the JWKS cache lifetime and respects origin cache directives and key rotation", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  const jwks = new IdentityJwks();
  const publicKey = await exportJWK(signing.publicKey);
  const read = vi.fn(async (control = "max-age=3600", age = "0") => ({
    value: { keys: [{ ...publicKey, kid: "key" }] },
    headers: new Headers({ "cache-control": control, age }),
  }));
  try {
    const first = await jwks.load(jwksUrl, read);
    expect(await jwks.load(jwksUrl, read)).toBe(first);
    expect(read).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(62_000);
    const aged = await jwks.load(jwksUrl, () => read("max-age=10", "9"));
    expect(aged).not.toBe(first);
    expect(await jwks.load(jwksUrl, read)).toBe(aged);

    clock.mockReturnValue(63_000);
    const refreshed = await jwks.load(jwksUrl, () => read("no-store"));
    expect(refreshed).not.toBe(aged);
    const cacheable = await jwks.load(jwksUrl, read);
    expect(cacheable).not.toBe(refreshed);

    const rotated = await jwks.load(jwksUrl, read, cacheable);
    expect(await jwks.load(jwksUrl, read)).toBe(rotated);
    expect(read).toHaveBeenCalledTimes(5);
  } finally {
    clock.mockRestore();
  }
});

it("only admits reviewed identity and network permissions for an isolated identity source", () => {
  const manifest = staticManifestOf({
    name: "identity-fixture",
    version: "1.0.0",
    sdk: "*",
    provides: ["identity-source@1"],
    permissions: { identityPolicy: policy },
    setup() {},
  });
  const section = { manifest, entry: "./dist/index.js" };
  const grant = { identitySourceFixture: true } as const;
  expect(() => assertIsolatedSection(section, grant)).not.toThrow();
  // catalog 11 marks identity-source@1 (2.5a): the fixture flag changes nothing any more
  expect(() => assertIsolatedSection(section)).not.toThrow();
  // The reviewed outbound hosts and read-only setup checks fit the slice: the hosts are each a
  // sensitive review key, and a setup check receives only the policy projection (revision.ts).
  const withChecks = {
    ...section,
    manifest: {
      ...manifest,
      permissions: {
        ...manifest.permissions,
        network: ["identity.example"],
        setupChecks: ["identity-discovery"],
      },
    },
  };
  expect(() => assertIsolatedSection(withChecks, grant)).not.toThrow();
  expect(() => assertIsolatedSection(withChecks)).not.toThrow();
  for (const extra of [{ storage: true }, { secrets: true }, { kv: true }, { queue: true }]) {
    const wider = {
      ...section,
      manifest: { ...manifest, permissions: { ...manifest.permissions, ...extra } },
    };
    expect(() => assertIsolatedSection(wider, grant)).toThrow(/only network permissions/);
    expect(() => assertIsolatedSection(wider)).toThrow(/only network permissions/);
  }
});

it("coalesces concurrent unknown-kid callbacks and rate limits further forced reads", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  const jwks = new IdentityJwks();
  const key = await exportJWK(signing.publicKey);
  const rotated = await sign({}, "rotated");
  const unknown = await sign({}, "unknown");
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = vi.fn(async () => {
    signalStarted();
    await released;
    return Response.json({ keys: [{ ...key, kid: "rotated" }] });
  });
  const network = async () => true;
  const warn = vi.fn();
  const callback = (idToken: string) =>
    identityExchange(
      {
        net: {
          fetch: async (url) => {
            if (url === endpoint) return Response.json({ id_token: idToken });
            expect(url).toBe(jwksUrl);
            return read();
          },
        },
        log: { warn } as unknown as KernelExtensionContext["log"],
        identityExchangeGrant: async () => new AbortController().signal,
      },
      "fixture",
      policy,
      projection(),
      oauth,
      { network, jwks },
    ).run(new AbortController().signal);
  try {
    await jwks.load(jwksUrl, async () => ({
      value: { keys: [{ ...key, kid: "key" }] },
      headers: new Headers(),
    }));
    const callbacks = Promise.all(Array.from({ length: 8 }, () => callback(rotated)));
    await started;
    expect(read).toHaveBeenCalledTimes(1);
    release();
    const identities = await callbacks;
    expect(identities).toHaveLength(8);
    expect(identities.every(({ identity }) => identity.externalId === "person")).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(10_999);
    await expect(callback(unknown)).rejects.toMatchObject({ code: "refused" });
    expect(warn).toHaveBeenLastCalledWith("Isolated identity exchange refused", { stage: "jwks" });
    expect(read).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(11_000);
    await expect(callback(unknown)).rejects.toMatchObject({ code: "refused" });
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    release();
    clock.mockRestore();
  }
});

it("keeps an identity source outside the sign-in slice in process: decision and admission agree", () => {
  type Shape = {
    provides?: `${string}@${number}`[];
    permissions?: Record<string, unknown>;
    ui?: { id: string; title: { zh: string; en: string }; slot: string; kind: "view" }[];
  };
  const shaped = (over: Shape) => {
    const manifest = staticManifestOf({
      name: "identity-shape",
      version: "1.0.0",
      sdk: "*",
      provides: over.provides ?? ["identity-source@1"],
      permissions: (over.permissions ?? { identityPolicy: policy }) as never,
      ...(over.ui && { ui: over.ui }),
      setup() {},
    });
    const section = { manifest, entry: "./dist/index.js" };
    const keys = kernelPermissionKeys(permissionSetOfSection(section, []));
    return { section, decision: executionDecision({ keys, server: true, host: "available" }) };
  };
  // the slice: placed isolated and admitted
  const fits = shaped({});
  expect(fits.decision.server).toEqual({ mode: "isolated" });
  expect(() => assertIsolatedSection(fits.section)).not.toThrow();
  const view = {
    id: "v",
    title: { zh: "视图", en: "View" },
    slot: "org.page",
    kind: "view" as const,
  };
  const cases: [string, Shape][] = [
    // identity and directory: both points isolatable, but not the sign-in slice
    ["identity + directory", { provides: ["identity-source@1", "directory@1"] }],
    ["identity + kv", { permissions: { identityPolicy: policy, kv: true } }],
    ["identity + storage", { permissions: { identityPolicy: policy, storage: true } }],
    [
      "identity + ui",
      { permissions: { identityPolicy: policy, ui: { views: ["v"] } }, ui: [view] },
    ],
    ["no identity policy", { permissions: {} }],
  ];
  for (const [label, over] of cases) {
    const { section, decision } = shaped(over);
    // server full access forced by the kernel's shape key, never isolated and then refused
    expect(decision.server, label).toEqual({
      mode: "full-access",
      forcingKeys: [IDENTITY_SHAPE_UNSUPPORTED_KEY],
    });
    expect(decision.fullAccess, label).toEqual({ server: [IDENTITY_SHAPE_UNSUPPORTED_KEY] });
    expect(() => assertIsolatedSection(section), label).toThrow(/only network permissions/);
  }
});

it.each(["larksuite.com", "feishu.cn"])(
  "pins both Lark sign-in grants and the tenant lookup to %s",
  async (domain) => {
    const other = domain === "feishu.cn" ? "larksuite.com" : "feishu.cn";
    const apiUrl = `https://open.${domain}`;
    const accountsUrl = `https://accounts.${domain}`;
    const lark = identityPolicySchema.parse({
      ...policy,
      authorizeUrl: `${accountsUrl}/open-apis/authen/v1/authorize`,
      tokenUrl: `${apiUrl}/open-apis/authen/v2/oauth/token`,
      body: "json",
      clientIdField: "appId",
      clientSecretField: "appSecret",
      verification: {
        kind: "lark-profile",
        profileUrl: `${apiUrl}/open-apis/authen/v1/user_info`,
        envelope: "data",
        requiredClaims: ["open_id", "tenant_key"],
        tenantTokenUrl: `${apiUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        tenantQueryUrl: `${apiUrl}/open-apis/tenant/v2/tenant/query`,
        purpose: policy.purpose,
      },
      mapping: { subject: "open_id", tenant: { kind: "claim", field: "tenant_key" } },
    });
    const tenantKey = identityTenantExchangeKey(lark);
    const deployment = z.object({
      appId: z.string().meta(platformOnly),
      appSecret: secret(z.string()).meta({ ...platformOnly, secret: true }),
    });
    const config = { appId: "cli_login", appSecret: "login-secret", apiUrl, accountsUrl };
    const login = identityConfig(deployment, config, lark);
    for (const field of ["apiUrl", "accountsUrl"] as const) {
      expect(() =>
        identityConfig(
          deployment,
          { ...config, [field]: config[field].replace(domain, other) },
          lark,
        ),
      ).toThrow();
    }
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const args = { state: "state", nonce, redirectUri, codeChallenge: challenge };
    const browser = new URL(lark.authorizeUrl);
    browser.search = new URLSearchParams({
      client_id: config.appId,
      response_type: "code",
      state: args.state,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    expect(checkIdentityAuthorizeUrl(browser.href, lark, config.appId, args)).toBe(browser.href);
    expect(() =>
      checkIdentityAuthorizeUrl(browser.href.replace(domain, other), lark, config.appId, args),
    ).toThrow();
    const check = async (tenant: string, abortAt: number) => {
      const aux = new AbortController();
      const grant = vi.fn(async (key: string) =>
        key === tenantKey ? aux.signal : new AbortController().signal,
      );
      const responses = [
        { code: 0, access_token: "user-access" },
        { code: 0, data: { tenant_key: "org-a", open_id: "ou_1" } },
        { code: 0, tenant_access_token: "login-tenant-token" },
        { code: 0, data: { tenant: { tenant_key: tenant } } },
      ];
      let index = 0;
      const fetch = vi.fn<KernelExtensionContext["net"]["fetch"]>(async () => {
        if (index + 1 === abortAt) aux.abort();
        return Response.json(responses[index++]);
      });
      if (abortAt === 0) aux.abort();
      const exchange = identityExchange(
        {
          net: { fetch },
          identityExchangeGrant: grant,
          log: { warn: vi.fn() } as unknown as KernelExtensionContext["log"],
        },
        "lark",
        lark,
        login,
        oauth,
        { network: async () => true, jwks: new IdentityJwks() },
      );
      const result = exchange.run(new AbortController().signal);
      if (abortAt >= 0 || tenant !== "org-a") {
        await expect(result).rejects.toMatchObject({ code: "refused" });
        expect(fetch.mock.calls.length).toBe(abortAt < 0 ? 4 : abortAt);
        return;
      }
      const proof = await result;
      expect(proof.identity).toMatchObject({
        source: "lark:org-a",
        externalId: "ou_1",
        emailVerified: false,
      });
      expect(grant).toHaveBeenCalledWith(tenantKey);
      expect(grant).toHaveBeenCalledWith(identityExchangeKey(lark));
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(
        [
          "authen/v2/oauth/token",
          "authen/v1/user_info",
          "auth/v3/tenant_access_token/internal",
          "tenant/v2/tenant/query",
        ].map((path) => `${apiUrl}/open-apis/${path}`),
      );
      expect(fetch.mock.calls[2]?.[1]?.body).toBe(
        JSON.stringify({ app_id: "cli_login", app_secret: "login-secret" }),
      );
      expect(fetch.mock.calls[3]?.[1]?.headers).toEqual({
        authorization: "Bearer login-tenant-token",
      });
      expect(JSON.stringify(proof)).not.toContain("login-secret");
    };
    await check("org-a", -1);
    await check("other", -1);
    for (let i = 0; i <= 4; i++) await check("org-a", i);
  },
);

it("permits KV and directory only beside a reviewed channel and keeps the production point closed", () => {
  const keys = permissionKeys({
    provides: ["identity-source@1", "channel@1", "directory@1"],
    permissions: {
      identityPolicy: { ...policy, tokenUrl: "https://slack.com/api/openid.connect.token" },
      kv: true,
      channelCredentials: [
        { scheme: "slack-bot", operation: "channel.verify", purpose: policy.purpose },
      ],
    },
  });
  expect(identitySourceShapeFits(keys)).toBe(true);
  expect(
    identitySourceShapeFits(
      keys.map((key) => key.replace("channel-v1:slack-bot", "channel-v1:lark-tenant")),
    ),
  ).toBe(false);
  expect(
    identitySourceShapeFits(
      keys.map((key) => key.replace("https://slack.com/", "https://slack.com.other/")),
    ),
  ).toBe(false);
  for (const key of ["permissions.bus", "permissions.queue", "permissions.tools:extra"])
    expect(identitySourceShapeFits([...keys, key])).toBe(false);
  expect(executionDecision({ keys, server: true, host: "available" }).server.mode).toBe(
    "full-access",
  );
  expect(
    executionDecision({ keys, server: true, host: "available", testIsolatedPoints: ["channel@1"] })
      .server.mode,
  ).toBe("isolated");
});
