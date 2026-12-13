import { createHash } from "node:crypto";
import { z } from "zod";
import { sortedJson } from "./sorted-json.js";

/**
 * A claim name: a simple name, or an absolute `https` URI with a lower-case DNS host, no port, user,
 * query or fragment, and plain path segments (collision-resistant names such as Slack's
 * `https://slack.com/team_id`, RFC 7519 §4.2).
 */
const claim = z
  .string()
  .max(256)
  .regex(
    /^(?:[A-Za-z0-9_:-]{1,80}|https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*)$/,
  );
const field = z
  .string()
  .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/)
  .max(200);
const httpsIssuer = z
  .string()
  .max(320)
  .refine((value) => {
    try {
      const issuer = new URL(value);
      return (
        value.startsWith("https://") &&
        (issuer.href === value || issuer.href === `${value}/`) &&
        !issuer.username &&
        !issuer.password &&
        !issuer.hash &&
        !issuer.search
      );
    } catch {
      return false;
    }
  });
const httpsEndpoint = z
  .string()
  .max(320)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        url.href === value &&
        !url.username &&
        !url.password &&
        !url.hash &&
        !url.search
      );
    } catch {
      return false;
    }
  });
const identityLabel = z.strictObject({
  en: z.string().trim().min(1).max(160),
  zh: z.string().trim().min(1).max(160),
});
/** A lower-case DNS name with at least two labels and an alphabetic TLD, e.g. `gmail.com`. */
const emailDomain = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
/**
 * One condition of `emailVerifiedRequireAny`: `claimPresent` holds when the verified claims carry
 * that claim as a non-empty string (Google's `hd`); `emailDomain` holds when the mapped email's
 * domain, lower-cased, equals one of the listed domains exactly (no subdomains).
 */
const emailAuthority = z.union([
  z.strictObject({ claimPresent: claim }),
  z.strictObject({ emailDomain: z.array(emailDomain).min(1).max(24) }),
]);
const identityMap = z
  .strictObject({
    subject: claim,
    tenant: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("claim"),
        field: claim,
        fallback: z.string().min(1).max(160).optional(),
      }),
      z.strictObject({ kind: z.literal("fixed"), value: z.string().min(1).max(160) }),
    ]),
    email: claim.optional(),
    emailVerified: claim.optional(),
    /**
     * Only narrows `emailVerified`: the kernel reports a verified email only when the
     * `emailVerified` claim is `true` and at least one condition holds; otherwise the identity
     * signs in with `emailVerified: false`. Absent, the `emailVerified` claim alone decides.
     */
    emailVerifiedRequireAny: z.array(emailAuthority).min(1).max(8).optional(),
    displayName: claim.optional(),
    avatarUrl: claim.optional(),
  })
  .refine(
    (m) =>
      m.emailVerifiedRequireAny === undefined ||
      (m.email !== undefined && m.emailVerified !== undefined),
    { message: "emailVerifiedRequireAny needs the email and emailVerified claims" },
  );
