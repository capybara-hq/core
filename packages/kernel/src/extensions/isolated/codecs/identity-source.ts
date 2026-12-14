import { randomBytes } from "node:crypto";
import {
  type ExternalIdentity,
  type IdentityClientProbeCode,
  type IdentityDiscoveryField,
  type IdentityEvidence,
  type IdentityExchangeResult,
  type IdentityPolicy,
  type IdentityPolicyProbe,
  type IdentitySource,
  identityExchangeKey,
  identityTenantExchangeKey,
} from "@capybara-hq/plugin-sdk";
import { createLocalJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";
import { type ConfigField, configFields, getPath } from "../../../config/fields.js";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { platformField } from "../../org-levels.js";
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
/**
 * The isolated callback's reply: the evidence of the kernel's exchange, or the one closed refusal
 * a plugin may report (an `IdentitySourceRefused` in the child). No message text crosses.
 */
const proof = z.union([
  z.strictObject({ evidence: reference }),
  z.strictObject({ refused: z.literal("account_not_allowed") }),
]);
/** The closed refusal an isolated child sends for an `IdentitySourceRefused` (no message text). */
export const IDENTITY_REFUSED_REPLY = Object.freeze({ refused: "account_not_allowed" as const });

/**
 * Host-only: an isolated sign-in refused by policy, by the kernel's allowed-tenants check or by
 * the plugin's closed refusal ({@link IDENTITY_REFUSED_REPLY}). Built only by kernel code, never
 * from a child's data; the SSO flow answers it with `sso.account_not_allowed`.
 */
export class IsolatedIdentityRefused extends Error {
  /** Who refused: the kernel's allowed-tenants check, or the plugin's closed refusal. */
  constructor(readonly by: "allowed_tenants" | "plugin") {
    super("The isolated identity source refused the account");
    this.name = "IsolatedIdentityRefused";
  }
}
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
  if (policy.verification.kind === "lark-profile") {
    for (const [field, url] of [
      ["apiUrl", policy.tokenUrl],
      ["accountsUrl", policy.authorizeUrl],
    ] as const) {
      const configured = getPath(config, field);
      if (
        configured !== undefined &&
        (typeof configured !== "string" || configured.replace(/\/+$/, "") !== new URL(url).origin)
      )
        return refuse();
    }
  }
  const fields = schema === undefined ? [] : configFields(schema);
  const local = new Map(fields.map((field) => [field.path, field]));
  // Platform only by its top-level key's level, as org levels read it: a mark anywhere under the
  // key, or a `platformOnly` root (the SDK's documented form for a deployment config).
  const isPlatform = platformField(schema as z.ZodTypeAny | undefined);
  const platformOnly = (field: ConfigField) => isPlatform(field.path);
  const secret = local.get(policy.clientSecretField);
  if (!secret?.meta?.secret || !platformOnly(secret)) return refuse();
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
    if (!field || field.meta?.secret || !platformOnly(field)) return refuse();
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
    if (allowed.length > 0 && !allowed.includes(tenantId)) {
      throw new IsolatedIdentityRefused("allowed_tenants");
    }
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
  private refusedAccount = false;

  /** Whether the kernel's allowed-tenants check refused the verified account. */
  get accountRefused(): boolean {
    return this.refusedAccount;
  }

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
    } catch (error) {
      if (error instanceof IsolatedIdentityRefused) this.refusedAccount = true;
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
    // the plugin's closed refusal: refused, whatever the exchange gave
    if ("refused" in received) throw new IsolatedIdentityRefused("plugin");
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
      const tenantKey = identityTenantExchangeKey(policy);
      const grant = await ctx.identityExchangeGrant?.(key);
      const auxiliary = tenantKey ? await ctx.identityExchangeGrant?.(tenantKey) : undefined;
      if (!grant || (tenantKey && !auxiliary)) return refuse();
      // abort-any(rare): once per SSO callback, both operations share the callback deadline
      const live = AbortSignal.any([signal, grant, ...(auxiliary ? [auxiliary] : [])]);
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
        if (verification.kind === "lark-profile" && codecValue(claims, exchange).code !== 0)
          return refuse();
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
        if (verification.kind === "lark-profile") {
          if (profile.code !== 0 || !tenantKey) return refuse();
          const expected = codecValue(oauthId, result.tenant_key);
          codecValue(oauthId, result.open_id);
          const confirm = await ctx.identityExchangeGrant?.(tenantKey);
          if (!confirm || confirm.aborted) return refuse();
          const tenantToken = codecValue(
            z.object({
              code: z.literal(0),
              tenant_access_token: token.regex(/^[A-Za-z0-9._~+/-]+=*$/),
            }),
            (
              await readJson(
                ctx.net,
                verification.tenantTokenUrl,
                {
                  method: "POST",
                  signal: live,
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    app_id: config.clientId,
                    app_secret: config.clientSecret,
                  }),
                },
                network,
              )
            ).value,
          ).tenant_access_token;
          privateValues.push(tenantToken);
          const tenant = codecValue(
            z.object({
              code: z.literal(0),
              data: z.object({ tenant: z.object({ tenant_key: oauthId }) }),
            }),
            (
              await readJson(
                ctx.net,
                verification.tenantQueryUrl,
                {
                  method: "GET",
                  signal: live,
                  headers: { authorization: `Bearer ${tenantToken}` },
                },
                network,
              )
            ).value,
          );
          if (tenant.data.tenant.tenant_key !== expected) return refuse();
        }
      }
      stage = "grant";
      if (tenantKey) {
        const confirmed = await ctx.identityExchangeGrant?.(tenantKey);
        if (!confirmed || confirmed.aborted) return refuse();
      }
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

