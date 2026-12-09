import { randomBytes } from "node:crypto";
import {
  type ExternalIdentity,
  type IdentityEvidence,
  type IdentityExchangeResult,
  type IdentityPolicy,
  type IdentitySource,
  identityExchangeKey,
} from "@capybara-hq/plugin-sdk";
import { createLocalJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";
import { configFields, getPath } from "../../../config/fields.js";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { type CodecInvocation, codecValue, type ExtensionCodec } from "./index.js";

export const identitySourceCodec = {
  point: "identity-source@1",
  methods: { authorizeUrl: { maxTimeoutMs: 2_000 }, callback: { maxTimeoutMs: 15_000 } },
} as const satisfies ExtensionCodec;

/** Only the host adapter sets this marker. The child never sees it or supplies a revision. */
export const isolatedIdentityRevision = Symbol("isolatedIdentityRevision");
const IDENTITY_LIMIT = 64 * 1024;
const url = z.string().max(8192);
const token = z.string().min(1).max(8192);
const oauthId = z.string().min(1).max(512);
const publicConfig = z.record(z.string(), z.unknown());
const reference = z.string().regex(/^[0-9a-f]{32}$/);
const authorize = z.strictObject({
  config: publicConfig,
  redirectUri: url,
  state: oauthId,
  nonce: oauthId,
  codeChallenge: oauthId.optional(),
  codeChallengeMethod: z.literal("S256").optional(),
});
const callback = z.strictObject({
  config: publicConfig,
  exchange: reference,
  redirectUri: url,
  nonce: oauthId,
});
const proof = z.strictObject({ evidence: reference });
const claims = z.record(z.string(), z.unknown());
const idTokenResponse = z.object({ id_token: token });
const accessTokenResponse = z.object({ access_token: token, token_type: z.string().optional() });

const refuse = (): never => {
  throw new IsolatedRpcError("refused");
};

export const identityAuthorizeRequest = (value: unknown) => codecValue(authorize, value);
export const identityCallbackRequest = (value: unknown) => codecValue(callback, value);
export const identityCallbackReply = (value: unknown) => codecValue(proof, value);

/** Longest public list field, and so allowed-tenant list, the broker reads (Google allows 50). */
const MAX_PUBLIC_LIST = 64;

/** The broker may read only explicit public scalar fields and the reviewed platform credential. */
export function identityConfig(
  schema: z.core.$ZodType | undefined,
  config: unknown,
  policy: IdentityPolicy,
) {
  const fields = schema === undefined ? [] : configFields(schema);
  const local = new Map(fields.map((field) => [field.path, field]));
  const secret = local.get(policy.clientSecretField);
  if (!secret?.meta?.secret || !secret.meta.platformOnly) return refuse();
  const projection: Record<string, unknown> = Object.create(null);
  const scalar = z.union([z.string().max(2048), z.number(), z.boolean(), z.null()]);
  const publicValue = z.union([scalar, z.array(scalar).max(MAX_PUBLIC_LIST)]);
  const requiredFields = new Set([
    policy.clientIdField,
    ...(policy.verification.kind === "profile" ? [policy.verification.expectedTenantField] : []),
    ...(policy.allowedTenantsField ? [policy.allowedTenantsField] : []),
  ]);
  for (const path of new Set([...requiredFields, ...policy.publicFields])) {
    const field = local.get(path);
    if (!field || field.meta?.secret || !field.meta?.platformOnly) return refuse();
    const value = getPath(config, path);
    if (value === undefined && !requiredFields.has(path)) continue;
    projection[path] = codecValue(publicValue, value);
  }
  return {
    projection,
    clientId: codecValue(oauthId, projection[policy.clientIdField]),
    clientSecret: codecValue(token, getPath(config, policy.clientSecretField)),
  };
}

export function checkIdentityAuthorizeUrl(
  value: unknown,
  policy: IdentityPolicy,
  clientId: string,
  args: Pick<
    Parameters<IdentitySource["authorizeUrl"]>[0],
    "state" | "nonce" | "redirectUri" | "codeChallenge"
  >,
): string {
  const result = new URL(codecValue(url, value));
  const original = new URL(policy.authorizeUrl);
  if (
    result.origin !== original.origin ||
    result.pathname !== original.pathname ||
    result.hash ||
    result.username ||
    result.password
  )
    return refuse();
  const exact = (key: string, expected?: string) => {
    const values = result.searchParams.getAll(key);
    return expected === undefined
      ? values.length === 0
      : values.length === 1 && values[0] === expected;
  };
  const requiredParams = new Set([
    "response_type",
    "client_id",
    "redirect_uri",
    "state",
    "nonce",
    "code_challenge",
    "code_challenge_method",
  ]);
  const reviewedParams = policy.authorizeParams ?? {};
  for (const key of result.searchParams.keys()) {
    if (!requiredParams.has(key) && !Object.hasOwn(reviewedParams, key)) return refuse();
  }
  for (const [key, value] of Object.entries(reviewedParams)) {
    if (requiredParams.has(key) || !exact(key, value)) return refuse();
  }
  if (
    !exact("response_type", "code") ||
    !exact("client_id", clientId) ||
    !exact("redirect_uri", args.redirectUri) ||
    !exact("state", args.state) ||
    !exact("nonce", policy.verification.kind === "oidc" ? args.nonce : undefined) ||
    !exact("code_challenge", policy.pkce ? args.codeChallenge : undefined) ||
    !exact("code_challenge_method", policy.pkce ? "S256" : undefined)
  )
    return refuse();
  return result.href;
}

async function readJson(
  net: KernelExtensionContext["net"],
  endpoint: string,
  init: RequestInit,
  network: IdentityEgress,
): Promise<{ value: unknown; headers: Headers }> {
  const target = new URL(endpoint);
  if (!(await network(target))) return refuse();
  init.signal?.throwIfAborted();
  const response = await net.fetch(endpoint, { ...init, redirect: "error" });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    return refuse();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      init.signal?.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > IDENTITY_LIMIT) return refuse();
      chunks.push(next.value);
    }
    init.signal?.throwIfAborted();
    return {
      value: JSON.parse(Buffer.concat(chunks, size).toString("utf8")) as unknown,
      headers: response.headers,
    };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