const identityPolicy = z
  .strictObject({
    label: identityLabel,
    tenant: z
      .strictObject({
        label: identityLabel,
        help: identityLabel.optional(),
        pattern: z.string().max(128).optional(),
        placeholder: z.string().max(160).optional(),
        neverTrusted: z.array(z.string().min(1).max(160)).max(24).optional(),
      })
      .optional(),
    authorizeUrl: httpsEndpoint,
    authorizeParams: z
      .record(z.string().regex(/^[a-z_]{1,50}$/), z.string().max(2048))
      .refine((value) => Object.keys(value).length <= 12)
      .optional(),
    tokenUrl: httpsEndpoint,
    body: z.enum(["form", "json"]),
    clientIdField: field,
    clientSecretField: field,
    publicFields: z.array(field).max(24),
    allowedTenantsField: field.optional(),
    pkce: z.boolean(),
    purpose: z.strictObject({
      en: z.string().trim().min(1).max(1024),
      zh: z.string().trim().min(1).max(1024),
    }),
    verification: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("oidc"),
        issuers: z.array(httpsIssuer).min(1).max(4),
        jwksUrl: httpsEndpoint,
        algorithms: z
          .array(z.enum(["RS256", "ES256"]))
          .min(1)
          .max(2),
        requiredClaims: z.array(claim).max(24),
      }),
      z.strictObject({
        kind: z.literal("profile"),
        profileUrl: httpsEndpoint,
        envelope: claim.optional(),
        expectedTenantField: field,
        requiredClaims: z.array(claim).max(24),
      }),
      z.strictObject({
        kind: z.literal("lark-profile"),
        profileUrl: httpsEndpoint,
        envelope: z.literal("data"),
        requiredClaims: z.tuple([z.literal("open_id"), z.literal("tenant_key")]),
        tenantTokenUrl: httpsEndpoint,
        tenantQueryUrl: httpsEndpoint,
        purpose: identityLabel,
      }),
    ]),
    mapping: identityMap,
  })
  .refine(
    (policy) => {
      const v = policy.verification;
      if (v.kind !== "lark-profile") return true;
      const { mapping } = policy;
      if (!URL.canParse(policy.tokenUrl) || !URL.canParse(policy.authorizeUrl)) return false;
      const origin = new URL(policy.tokenUrl).origin;
      return (
        policy.authorizeUrl ===
          `${new URL(policy.authorizeUrl).origin}/open-apis/authen/v1/authorize` &&
        policy.pkce &&
        policy.body === "json" &&
        policy.authorizeParams === undefined &&
        policy.clientIdField === "appId" &&
        policy.clientSecretField === "appSecret" &&
        policy.tokenUrl === `${origin}/open-apis/authen/v2/oauth/token` &&
        v.profileUrl === `${origin}/open-apis/authen/v1/user_info` &&
        v.tenantTokenUrl === `${origin}/open-apis/auth/v3/tenant_access_token/internal` &&
        v.tenantQueryUrl === `${origin}/open-apis/tenant/v2/tenant/query` &&
        mapping.subject === "open_id" &&
        mapping.tenant.kind === "claim" &&
        mapping.tenant.field === "tenant_key" &&
        mapping.tenant.fallback === undefined &&
        mapping.emailVerified === undefined
      );
    },
    { message: "Lark requires PKCE, the sign-in app and a same-origin tenant lookup" },
  );

/** Reviewed deployment identity policy for the brokered identity-source callback. */
export type IdentityPolicy = z.infer<typeof identityPolicy>;
export const identityPolicySchema: z.ZodType<IdentityPolicy> = identityPolicy;
export const IDENTITY_EXCHANGE_KEY_PREFIX =
  "permissions.net.credential-exchange:body-field:identity-source:";

/** Bind the complete reviewed policy, including profile and claim mapping, to the exchange grant. */
export function identityExchangeKey(policy: IdentityPolicy): string {
  const normalized = identityPolicy.parse(policy);
  const { purpose: _purpose, verification, ...common } = normalized;
  // sortedJson omits undefined properties. Neither localized purpose grants authority.
  const digest = createHash("sha256")
    .update(sortedJson({ ...common, verification: { ...verification, purpose: undefined } }))
    .digest("hex");
  return `${IDENTITY_EXCHANGE_KEY_PREFIX}${normalized.tokenUrl}:${digest}`;
}

/** Separate approval for the login app token exchange and read-only tenant query. */
export function identityTenantExchangeKey(policy: IdentityPolicy): string | undefined {
  if (policy.verification.kind !== "lark-profile") return undefined;
  const digest = createHash("sha256").update(identityExchangeKey(policy)).digest("hex");
  return `permissions.net.credential-exchange:identity-tenant:lark-v1:${digest}`;
}

declare const identityExchangeBrand: unique symbol;
declare const identityEvidenceBrand: unique symbol;

