import type {
  IdentityExchangeReference,
  IdentityExchangeResult,
  IdentityPolicyProbe,
} from "./identity.js";
import type { SecretReference } from "./secret-reference.js";

/**
 * Guarded outbound HTTP for URLs a person supplied (`ctx.net`).
 *
 * Rule: a request whose host comes from a person or from config an org admin or member can set (a
 * connector endpoint, an org-overridable base URL) goes through `ctx.net.fetch` with the org's
 * `orgId`, never the global `fetch`. A URL only the super admin sets goes through `ctx.net.fetch`
 * without `orgId` (`configUrlFetch` does both); when it is private, the super admin grants it to
 * the plugin as a `net.privateEndpoints` alias.
 */

/**
 * A `net.privateEndpoints` alias: at most 63 characters, lower-case letters and digits in words
 * joined by single hyphens, starting with a letter (`object-store`, `llm-gateway`). The same rule
 * names the alias in the kernel config (`net.privateEndpoints.<alias>`) and in a plugin's
 * `permissions.net.privateEndpoints` declaration; every such alias has an environment form
 * (`CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__…` for `object-store`), which a trailing or
 * doubled hyphen would not.
 */
export const PRIVATE_ENDPOINT_ALIAS_RE = /^(?=.{1,63}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** At most this many aliases in one extension's `permissions.net.privateEndpoints`. */
export const PRIVATE_ENDPOINT_DECLARATIONS_MAX = 10;

/** Why `ctx.net.fetch` refused a request (the codes of the kernel's guarded client). */
export type NetDeniedCode =
  | "net.insecure_url"
  | "net.private_address"
  | "net.dns_failed"
  | "net.redirect"
  | "egress.proxy_unsupported"
  | "net.proxy_refused";

/**
 * The request was refused by the kernel's network rules; `message` is English and names `host`.
 * Detect it with {@link isNetDeniedError} (by `name`), never `instanceof`, which fails across
 * package copies. Map it to the plugin's own actionable error (a connector's `ToolError`, a
 * provider's `ModelError` of kind `invalid_request`).
 */
export class NetDeniedError extends Error {
  override readonly name = "NetDeniedError" as const;

  constructor(
    readonly code: NetDeniedCode,
    readonly host: string,
    message: string,
    /** The HTTP status of a refused redirect (`net.redirect`); absent for the other codes. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/** True for a {@link NetDeniedError} from any copy of the SDK or the kernel (checked by `name`). */
export function isNetDeniedError(e: unknown): e is NetDeniedError {
  if (typeof e !== "object" || e === null) return false;
  const o = e as Record<string, unknown>;
  return o.name === "NetDeniedError" && typeof o.code === "string" && typeof o.host === "string";
}

/**
 * `ctx.net`: the kernel's guarded HTTP client, no permission needed. It needs a kernel that ships
 * it: a plugin that calls it raises its manifest's minimum `sdk` to the SDK release that added it.
 */
export interface ExtensionNet {
  /** Redeems the current isolated identity callback's approved OAuth transaction. */
  exchangeIdentity?(exchange: IdentityExchangeReference): Promise<IdentityExchangeResult>;
  /**
   * Isolated identity sources only, inside a setup check: the kernel checks the reviewed identity
   * policy with the client credentials it holds, under the same review key as the sign-in exchange.
   * It posts a fixed invalid code (and a fixed `.invalid` redirect URI, so no token can be issued) to
   * the policy's `tokenUrl`, and for an OpenID Connect policy compares the provider's OpenID
   * configuration with the policy. It takes no argument (both destinations come from the policy),
   * is rate limited per revision (`rate_limited`), and answers only statuses and closed codes.
   */
  probeIdentityPolicy?(): Promise<IdentityPolicyProbe>;
  /**
   * The global `fetch` signature with the kernel's network rules applied: https only, except plain
   * http to an origin `http://host:port` a super admin allowed for `opts.orgId`, and to loopback
   * under the kernel's tests-only `net.allowInsecureLoopback`; private, loopback and link-local
   * addresses refused (link-local always), the address checked when the connection is made (no
   * DNS-rebinding window); the deployment's egress proxy honoured. An http URL to a host the org
   * allows only as a hostname entry (https only) is refused with a message that names the
   * `http://host:port` origin entry which would allow it. Redirects
   * are never followed: with `redirect: "manual"` a 3xx response is returned as is, otherwise a 3xx
   * rejects with `net.redirect`. Bodies stream; no size cap. `init.signal` is combined with
   * `ctx.signal`.
   *
   * `opts.orgId` is the org the request is made for (e.g. `ConnectorOpenArgs.orgId`): only then may
   * the target be one of the internal endpoints a super admin allowed for that org. Without it
   * (the platform's own endpoints) public addresses are reachable, plus the `net.privateEndpoints`
   * aliases a super admin granted to this plugin. `opts.secretRef` authenticates a single
   * request to its reviewed HTTPS origin. Obtain the reference through `ctx.secrets.reference` or
   * `ctx.secrets.configReference`. Credentialed requests refuse all redirects.
   * A network refusal rejects with {@link NetDeniedError}.
   */
  fetch(
    url: string,
    init?: RequestInit,
    opts?: { orgId?: string; secretRef?: SecretReference },
  ): Promise<Response>;
}
