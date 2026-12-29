import { isIP } from "node:net";
import { PRIVATE_ENDPOINT_ALIAS_RE, PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import {
  isLinkLocalAddress,
  isLoopbackHost,
  isLoopbackOrUnspecifiedAddress,
  NetDeniedError,
  type NetPolicy,
  normalizeHost,
} from "./public-address.js";

/**
 * `net.privateEndpoints` (extension permission model spec, "Egress, configuration and secret
 * custody"): named private destinations a super admin grants to named plugins. A request through
 * `ctx.net.fetch` made outside an organization (no `orgId`) to exactly an alias's origin (scheme,
 * host and port), under its path prefix and with one of its methods, by a plugin the alias names,
 * may reach the private addresses that origin resolves to when the revision grant serves the
 * declared alias key. The address checks still run at
 * resolution and the connection is pinned to the checked addresses; link-local and cloud metadata
 * addresses stay refused; loopback only when the alias sets `allowLoopback`; the isolation tier's
 * Engine API proxy (`extensionHost.isolation.engineUrl`) never. An alias request never uses
 * `net.httpsProxy`: it connects directly, so its host is resolved and checked by the kernel.
 *
 * Ordinary org-bound ctx.net calls cannot use aliases. Host-bound routes require separate
 * consent for the platform origin and, for models, the exact base path and endpoint name.
 */

/** What an alias admits: plain requests (`fetch`), WebSockets, HTTP/1.1 upgrades. */
export const PRIVATE_ENDPOINT_OPERATIONS = ["fetch", "websocket", "upgrade"] as const;
export type PrivateEndpointOperation = (typeof PRIVATE_ENDPOINT_OPERATIONS)[number];

/**
 * An alias's ceilings on each upgraded connection it admits (they only tighten `net.upgrades`):
 * concurrent connections through the alias on a replica, bytes in and out per connection, the
 * longest a connection may stay open and its idle timeout.
 */
export type PrivateEndpointLimits = {
  maxConnections?: number | undefined;
  maxBytesIn?: number | undefined;
  maxBytesOut?: number | undefined;
  maxDurationSeconds?: number | undefined;
  idleSeconds?: number | undefined;
};

/** One configured alias (the parsed form of a `net.privateEndpoints` entry). */
export type PrivateEndpoint = {
  origin: string;
  pathPrefix: string;
  methods?: string[] | undefined;
  plugins: string[];
  allowLoopback: boolean;
  /** Default `["fetch"]`. */
  operations?: readonly PrivateEndpointOperation[] | undefined;
  /** The `Upgrade` tokens an `upgrade` alias admits (lower case). */
  upgradeTokens?: readonly string[] | undefined;
  limits?: PrivateEndpointLimits | undefined;
};

/** An HTTP token (RFC 9110), the shape of an `Upgrade` protocol name. */
export const UPGRADE_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;

/** The alias rule, shared with the SDK's `permissions.net.privateEndpoints` declarations. */
export { PRIVATE_ENDPOINT_ALIAS_RE };

export const PRIVATE_ENDPOINT_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

/** Why an alias origin is invalid (English), or undefined. */
export function privateEndpointOriginProblem(value: string): string | undefined {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return "must be an http:// or https:// origin such as https://llm-gateway.internal:8443";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return "must be an http:// or https:// origin";
  }
  if (u.username !== "" || u.password !== "") return "must not carry credentials";
  if ((u.pathname !== "" && u.pathname !== "/") || u.search !== "" || u.hash !== "") {
    return "must be an origin without a path, query or fragment (use pathPrefix for a path)";
  }
  const host = normalizeHost(u.hostname);
  if (isIP(host) !== 0 && isLinkLocalAddress(host)) {
    return "must not be a link-local or cloud metadata address";
  }
  if (isIP(host) !== 0 && !isLoopbackHost(host) && isLoopbackOrUnspecifiedAddress(host)) {
    return "must not be an unspecified address";
  }
  return undefined;
}

/** Why a path prefix is invalid (English), or undefined. */
export function privateEndpointPathPrefixProblem(value: string): string | undefined {
  if (!value.startsWith("/")) return "must start with /";
  if (/[%\\?#\s]/.test(value)) return "must not contain %, \\, ?, # or whitespace";
  if (value.split("/").some((seg) => seg === "." || seg === "..")) {
    return "must not contain . or .. segments";
  }
  return undefined;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === b;
  } catch {
    return false;
  }
}

function underPrefix(pathname: string, prefix: string): boolean {
  const p = prefix.replace(/\/+$/, "");
  if (p === "") return true;
  return pathname === p || pathname.startsWith(`${p}/`);
}

/**
 * Whether a path could leave its prefix on some backend although the parsed path stays under it:
 * an encoded slash or backslash, an encoded `%` (a double-decoding hop), a `;` path parameter
 * (`/v1/..;/admin` on Tomcat or Jetty), or a segment that is `.` or `..` or holds a `;` once
 * decoded.
 */
function ambiguousPath(pathname: string): boolean {
  if (/%(2f|5c|25)/i.test(pathname) || pathname.includes(";")) return true;
  return pathname.split("/").some((seg) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return true;
    }
    return decoded === "." || decoded === ".." || decoded.includes(";");
  });
}