type IdentityEgress = (url: URL) => Promise<boolean>;

type Jwks = ReturnType<typeof createLocalJWKSet>;
const keySetSchema = z.object({ keys: z.array(z.record(z.string(), z.unknown())).max(32) });
const JWKS_MAX_AGE_SECONDS = 60;
const JWKS_DEFAULT_AGE_SECONDS = 30;
const JWKS_REFRESH_INTERVAL_MS = 10_000;

interface JwksEntry {
  cached?: { keys: Jwks; until: number };
  pending?: Promise<Jwks>;
  refreshAfter: number;
}

/** Each serving identity revision keeps a replica-local cache keyed by its reviewed JWKS URL. */
export class IdentityJwks {
  private readonly entries = new Map<string, JwksEntry>();

  async load(uri: string, read: () => ReturnType<typeof readJson>, missed?: Jwks): Promise<Jwks> {
    let entry = this.entries.get(uri);
    if (!entry) {
      entry = { refreshAfter: 0 };
      this.entries.set(uri, entry);
    }
    const now = performance.now();
    const cached = entry.cached;
    if (cached && cached.until > now && cached.keys !== missed) return cached.keys;
    if (entry.pending) return entry.pending;
    if (missed !== undefined) {
      if (now < entry.refreshAfter) return refuse();
      entry.refreshAfter = now + JWKS_REFRESH_INTERVAL_MS;
    }
    const pending = this.read(entry, read);
    entry.pending = pending;
    try {
      return await pending;
    } finally {
      delete entry.pending;
    }
  }

  private async read(entry: JwksEntry, read: () => ReturnType<typeof readJson>): Promise<Jwks> {
    const { value, headers } = await read();
    const keys = createLocalJWKSet(codecValue(keySetSchema, value));
    const directives = headers.get("cache-control") ?? "";
    const maxAge = directives.match(/(?:^|,)\s*max-age\s*=\s*"?(\d+)"?\s*(?:,|$)/i);
    const noCache = /(?:^|,)\s*(?:no-cache|no-store|private)\s*(?:=|,|$)/i.test(directives);
    const age = Math.max(0, Number(headers.get("age") ?? 0) || 0);
    const ttl = noCache
      ? 0
      : Math.min(JWKS_MAX_AGE_SECONDS, Number(maxAge?.[1] ?? JWKS_DEFAULT_AGE_SECONDS) - age);
    entry.cached = { keys, until: performance.now() + Math.max(0, ttl) * 1_000 };
    return keys;
  }
}

