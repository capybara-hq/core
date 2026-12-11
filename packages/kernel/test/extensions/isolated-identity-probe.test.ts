import {
  type IdentityPolicy,
  identityExchangeKey,
  identityPolicySchema,
  secret,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  IDENTITY_PROBE_CODE,
  IDENTITY_PROBE_REDIRECT_URI,
  IDENTITY_PROBES_PER_WINDOW,
  IdentityProbeLimiter,
  identityConfig,
  probeIdentityPolicy,
} from "../../src/extensions/isolated/codecs/identity-source.js";

const issuer = "https://identity.example";
const tokenUrl = `${issuer}/token`;
const jwksUrl = `${issuer}/keys`;
const discoveryUrl = `${issuer}/.well-known/openid-configuration`;
const policy = identityPolicySchema.parse({
  label: { en: "Identity", zh: "身份" },
  authorizeUrl: `${issuer}/authorize`,
  tokenUrl,
  body: "form",
  clientIdField: "clientId",
  clientSecretField: "secret",
  publicFields: [],
  pkce: true,
  purpose: { en: "Verify sign-in.", zh: "验证登录。" },
  verification: {
    kind: "oidc",
    issuers: [issuer],
    jwksUrl,
    algorithms: ["RS256"],
    requiredClaims: [],
  },
  mapping: { subject: "sub", tenant: { kind: "claim", field: "hd" } },
});
const platform = { platformOnly: true, description: "Fixture" };
const schema = z.object({
  clientId: z.string().meta(platform),
  secret: secret(z.string()).meta({ ...platform, secret: true }),
});
const held = identityConfig(schema, { clientId: "client", secret: "host-client-secret" }, policy);
const discovery = {
  issuer,
  authorization_endpoint: policy.authorizeUrl,
  token_endpoint: tokenUrl,
  jwks_uri: jwksUrl,
};

function harness(o: {
  token?: () => Response | Promise<Response>;
  discovery?: () => Response | Promise<Response>;
  revoked?: boolean;
  network?: (url: URL) => Promise<boolean>;
  policy?: IdentityPolicy;
  limiter?: IdentityProbeLimiter;
}) {
  const fetch = vi.fn<KernelExtensionContext["net"]["fetch"]>(async (url) => {
    if (url === tokenUrl)
      return (o.token ?? (() => Response.json({ error: "invalid_grant" }, { status: 400 })))();
    if (url === discoveryUrl) return (o.discovery ?? (() => Response.json(discovery)))();
    throw new Error(`unexpected destination ${url}`);
  });
  const identityExchangeGrant = vi.fn(async (_key: string): Promise<AbortSignal> => {
    if (o.revoked) throw new Error("permission revoked");
    return new AbortController().signal;
  });
  const run = () =>
    probeIdentityPolicy(
      { net: { fetch } as unknown as KernelExtensionContext["net"], identityExchangeGrant },
      o.policy ?? policy,
      held,
      {
        network: o.network ?? (async () => true),
        limiter: o.limiter ?? new IdentityProbeLimiter(),
        signal: new AbortController().signal,
      },
    );
  return { fetch, identityExchangeGrant, run };
}

