import type { IdentityPolicy } from "@capybara-hq/plugin-sdk";
import { type createLocalJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { oauthId } from "./identity-wire.js";
import { codecValue } from "./index.js";

type ExchangeStage = "grant" | "exchange" | "jwks" | "verify" | "profile" | "identity";
type Jwks = ReturnType<typeof createLocalJWKSet>;

export interface IdentityVerifyDeps {
  ctx: Pick<KernelExtensionContext, "net" | "identityExchangeGrant">;
  policy: IdentityPolicy;
  config: { clientId: string; clientSecret: string };
  oauth: { nonce: string };
  live: AbortSignal;
  tenantKey: string | undefined;
  privateValues: (string | undefined)[];
  setStage: (stage: ExchangeStage) => void;
  readJson: (url: string, init: RequestInit) => Promise<{ value: unknown }>;
  loadJwks: (jwksUrl: string, missed?: Jwks) => Promise<Jwks>;
  refuse: () => never;
}

const token = z.string().min(1).max(8192);
const claims = z.record(z.string(), z.unknown());
const idTokenResponse = z.object({ id_token: token });
const accessTokenResponse = z.object({ access_token: token, token_type: z.string().optional() });

export async function verifyOidcExchange(
  exchange: unknown,
  verification: Extract<IdentityPolicy["verification"], { kind: "oidc" }>,
  deps: IdentityVerifyDeps,
): Promise<Record<string, unknown>> {
  const { id_token } = codecValue(idTokenResponse, exchange);
  const readKeys = (missed?: Jwks) => {
    deps.setStage("jwks");
    return deps.loadJwks(verification.jwksUrl, missed);
  };
  const verify = (keySet: Jwks) => {
    // A shared lookup never extends this callback's deadline or grant.
    deps.live.throwIfAborted();
    deps.setStage("verify");
    return jwtVerify(id_token, keySet, {
      issuer: verification.issuers,
      audience: deps.config.clientId,
      algorithms: verification.algorithms,
      requiredClaims: ["sub", "nonce", "iat", "exp", ...verification.requiredClaims],
    });
  };
  const keys = await readKeys();
  const { payload } = await verify(keys).catch(async (error: unknown) => {
    if (!(error instanceof errors.JWKSNoMatchingKey) || deps.live.aborted) throw error;
    return verify(await readKeys(keys));
  });
  if (
    typeof payload.sub !== "string" ||
    !payload.sub ||
    payload.nonce !== deps.oauth.nonce ||
    ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) &&
      payload.azp !== deps.config.clientId)
  )
    return deps.refuse();
  return payload;
}

export async function verifyProfileExchange(
  exchange: unknown,
  verification: Exclude<IdentityPolicy["verification"], { kind: "oidc" }>,
  deps: IdentityVerifyDeps,
): Promise<Record<string, unknown>> {
  if (verification.kind === "lark-profile" && codecValue(claims, exchange).code !== 0)
    return deps.refuse();
  const { access_token, token_type } = codecValue(accessTokenResponse, exchange);
  if (
    (token_type !== undefined && token_type.toLowerCase() !== "bearer") ||
    !/^[A-Za-z0-9._~+/-]+=*$/.test(access_token)
  )
    return deps.refuse();
  deps.setStage("profile");
  const profile = codecValue(
    claims,
    (
      await deps.readJson(verification.profileUrl, {
        signal: deps.live,
        headers: { authorization: `Bearer ${access_token}` },
      })
    ).value,
  );
  const result =
    verification.envelope === undefined
      ? profile
      : codecValue(claims, profile[verification.envelope]);
  if (verification.kind === "lark-profile") {
    await verifyLarkTenant(profile, result, verification, deps);
  }
  return result;
}

async function verifyLarkTenant(
  profile: Record<string, unknown>,
  result: Record<string, unknown>,
  verification: Extract<IdentityPolicy["verification"], { kind: "lark-profile" }>,
  deps: IdentityVerifyDeps,
): Promise<void> {
  if (profile.code !== 0 || !deps.tenantKey) return deps.refuse();
  const expected = codecValue(oauthId, result.tenant_key);
  codecValue(oauthId, result.open_id);
  const confirm = await deps.ctx.identityExchangeGrant?.(deps.tenantKey);
  if (!confirm || confirm.aborted) return deps.refuse();
  const tenantToken = codecValue(
    z.object({
      code: z.literal(0),
      tenant_access_token: token.regex(/^[A-Za-z0-9._~+/-]+=*$/),
    }),
    (
      await deps.readJson(verification.tenantTokenUrl, {
        method: "POST",
        signal: deps.live,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          app_id: deps.config.clientId,
          app_secret: deps.config.clientSecret,
        }),
      })
    ).value,
  ).tenant_access_token;
  deps.privateValues.push(tenantToken);
  const tenant = codecValue(
    z.object({
      code: z.literal(0),
      data: z.object({ tenant: z.object({ tenant_key: oauthId }) }),
    }),
    (
      await deps.readJson(verification.tenantQueryUrl, {
        method: "GET",
        signal: deps.live,
        headers: { authorization: `Bearer ${tenantToken}` },
      })
    ).value,
  );
  if (tenant.data.tenant.tenant_key !== expected) return deps.refuse();
}