/** Headers by which a backend may run another method than the request line's. */
const METHOD_OVERRIDE_HEADERS = ["x-http-method-override", "x-http-method", "x-method-override"];

/** The alias that admits a request, as the `NetPolicy.privateEndpoint` it needs. */
export type PrivateEndpointMatch = {
  alias: string;
  origin: string;
  allowLoopback: boolean;
  /** The alias's ceilings (upgraded connections only). */
  limits?: PrivateEndpointLimits | undefined;
};

/** What an upgraded connection asks of an alias besides its origin, path and method. */
export type PrivateEndpointUpgrade = {
  operation: Exclude<PrivateEndpointOperation, "fetch">;
  /** The `Upgrade` token of an `upgrade` (absent for a WebSocket). */
  token?: string;
};

export class UndeclaredPrivateEndpointError extends NetDeniedError {
  constructor(
    host: string,
    readonly aliases: string[],
  ) {
    super(
      "net.private_address",
      host,
      `Access to ${host} is refused: the extension does not declare the private endpoint alias ${aliases.join(", ")}.`,
    );
  }
}

/**
 * Configured aliases matching `plugin`'s request to `url`, ordered as configured. Returns an empty list when no alias listing
 * the plugin has the URL's origin. The caller must check the revision grant before using the
 * match. Throws `net.private_address` when the plugin is listed for the origin but no declared
 * alias admits the path, the method or the operation (`upgrade` absent: a plain request, which needs
 * `fetch` among the alias's operations; a WebSocket needs `websocket`; an upgrade needs `upgrade`
 * and its token among `upgradeTokens`). A `ws:`/`wss:` URL is matched as its `http:`/`https:` form.
 */
function admitsOperation(
  e: PrivateEndpoint,
  operation: PrivateEndpointOperation,
  token: string | undefined,
): boolean {
  if (!(e.operations ?? ["fetch"]).includes(operation)) return false;
  if (operation !== "upgrade") return true;
  return token !== undefined && (e.upgradeTokens ?? []).some((t) => t.toLowerCase() === token);
}

function refusedOperationDetail(
  operation: PrivateEndpointOperation,
  token: string | undefined,
): string {
  if (operation === "fetch") return "plain requests (add fetch to its operations)";
  if (operation === "websocket") return "WebSockets (add websocket to its operations)";
  return `the upgrade token ${token ?? "(none)"} (add upgrade to its operations and the token to its upgradeTokens)`;
}

function hasMethodOverride(headers: RequestInit["headers"] | undefined, target: URL): boolean {
  const h = new Headers(headers);
  // a method override in a header or the `_method` query parameter (Rails, Laravel, Symfony); a
  // `_method` form field in the body is not inspected (documented)
  return (
    METHOD_OVERRIDE_HEADERS.some((name) => h.has(name)) ||
    [...target.searchParams.keys()].some((k) => k.toLowerCase() === "_method")
  );
}

export function matchPrivateEndpoints(
  endpoints: Readonly<Record<string, PrivateEndpoint>>,
  plugin: string,
  url: string,
  method: string,
  headers?: RequestInit["headers"],
  declared?: (alias: string) => boolean,
  upgrade?: PrivateEndpointUpgrade,
): PrivateEndpointMatch[] {
  // most deployments configure no alias: nothing to parse
  if (Object.keys(endpoints).length === 0) return [];
  let target: URL;
  try {
    target = httpForm(new URL(url));
  } catch {
    return [];
  }
  const candidates = Object.entries(endpoints).filter(
    ([, e]) => e.plugins.includes(plugin) && sameOrigin(e.origin, target.origin),
  );
  if (candidates.length === 0) return [];
  const granted = declared ? candidates.filter(([alias]) => declared(alias)) : candidates;
  if (granted.length === 0) {
    throw new UndeclaredPrivateEndpointError(
      normalizeHost(target.hostname),
      candidates.map(([alias]) => alias),
    );
  }
  const m = method.toUpperCase();
  const ambiguous = ambiguousPath(target.pathname);
  const overridden = hasMethodOverride(headers, target);
  const operation: PrivateEndpointOperation = upgrade?.operation ?? "fetch";
  const token = upgrade?.token?.toLowerCase();
  const matches: PrivateEndpointMatch[] = [];
  let operationRefused = false;
  for (const [alias, e] of granted) {
    const prefixed = e.pathPrefix.replace(/\/+$/, "") !== "";
    if (prefixed && ambiguous) continue;
    if (!underPrefix(target.pathname, e.pathPrefix)) continue;
    if (e.methods !== undefined && (!e.methods.includes(m) || overridden)) continue;
    if (!admitsOperation(e, operation, token)) {
      operationRefused = true;
      continue;
    }
    matches.push({
      alias,
      origin: target.origin,
      allowLoopback: e.allowLoopback,
      ...(e.limits !== undefined && { limits: e.limits }),
    });
  }
  if (matches.length > 0) return matches;
  const host = normalizeHost(target.hostname);
  const names = granted.map(([alias]) => alias).join(", ");
  if (operationRefused) {
    throw new NetDeniedError(
      "net.private_address",
      host,
      `Access to ${host} is refused: the private endpoint ${names} does not allow ${refusedOperationDetail(operation, token)}.`,
    );
  }
  throw new NetDeniedError(
    "net.private_address",
    host,
    `Access to ${host} is refused: the private endpoint ${names} does not allow this method (${m}) or path.`,
  );
}