describe("probeIdentityPolicy", () => {
  it("probes the reviewed token endpoint with a fixed invalid code under the exchange's review key", async () => {
    const h = harness({});
    await expect(h.run()).resolves.toEqual({
      client: { status: "ok", code: "invalid_grant" },
      discovery: { status: "ok", code: "match", mismatched: [] },
    });
    expect(h.identityExchangeGrant).toHaveBeenCalledWith(identityExchangeKey(policy));
    const [url, init] = h.fetch.mock.calls[0] ?? [];
    expect(url).toBe(tokenUrl);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({
      grant_type: "authorization_code",
      code: IDENTITY_PROBE_CODE,
      redirect_uri: IDENTITY_PROBE_REDIRECT_URI,
      client_id: "client",
      client_secret: "host-client-secret",
    });
    expect(new URL(IDENTITY_PROBE_REDIRECT_URI).hostname.endsWith(".invalid")).toBe(true);
    expect(h.fetch.mock.calls[1]?.[0]).toBe(discoveryUrl);
    expect(h.fetch.mock.calls[1]?.[1]).toMatchObject({ method: "GET", redirect: "error" });
  });

  it.each([
    [400, { error: "invalid_client" }, { status: "failing", code: "invalid_client" }],
    [400, { error: "unauthorized_client" }, { status: "failing", code: "unauthorized_client" }],
    [401, { error: "x" }, { status: "failing", code: "unauthorized" }],
    [401, undefined, { status: "failing", code: "unauthorized" }],
    [500, { error: "invalid_grant" }, { status: "unknown", code: "unexpected_response" }],
    [400, { error: "Invalid Grant <b>" }, { status: "unknown", code: "unexpected_response" }],
  ] as const)("classifies HTTP %i %j into closed codes", async (status, body, expected) => {
    const h = harness({
      token: () =>
        body === undefined ? new Response("nope", { status }) : Response.json(body, { status }),
    });
    expect((await h.run()).client).toEqual(expected);
  });

  it("never hands a token to the child, even if the endpoint issues one", async () => {
    const h = harness({
      token: () =>
        Response.json({
          access_token: "issued-token",
          id_token: "issued-id-token",
          refresh_token: "r",
        }),
    });
    const result = await h.run();
    expect(result.client).toEqual({ status: "unknown", code: "unexpected_response" });
    const text = JSON.stringify(result);
    for (const value of [
      "issued-token",
      "issued-id-token",
      "host-client-secret",
      IDENTITY_PROBE_CODE,
    ]) {
      expect(text).not.toContain(value);
    }
    expect(Object.keys(result).sort()).toEqual(["client", "discovery"]);
  });

  it("names the discovery fields that differ, without their values", async () => {
    const h = harness({
      discovery: () =>
        Response.json({
          ...discovery,
          issuer: "https://elsewhere.example",
          token_endpoint: "https://elsewhere.example/token",
        }),
    });
    const result = await h.run();
    expect(result.discovery).toEqual({
      status: "failing",
      code: "mismatch",
      mismatched: ["issuer", "token_endpoint"],
    });
    expect(JSON.stringify(result)).not.toContain("elsewhere.example");
  });

  it("reports an unreadable discovery document and a profile policy without detail", async () => {
    expect(
      (await harness({ discovery: () => new Response("<html>", { status: 200 }) }).run()).discovery,
    ).toEqual({
      status: "unknown",
      code: "unexpected_response",
      mismatched: [],
    });
    const profile = identityPolicySchema.parse({
      ...policy,
      verification: {
        kind: "profile",
        profileUrl: `${issuer}/me`,
        expectedTenantField: "clientId",
        requiredClaims: [],
      },
    });
    const h = harness({ policy: profile });
    expect((await h.run()).discovery).toEqual({
      status: "unknown",
      code: "not_applicable",
      mismatched: [],
    });
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a destination the revision's egress rule refuses, without a request", async () => {
    const h = harness({ network: async () => false });
    expect(await h.run()).toEqual({
      client: { status: "unknown", code: "network" },
      discovery: { status: "unknown", code: "network", mismatched: [] },
    });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("maps a refused or failed request to network, never its message", async () => {
    const h = harness({
      token: () => {
        throw new Error("connect ECONNREFUSED 10.0.0.1 secret-ish detail");
      },
    });
    const result = await h.run();
    expect(result.client).toEqual({ status: "unknown", code: "network" });
    expect(JSON.stringify(result)).not.toContain("ECONNREFUSED");
  });

  it("refuses without a live grant for the exchange's review key", async () => {
    const h = harness({ revoked: true });
    await expect(h.run()).rejects.toMatchObject({ code: "refused" });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("answers rate_limited past the per-revision window, without a request", async () => {
    let now = 0;
    const limiter = new IdentityProbeLimiter(() => now);
    const h = harness({ limiter });
    for (let i = 0; i < IDENTITY_PROBES_PER_WINDOW; i++) await h.run();
    const calls = h.fetch.mock.calls.length;
    expect(await h.run()).toEqual({
      client: { status: "unknown", code: "rate_limited" },
      discovery: { status: "unknown", code: "rate_limited", mismatched: [] },
    });
    expect(h.fetch.mock.calls.length).toBe(calls);
    now += 60_000;
    expect((await h.run()).client.code).toBe("invalid_grant");
  });
});

describe("broker.net.probeIdentityPolicy", () => {
  const probe = vi.fn(async () => ({
    client: { status: "ok" as const, code: "invalid_grant" as const },
    discovery: { status: "ok" as const, code: "match" as const, mismatched: [] },
  }));
  const broker = (identityProbe?: typeof probe) =>
    createIsolatedBroker({
      plugin: "fixture",
      revision: "sha",
      ctx: {} as KernelExtensionContext,
      current: () => true,
      network: async () => false,
      ...(identityProbe && { identityProbe }),
      effects() {
        throw Error("Unexpected effect");
      },
      keys() {
        throw Error("Unexpected keyring");
      },
    });
  const signal = new AbortController().signal;

  it("serves an identity revision's setup check with no argument", async () => {
    await expect(
      broker(probe)("broker.net.probeIdentityPolicy", [], { mode: "setupCheck" } as never, signal),
    ).resolves.toMatchObject({ client: { status: "ok" } });
  });

  it.each([
    ["an argument", probe, [tokenUrl], { mode: "setupCheck" }],
    ["another mode", probe, [], { mode: "deployment" }],
    ["an organization", probe, [], { mode: "setupCheck", orgId: "org-a" }],
    ["a revision without a policy", undefined, [], { mode: "setupCheck" }],
  ])("refuses %s", async (_case, identityProbe, args, scope) => {
    probe.mockClear();
    await expect(
      broker(identityProbe)("broker.net.probeIdentityPolicy", args, scope as never, signal),
    ).rejects.toMatchObject({ code: "refused" });
    expect(probe).not.toHaveBeenCalled();
  });
});