/** One-use credential exchange owned by the current isolated OAuth callback. */
export type IdentityExchangeReference = string & { readonly [identityExchangeBrand]: true };

/** One-use proof of the identity the host verified during this callback. */
export type IdentityEvidence = string & { readonly [identityEvidenceBrand]: true };

/** The outcome of one part of {@link IdentityPolicyProbe}. */
export type IdentityPolicyProbeStatus = "ok" | "failing" | "unknown";

/**
 * Why the client part of {@link IdentityPolicyProbe} has its status: the token endpoint's OAuth
 * error for the fixed invalid code (`invalid_grant`: the client authenticated, ok;
 * `invalid_client` / `unauthorized_client` / `unauthorized`, an HTTP 401: failing), or, unknown,
 * any other answer, no answer, or the probe's rate limit.
 */
export type IdentityClientProbeCode =
  | "invalid_grant"
  | "invalid_client"
  | "unauthorized_client"
  | "unauthorized"
  | "unexpected_response"
  | "network"
  | "rate_limited";

/**
 * Why the discovery part of {@link IdentityPolicyProbe} has its status: the provider's OpenID
 * configuration matches the policy (ok) or not (failing), or, unknown, it could not be read, the
 * policy is not OpenID Connect, or the probe's rate limit.
 */
export type IdentityDiscoveryProbeCode =
  | "match"
  | "mismatch"
  | "unexpected_response"
  | "network"
  | "not_applicable"
  | "rate_limited";

/** An OpenID configuration field the discovery probe compares with the reviewed policy. */
export type IdentityDiscoveryField =
  | "issuer"
  | "authorization_endpoint"
  | "token_endpoint"
  | "jwks_uri";

/**
 * What `ctx.net.probeIdentityPolicy()` answers to an isolated identity source's setup check: only
 * statuses and closed codes, never a response body, header, token or message.
 */
export interface IdentityPolicyProbe {
  /** The held client credentials at the policy's `tokenUrl`, probed with a fixed invalid code. */
  client: { status: IdentityPolicyProbeStatus; code: IdentityClientProbeCode };
  /**
   * The provider's OpenID configuration (`<first issuer>/.well-known/openid-configuration`)
   * against the policy's issuers, `authorizeUrl`, `tokenUrl` and `jwksUrl`. `mismatched` names the
   * fields that differ, without their values.
   */
  discovery: {
    status: IdentityPolicyProbeStatus;
    code: IdentityDiscoveryProbeCode;
    mismatched: IdentityDiscoveryField[];
  };
}

/** Only the host's approved identity projection crosses the child boundary. */
export interface IdentityExchangeResult {
  evidence: IdentityEvidence;
  identity: ExternalIdentity;
}

/**
 * An external identity; login, channel inbound and directory all use the same (source, externalId)
 * key.
 */
export interface ExternalIdentity {
  /**
   * `"<plugin name>:<tenant id>"`, must equal `tenantId`. On third-party login the kernel checks
   * `source === \`${plugin name}:${tenantId}\``, and rejects a mismatch as an identity source
   * error.
   */
  source: string;
  externalId: string;
  tenantId: string;
  email?: string;
  emailVerified: boolean;
  displayName: string;
  avatarUrl?: string;
}

/** How an identity source describes its tenants to the admin console. */
export interface IdentitySourceTenant {
  /** The field label in Chinese and English, e.g. the Slack workspace ID. */
  label: { zh: string; en: string };
  /** Where to find the tenant id. */
  help?: { zh: string; en: string } | undefined;
  /** A regular expression (JavaScript syntax) a tenant id must match, e.g. `^T[A-Z0-9]+$`. */
  pattern?: string | undefined;
  /** An example tenant id shown as the placeholder. */
  placeholder?: string | undefined;
  /** Tenant ids that may never be trusted for email merge (Google: `consumer`). */
  neverTrusted?: string[] | undefined;
}

