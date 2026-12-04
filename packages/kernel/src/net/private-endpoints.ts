import { isIP } from "node:net";
import {
  isLinkLocalAddress,
  isLoopbackHost,
  isLoopbackOrUnspecifiedAddress,
  type LookupFn,
  NetDeniedError,
  type NetPolicy,
  normalizeHost,
} from "./public-address.js";

/**
 * `net.privateEndpoints` (extension permission model spec, "Egress, configuration and secret
 * custody"): named private destinations a super admin grants to named plugins. A request through
 * `ctx.net.fetch` made outside an organization (no `orgId`) to exactly an alias's origin (scheme,
 * host and port), under its path prefix and with one of its methods, by a plugin the alias names,
 * may reach the private addresses that origin resolves to. The address checks still run at
 * resolution and the connection is pinned to the checked addresses; link-local and cloud metadata
 * addresses stay refused; loopback only when the alias sets `allowLoopback`; the isolation tier's
 * Engine API proxy (`extensionHost.isolation.engineUrl`) never. An alias request never uses
 * `net.httpsProxy`: it connects directly, so its host is resolved and checked by the kernel.
 *
 * An org-bound request (`orgId` given) uses that org's allowed internal endpoints only: an alias
 * is the platform's grant for the platform's own endpoints, not for a URL an org configured.
 */

/** One configured alias (the parsed form of a `net.privateEndpoints` entry). */
export type PrivateEndpoint = {
  origin: string;
  pathPrefix: string;
  methods?: string[] | undefined;
  plugins: string[];
  allowLoopback: boolean;
};

export const PRIVATE_ENDPOINT_ALIAS_RE = /^[a-z][a-z0-9-]{0,62}$/;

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
export type PrivateEndpointMatch = { alias: string; origin: string; allowLoopback: boolean };

/**
 * The alias admitting `plugin`'s `method` request to `url`, or undefined when no alias granted to
 * the plugin has the URL's origin (the request is then judged like any other). Throws
 * {@link NetDeniedError} `net.private_address` when an alias granted to the plugin has the origin
 * but none admits the path or method: the destination is private and only the alias reaches it.
 */
export function matchPrivateEndpoint(
  endpoints: Readonly<Record<string, PrivateEndpoint>>,
  plugin: string,
  url: string,
  method: string,
  headers?: RequestInit["headers"],
): PrivateEndpointMatch | undefined {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return undefined;
  }
  const granted = Object.entries(endpoints).filter(
    ([, e]) => e.plugins.includes(plugin) && sameOrigin(e.origin, target.origin),
  );
  if (granted.length === 0) return undefined;
  const m = method.toUpperCase();
  const ambiguous = ambiguousPath(target.pathname);
  const h = new Headers(headers);
  const overridden = METHOD_OVERRIDE_HEADERS.some((name) => h.has(name));
  for (const [alias, e] of granted) {
    const prefixed = e.pathPrefix.replace(/\/+$/, "") !== "";
    if (prefixed && ambiguous) continue;
    if (!underPrefix(target.pathname, e.pathPrefix)) continue;
    if (e.methods !== undefined && (!e.methods.includes(m) || overridden)) continue;
    return { alias, origin: target.origin, allowLoopback: e.allowLoopback };
  }
  const host = normalizeHost(target.hostname);
  const names = granted.map(([alias]) => alias).join(", ");
  throw new NetDeniedError(
    "net.private_address",
    host,
    `Access to ${host} is refused: the private endpoint ${names} does not allow this method (${m}) or path.`,
  );
}

const authorityOf = (u: URL) =>
  `${normalizeHost(u.hostname)}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;

/**
 * Why the configured aliases are refused across sections, or null: an alias naming the extension
 * isolation Engine API's host and port (`extensionHost.isolation.engineUrl`). `ctx.net` also
 * refuses the Engine's resolved addresses at request time, whatever name an alias uses.
 */
export function privateEndpointEngineProblem(config: {
  net: { privateEndpoints: Readonly<Record<string, { origin: string }>> };
  extensionHost: { isolation?: { engineUrl: string } | undefined };
}): string | null {
  const engineUrl = config.extensionHost.isolation?.engineUrl;
  if (engineUrl === undefined) return null;
  const engine = authorityOf(new URL(engineUrl));
  for (const [alias, e] of Object.entries(config.net.privateEndpoints)) {
    let authority: string;
    try {
      authority = authorityOf(new URL(e.origin));
    } catch {
      continue;
    }
    if (authority === engine) {
      return `net.privateEndpoints.${alias}.origin: must not name the extension isolation Engine API (extensionHost.isolation.engineUrl)`;
    }
  }
  return null;
}

const portOf = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");

/**
 * The `NetPolicy.privateEndpoint` of an admitted alias. When the extension isolation Engine API
 * (`engineUrl`) listens on the alias's port, its resolved addresses are refused, and so is loopback
 * whatever `allowLoopback` says (an Engine proxy listening on every interface also answers on
 * loopback). The Engine's host failing to resolve fails closed (`net.dns_failed`).
 */
export async function aliasNetPolicy(
  match: PrivateEndpointMatch,
  engineUrl: string | undefined,
  lookup: LookupFn,
): Promise<NonNullable<NetPolicy["privateEndpoint"]>> {
  const target = new URL(match.origin);
  const plain = { origin: match.origin, allowLoopback: match.allowLoopback, deniedAddresses: [] };
  if (engineUrl === undefined) return plain;
  const engine = new URL(engineUrl);
  if (portOf(engine) !== portOf(target)) return plain;
  const host = normalizeHost(engine.hostname);
  let deniedAddresses: string[];
  if (isIP(host) !== 0) {
    deniedAddresses = [host];
  } else {
    try {
      deniedAddresses = (await lookup(host)).map((a) => a.address);
    } catch {
      const name = normalizeHost(target.hostname);
      throw new NetDeniedError(
        "net.dns_failed",
        name,
        `Cannot check ${name} against the extension isolation Engine API: its host does not resolve.`,
      );
    }
  }
  return { origin: match.origin, allowLoopback: false, deniedAddresses };
}