function httpsAvatar(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function deriveIdentity(
  plugin: string,
  policy: IdentityPolicy,
  value: Record<string, unknown>,
  projection: Record<string, unknown>,
): ExternalIdentity {
  for (const field of policy.verification.requiredClaims) {
    if (!Object.hasOwn(value, field) || value[field] === null) return refuse();
  }
  const read = (key: string | undefined) =>
    key !== undefined && Object.hasOwn(value, key) ? value[key] : undefined;
  const { mapping } = policy;
  const externalId = codecValue(oauthId, read(mapping.subject));
  const tenant = mapping.tenant;
  const tenantId = codecValue(
    oauthId,
    tenant.kind === "fixed" ? tenant.value : (read(tenant.field) ?? tenant.fallback),
  );
  if (policy.verification.kind === "profile") {
    if (
      tenant.kind !== "claim" ||
      read(tenant.field) !== projection[policy.verification.expectedTenantField]
    )
      return refuse();
  }
  if (policy.allowedTenantsField) {
    const allowed = codecValue(
      z.array(oauthId).max(MAX_PUBLIC_LIST),
      projection[policy.allowedTenantsField],
    );
    if (allowed.length > 0 && !allowed.includes(tenantId)) return refuse();
  }
  // The reviewed tenant pattern labels tenant settings. Runtime identities use a bounded ID shape.
  if (!/^[a-zA-Z0-9._-]{1,160}$/.test(tenantId)) return refuse();
  const email = read(mapping.email);
  const displayName = read(mapping.displayName);
  const avatarUrl = read(mapping.avatarUrl);
  const hasEmail = typeof email === "string" && email.length <= 320;
  // The reviewed rule only narrows the provider's verdict: every condition is checked on top of it.
  const authoritative = (rule: NonNullable<typeof mapping.emailVerifiedRequireAny>) =>
    rule.some((condition) => {
      if ("claimPresent" in condition) {
        const value = read(condition.claimPresent);
        return typeof value === "string" && value.length > 0;
      }
      const at = typeof email === "string" ? email.lastIndexOf("@") : -1;
      const domain = at > 0 ? (email as string).slice(at + 1).toLowerCase() : "";
      return condition.emailDomain.includes(domain);
    });
  return {
    source: `${plugin}:${tenantId}`,
    externalId,
    tenantId,
    ...(hasEmail && { email }),
    emailVerified:
      hasEmail &&
      read(mapping.emailVerified) === true &&
      (mapping.emailVerifiedRequireAny === undefined ||
        authoritative(mapping.emailVerifiedRequireAny)),
    displayName: typeof displayName === "string" ? displayName.slice(0, 512) : externalId,
    ...(httpsAvatar(avatarUrl) && { avatarUrl }),
  };
}

type ExchangeArgs = Pick<
  Parameters<IdentitySource["callback"]>[0],
  "query" | "redirectUri" | "nonce" | "codeVerifier"
>;

type ExchangeStage = "grant" | "exchange" | "jwks" | "verify" | "profile" | "identity";
type IdentityFailureStage = ExchangeStage | "callback" | "evidence";

/** The only callable object accepted by the deployment broker, issued after lane binding. */
export class IdentityExchange {
  private claimed = false;
  private reported = false;
  private result: IdentityExchangeResult | undefined;

  constructor(
    private readonly perform: (signal: AbortSignal) => Promise<ExternalIdentity>,
    private readonly warn?: (stage?: IdentityFailureStage) => void,
  ) {}

  async run(signal: AbortSignal): Promise<IdentityExchangeResult> {
    if (this.claimed) return refuse();
    this.claimed = true;
    try {
      const identity = await this.perform(signal);
      signal.throwIfAborted();
      const evidence = randomBytes(16).toString("hex") as IdentityEvidence;
      this.result = { evidence, identity };
      return this.result;
    } catch {
      this.reportRefusal();
      return refuse();
    }
  }

  reportRefusal(stage?: IdentityFailureStage): void {
    if (this.reported) return;
    this.reported = true;
    this.warn?.(stage);
  }

  redeem(value: unknown): ExternalIdentity {
    const result = this.result;
    this.result = undefined;
    const received = identityCallbackReply(value);
    if (result === undefined || received.evidence !== result.evidence) return refuse();
    return result.identity;
  }
}

export function identityExchange(
  ctx: Pick<KernelExtensionContext, "net" | "identityExchangeGrant" | "log">,
  plugin: string,
  policy: IdentityPolicy,
  config: ReturnType<typeof identityConfig>,
  oauth: ExchangeArgs,
  { network, jwks }: { network: IdentityEgress; jwks: IdentityJwks },
): IdentityExchange {
  let stage: ExchangeStage = "grant";
  return new IdentityExchange(
    async (signal) => {
      const key = identityExchangeKey(policy);
      const grant = await ctx.identityExchangeGrant?.(key);
      if (!grant) return refuse();
      // abort-any(rare): once per SSO token exchange
      const live = AbortSignal.any([signal, grant]);
      live.throwIfAborted();
      const fields = {
        grant_type: "authorization_code",
        code: codecValue(token, oauth.query.code),
        redirect_uri: codecValue(url, oauth.redirectUri),
        client_id: config.clientId,
        client_secret: config.clientSecret,
        ...(policy.pkce && { code_verifier: codecValue(oauthId, oauth.codeVerifier) }),
      };
      stage = "exchange";
      const { value: exchange } = await readJson(
        ctx.net,
        policy.tokenUrl,
        {
          method: "POST",
          signal: live,
          headers: {
            "content-type":
              policy.body === "form" ? "application/x-www-form-urlencoded" : "application/json",
          },
          body: policy.body === "form" ? new URLSearchParams(fields) : JSON.stringify(fields),
        },
        network,
      );
      const privateValues = [fields.code, config.clientSecret, fields.code_verifier];
      if (exchange !== null && typeof exchange === "object") {
        for (const key of ["id_token", "access_token", "refresh_token"] as const) {
          const value = (exchange as Record<string, unknown>)[key];
          if (typeof value === "string" && value !== "") privateValues.push(value);
        }
      }
      let result: Record<string, unknown>;
      const verification = policy.verification;
      if (verification.kind === "oidc") {
        const { id_token } = codecValue(idTokenResponse, exchange);
        const readKeys = (missed?: Jwks) => {
          stage = "jwks";
          return jwks.load(
            verification.jwksUrl,
            () => readJson(ctx.net, verification.jwksUrl, { signal: live }, network),
            missed,
          );
        };
        const verify = (keySet: Jwks) => {
          // A shared lookup never extends this callback's deadline or grant.
          live.throwIfAborted();
          stage = "verify";
          return jwtVerify(id_token, keySet, {
            issuer: verification.issuers,
            audience: config.clientId,
            algorithms: verification.algorithms,
            requiredClaims: ["sub", "nonce", "iat", "exp", ...verification.requiredClaims],
          });
        };
        const keys = await readKeys();
        const { payload } = await verify(keys).catch(async (error: unknown) => {
          if (!(error instanceof errors.JWKSNoMatchingKey) || live.aborted) throw error;
          return verify(await readKeys(keys));
        });
        if (
          typeof payload.sub !== "string" ||
          !payload.sub ||
          payload.nonce !== oauth.nonce ||
          ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) &&
            payload.azp !== config.clientId)
        )
          return refuse();
        result = payload;
      } else {
        const { access_token, token_type } = codecValue(accessTokenResponse, exchange);
        if (
          (token_type !== undefined && token_type.toLowerCase() !== "bearer") ||
          !/^[A-Za-z0-9._~+/-]+=*$/.test(access_token)
        )
          return refuse();
        stage = "profile";
        const profile = codecValue(
          claims,
          (
            await readJson(
              ctx.net,
              verification.profileUrl,
              {
                signal: live,
                headers: { authorization: `Bearer ${access_token}` },
              },
              network,
            )
          ).value,
        );
        result =
          verification.envelope === undefined
            ? profile
            : codecValue(claims, profile[verification.envelope]);
      }
      stage = "grant";
      const confirmed = await ctx.identityExchangeGrant?.(key);
      if (!confirmed || confirmed.aborted) return refuse();
      live.throwIfAborted();
      stage = "identity";
      const identity = deriveIdentity(plugin, policy, result, config.projection);
      for (const value of Object.values(identity)) {
        if (
          typeof value === "string" &&
          privateValues.some((secret) => secret && value.includes(secret))
        ) {
          return refuse();
        }
      }
      return identity;
    },
    (phase) => ctx.log.warn("Isolated identity exchange refused", { stage: phase ?? stage }),
  );
}

export function consumeIdentityExchange(
  codec: CodecInvocation<unknown, unknown>,
  input: unknown,
): IdentityExchange {
  const id = codecValue(reference, input);
  const requester = codec.laneScope();
  if (requester.mode !== "deployment" || requester.role !== "api") return refuse();
  const operation = codec.resolveHandle(id, requester);
  if (!(operation instanceof IdentityExchange) || !codec.releaseHandle(id, requester))
    return refuse();
  return operation;
}