/**
 * Checks a tenant id against a source's tenant declaration: `"empty"` for a blank id, `"pattern"`
 * when it does not match the declared pattern (an invalid pattern counts as none),
 * `"never_trusted"` when the source lists it in `neverTrusted`, else `"ok"`. The id is trimmed
 * first. The kernel uses it before storing trusted tenants.
 */
export function validateTenantId(
  decl: IdentitySourceTenant | undefined,
  id: string,
): "ok" | "pattern" | "never_trusted" | "empty" {
  const value = id.trim();
  if (value === "") return "empty";
  if (decl?.pattern) {
    let re: RegExp | undefined;
    try {
      re = new RegExp(decl.pattern);
    } catch {
      re = undefined;
    }
    if (re && !re.test(value)) return "pattern";
  }
  if (decl?.neverTrusted?.includes(value)) return "never_trusted";
  return "ok";
}

/**
 * Third-party login (`identity-source@1`). State, nonce and PKCE are all generated by the kernel
 * and kept server-side:
 * the plugin puts `codeChallenge` / `codeChallengeMethod` into the authorization URL
 * (`code_challenge` / `code_challenge_method`),
 * and passes `codeVerifier` (`code_verifier`) when exchanging the token at the callback. If the
 * platform does not support PKCE, just ignore these fields.
 */
export interface IdentitySource {
  label: { zh: string; en: string };
  /**
   * What a tenant is on this platform, so the admin console can label and check the trusted
   * tenants of this source (a tenant id is the `<tenant>` of the source key `<plugin>:<tenant>`).
   * Without it the console shows a plain tenant id field.
   */
  tenant?: IdentitySourceTenant;
  authorizeUrl(args: {
    config: unknown;
    redirectUri: string;
    state: string;
    nonce: string;
    /**
     * PKCE challenge (base64url(SHA-256(codeVerifier))); the kernel always provides it, old kernels
     * do not.
     */
    codeChallenge?: string | undefined;
    /** The PKCE challenge algorithm; the kernel uses only `"S256"`. */
    codeChallengeMethod?: "S256" | undefined;
    /** Bounds an asynchronous authorization adapter. */
    signal?: AbortSignal;
  }): string | Promise<string>; // TODO: Require asynchronous authorization after official plugins are republished and pinned.
  callback(args: {
    config: unknown;
    redirectUri: string;
    query: Record<string, string>;
    nonce: string;
    signal: AbortSignal;
    /**
     * The PKCE verifier matching this flow's `codeChallenge`; the kernel always provides it, old
     * kernels do not.
     */
    // TODO: Remove the plaintext verifier and legacy result after the official pin update.
    codeVerifier?: string;
    /** Present only in an isolated login callback. Redeem it through ctx.net. */
    exchange?: IdentityExchangeReference;
  }): Promise<ExternalIdentity | { evidence: IdentityEvidence }>;
}

/**
 * Thrown by an identity source's `callback` when it refuses the account on purpose (a hosted domain
 * or tenant the platform does not allow, a consumer account where only organization accounts are
 * allowed): the login page then says the account is not allowed (`sso.account_not_allowed`) instead
 * of a provider error. In process, the message is logged by the kernel and never shown to the
 * person. In an isolated revision, the message stays in the child: only the closed refusal crosses
 * to the kernel, which logs no part of the message (it records that the plugin refused). Throw it
 * only after the response itself was verified (ID token, nonce, PKCE); every other failure stays a
 * plain error.
 */
export class IdentitySourceRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentitySourceRefused";
  }
}

/**
 * Whether `err` is an {@link IdentitySourceRefused}: any `Error` whose `name` is
 * `"IdentitySourceRefused"`, so a plugin that bundles another copy of the SDK still matches.
 */
export function isIdentitySourceRefused(err: unknown): boolean {
  return err instanceof Error && err.name === "IdentitySourceRefused";
}