/** The code the client probe exchanges: no provider issues it, so no exchange can succeed. */
export const IDENTITY_PROBE_CODE = "capybara-setup-probe";
/** The probe's redirect URI: `.invalid` (RFC 2606) never resolves, so no grant can be bound to it. */
export const IDENTITY_PROBE_REDIRECT_URI = "https://capybara-setup-probe.invalid/callback";
/** How many probes one revision may run in {@link IDENTITY_PROBE_WINDOW_MS} on a replica. */
export const IDENTITY_PROBES_PER_WINDOW = 6;
export const IDENTITY_PROBE_WINDOW_MS = 60_000;
const OAUTH_ERROR = /^[a-z_]{1,64}$/;

/** A replica-local sliding window of probe starts for one serving revision. */
export class IdentityProbeLimiter {
  private readonly starts: number[] = [];

  constructor(private readonly now: () => number = () => performance.now()) {}

  take(): boolean {
    const now = this.now();
    while (this.starts.length > 0 && now - (this.starts[0] as number) >= IDENTITY_PROBE_WINDOW_MS)
      this.starts.shift();
    if (this.starts.length >= IDENTITY_PROBES_PER_WINDOW) return false;
    this.starts.push(now);
    return true;
  }
}

type ProbeReply = { kind: "network" } | { kind: "response"; status: number; value: unknown };

/**
 * One request of the probe through `ctx.net` (the kernel's guarded client: DNS, private addresses,
 * redirects refused) and the revision's egress rule. The body is read capped and parsed here, and
 * never leaves this module: callers classify it into closed codes.
 */
async function probeRequest(
  net: KernelExtensionContext["net"],
  endpoint: string,
  init: RequestInit,
  network: IdentityEgress,
): Promise<ProbeReply> {
  const target = new URL(endpoint);
  if (target.protocol !== "https:" || !(await network(target))) return { kind: "network" };
  let response: Response;
  try {
    response = await net.fetch(endpoint, { ...init, redirect: "error" });
  } catch {
    init.signal?.throwIfAborted();
    return { kind: "network" };
  }
  const reader = response.body?.getReader();
  if (!reader) return { kind: "response", status: response.status, value: undefined };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      init.signal?.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > IDENTITY_LIMIT)
        return { kind: "response", status: response.status, value: undefined };
      chunks.push(next.value);
    }
  } catch {
    init.signal?.throwIfAborted();
    return { kind: "network" };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    value = undefined;
  }
  return { kind: "response", status: response.status, value };
}

function classifyClient(reply: ProbeReply): IdentityPolicyProbe["client"] {
  if (reply.kind === "network") return { status: "unknown", code: "network" };
  const raw =
    reply.value !== null && typeof reply.value === "object"
      ? (reply.value as Record<string, unknown>).error
      : undefined;
  const error = typeof raw === "string" && OAUTH_ERROR.test(raw) ? raw : undefined;
  if (error === "invalid_grant" && reply.status === 400) {
    return { status: "ok", code: "invalid_grant" };
  }
  const failing: Record<string, IdentityClientProbeCode> = {
    invalid_client: "invalid_client",
    unauthorized_client: "unauthorized_client",
  };
  if (error !== undefined && Object.hasOwn(failing, error)) {
    return { status: "failing", code: failing[error] as IdentityClientProbeCode };
  }
  if (reply.status === 401) return { status: "failing", code: "unauthorized" };
  // a 2xx included: no token is accepted from a probe, and its body is dropped here
  return { status: "unknown", code: "unexpected_response" };
}