/** A `ws:`/`wss:` URL as the `http:`/`https:` URL its handshake requests; others unchanged. */
export function httpForm(url: URL): URL {
  if (url.protocol !== "ws:" && url.protocol !== "wss:") return url;
  const copy = new URL(url.href.replace(/^ws/, "http"));
  return copy;
}

/**
 * Why the configured aliases are refused across sections, or null: an alias on the port of the
 * extension isolation Engine API (`extensionHost.isolation.engineUrl`), whatever its host
 * ({@link aliasNetPolicy} refuses it at request time too).
 */
export function privateEndpointEngineProblem(config: {
  net: { privateEndpoints: Readonly<Record<string, { origin: string }>> };
  extensionHost: { isolation?: { engineUrl: string } | undefined };
}): string | null {
  const engineUrl = config.extensionHost.isolation?.engineUrl;
  if (engineUrl === undefined) return null;
  const enginePort = portOf(new URL(engineUrl));
  for (const [alias, e] of Object.entries(config.net.privateEndpoints)) {
    let port: string;
    try {
      port = portOf(new URL(e.origin));
    } catch {
      continue;
    }
    if (port === enginePort) {
      return `net.privateEndpoints.${alias}.origin: must not use port ${enginePort} of the extension isolation Engine API (extensionHost.isolation.engineUrl), on any host`;
    }
  }
  return null;
}

const portOf = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");

/**
 * The `NetPolicy.privateEndpoint` of an admitted alias. An alias on the port of the extension
 * isolation Engine API (`engineUrl`) is refused outright, whatever host it names: the Engine may
 * answer on any private address of its host (every interface, loopback, a second NIC), so no
 * private address is admitted on that port. (`net.allowInsecureLoopback`, tests and development
 * only, lifts every loopback refusal of ctx.net on its own, the Engine's included; never set it
 * where the Engine listens on loopback.)
 */
export function aliasNetPolicy(
  match: PrivateEndpointMatch,
  engineUrl: string | undefined,
): NonNullable<NetPolicy["privateEndpoint"]> {
  const target = new URL(match.origin);
  if (engineUrl !== undefined && portOf(new URL(engineUrl)) === portOf(target)) {
    const name = normalizeHost(target.hostname);
    throw new NetDeniedError(
      "net.private_address",
      name,
      `Access to ${name} is refused: the private endpoint ${match.alias} uses port ${portOf(target)} of the extension isolation Engine API, which an alias never reaches.`,
    );
  }
  return { origin: match.origin, allowLoopback: match.allowLoopback };
}

/** The private endpoint aliases of a permission review (deployment config, not reviewed). */
export type PrivateEndpointReview = {
  /** Each declared alias with the origin this deployment's alias of that name grants the plugin. */
  declared: { alias: string; origin: string | null }[];
  /** Aliases that list the plugin but cannot admit it because its revision does not declare them. */
  undeclared: { alias: string; origin: string }[];
};

/** The aliases a set of canonical permission keys declares (`permissions.net.privateendpoints:<alias>`). */
export function declaredPrivateEndpointAliases(keys: readonly string[]): string[] {
  return keys
    .filter((key) => key.startsWith(PRIVATE_ENDPOINT_KEY_PREFIX))
    .map((key) => key.slice(PRIVATE_ENDPOINT_KEY_PREFIX.length))
    .sort();
}

/**
 * What a permission review shows about private endpoints, from the revision's canonical keys and
 * the deployment's `net.privateEndpoints`: per declared alias the origin of the alias of that name
 * when it lists `plugin` (else null: not configured for it), and the aliases that list `plugin`
 * without its declaring them. Deployment config: the review hash never includes it.
 */
export function privateEndpointReview(
  plugin: string,
  keys: readonly string[],
  endpoints: Readonly<Record<string, Pick<PrivateEndpoint, "origin" | "plugins">>>,
): PrivateEndpointReview {
  const declared = declaredPrivateEndpointAliases(keys);
  return {
    declared: declared.map((alias) => {
      const endpoint = Object.hasOwn(endpoints, alias) ? endpoints[alias] : undefined;
      return { alias, origin: endpoint?.plugins.includes(plugin) ? endpoint.origin : null };
    }),
    undeclared: Object.entries(endpoints)
      .filter(([alias, e]) => e.plugins.includes(plugin) && !declared.includes(alias))
      .map(([alias, e]) => ({ alias, origin: e.origin }))
      .sort((a, b) => {
        if (a.alias < b.alias) return -1;
        return a.alias > b.alias ? 1 : 0;
      }),
  };
}