const discoveryDocument = z.object({
  issuer: z.string().max(2048).optional(),
  authorization_endpoint: z.string().max(2048).optional(),
  token_endpoint: z.string().max(2048).optional(),
  jwks_uri: z.string().max(2048).optional(),
});

function classifyDiscovery(
  reply: ProbeReply,
  policy: IdentityPolicy,
  issuers: readonly string[],
  jwksUrl: string,
): IdentityPolicyProbe["discovery"] {
  if (reply.kind === "network") return { status: "unknown", code: "network", mismatched: [] };
  const parsed = discoveryDocument.safeParse(reply.value);
  if (reply.status !== 200 || !parsed.success) {
    return { status: "unknown", code: "unexpected_response", mismatched: [] };
  }
  const document = parsed.data;
  const mismatched: IdentityDiscoveryField[] = [];
  if (document.issuer === undefined || !issuers.includes(document.issuer))
    mismatched.push("issuer");
  if (document.authorization_endpoint !== policy.authorizeUrl) {
    mismatched.push("authorization_endpoint");
  }
  if (document.token_endpoint !== policy.tokenUrl) mismatched.push("token_endpoint");
  if (document.jwks_uri !== jwksUrl) mismatched.push("jwks_uri");
  return mismatched.length === 0
    ? { status: "ok", code: "match", mismatched }
    : { status: "failing", code: "mismatch", mismatched };
}

const limited = (): IdentityPolicyProbe => ({
  client: { status: "unknown", code: "rate_limited" },
  discovery: { status: "unknown", code: "rate_limited", mismatched: [] },
});

/**
 * `ctx.net.probeIdentityPolicy()` for an isolated identity source's setup check, run by the kernel
 * with the client credentials it holds. Authority is the sign-in exchange's review key: a revoked
 * grant refuses the probe. Both destinations come from the reviewed policy, never from the child:
 * the policy's `tokenUrl`, and for OpenID Connect `<first issuer>/.well-known/openid-configuration`
 * (the issuer is https by the policy schema). Only statuses, closed codes and field names return.
 */
export async function probeIdentityPolicy(
  ctx: Pick<KernelExtensionContext, "net" | "identityExchangeGrant">,
  policy: IdentityPolicy,
  config: ReturnType<typeof identityConfig>,
  options: { network: IdentityEgress; limiter: IdentityProbeLimiter; signal: AbortSignal },
): Promise<IdentityPolicyProbe> {
  // a revoked or unreadable grant refuses the probe, as it refuses the sign-in exchange
  const grant = await Promise.resolve(
    ctx.identityExchangeGrant?.(identityExchangeKey(policy)),
  ).catch(() => undefined);
  if (!grant) return refuse();
  // abort-any(rare): once per identity setup check probe
  const live = AbortSignal.any([options.signal, grant]);
  live.throwIfAborted();
  if (!options.limiter.take()) return limited();
  const fields = {
    grant_type: "authorization_code",
    code: IDENTITY_PROBE_CODE,
    redirect_uri: IDENTITY_PROBE_REDIRECT_URI,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  };
  const client = classifyClient(
    await probeRequest(
      ctx.net,
      policy.tokenUrl,
      {
        method: "POST",
        signal: live,
        headers: {
          accept: "application/json",
          "content-type":
            policy.body === "form" ? "application/x-www-form-urlencoded" : "application/json",
        },
        body: policy.body === "form" ? new URLSearchParams(fields) : JSON.stringify(fields),
      },
      options.network,
    ),
  );
  const verification = policy.verification;
  let discovery: IdentityPolicyProbe["discovery"];
  if (verification.kind !== "oidc") {
    discovery = { status: "unknown", code: "not_applicable", mismatched: [] };
  } else {
    // Only the first issuer's discovery document is read: a policy lists further issuers to accept
    // in tokens (for example the issuer's documented alternate form), not further providers, so
    // those are not probed. The document's `issuer` may match any listed issuer.
    const issuer = (verification.issuers[0] as string).replace(/\/+$/, "");
    discovery = classifyDiscovery(
      await probeRequest(
        ctx.net,
        `${issuer}/.well-known/openid-configuration`,
        { method: "GET", signal: live, headers: { accept: "application/json" } },
        options.network,
      ),
      policy,
      verification.issuers,
      verification.jwksUrl,
    );
  }
  live.throwIfAborted();
  return { client, discovery };
}
