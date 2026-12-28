import type { AuthInjection } from "../../tools/credentials.js";

export const AUTH_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "www-authenticate",
  "proxy-authenticate",
  "cookie",
  "cookie2",
  "set-cookie",
  "set-cookie2",
]);

export const FETCH_CREDENTIAL_FORBIDDEN_HEADERS: readonly string[] = [
  "host",
  "forwarded",
  "x-forwarded-host",
  ...AUTH_HEADERS,
];

export const UPGRADE_CREDENTIAL_FORBIDDEN_HEADERS: readonly string[] = [
  "forwarded",
  "x-forwarded-host",
  ...AUTH_HEADERS,
];

const SCHEME = /^(?:Bearer|Basic|Token)\s+(.+)$/i;
/** A Basic password at least this long is also removed when a response echoes it alone. */
const BASIC_PASSWORD_MIN = 8;

/**
 * The values of an injection a response might reflect: every header and query value, the token
 * after an auth scheme, a Basic credential's decoded `user:password` (and its password alone, from
 * {@link BASIC_PASSWORD_MIN} characters), and the percent-encoded and
 * form-encoded forms of the query values (as a URL echo carries them).
 */
export function injectedValues(injection: AuthInjection): string[] {
  const out = new Set<string>();
  for (const value of Object.values(injection.headers)) {
    out.add(value);
    const token = SCHEME.exec(value)?.[1];
    if (token === undefined) continue;
    out.add(token);
    if (/^basic\s/i.test(value)) {
      const pair = Buffer.from(token, "base64").toString("utf8");
      out.add(pair);
      // the password echoed alone too; a short one is left out, or it would blank common text
      const password = pair.slice(pair.indexOf(":") + 1);
      if (pair.includes(":") && password.length >= BASIC_PASSWORD_MIN) out.add(password);
    }
  }
  for (const value of Object.values(injection.query ?? {})) {
    out.add(value);
    out.add(encodeURIComponent(value));
    out.add(new URLSearchParams({ v: value }).toString().slice(2));
  }
  out.delete("");
  return [...out];
}

/** Couples broker reads of an already buffered response to the credential's live grant. */
export const credentialResponseSignals = new WeakMap<Response, AbortSignal>();

const credentialResponseReleases = new WeakMap<Response, () => void>();

/**
 * Binds a credentialed response to its lifetime, released with
 * {@link releaseCredentialResponse} once its reader is closed (the broker's reader close or the
 * invocation cleanup). The lifetime outlives the request: the redaction pipe reads ahead, so the
 * pool can release the request while held-back bytes are still unread, and those bytes must
 * still be refused once the credential's grant ends.
 */
export function bindCredentialResponse(
  response: Response,
  lifetime: AbortSignal,
  release?: () => void,
): void {
  credentialResponseSignals.set(response, lifetime);
  if (release) credentialResponseReleases.set(response, release);
}

/** Releases what {@link bindCredentialResponse} bound (idempotent). */
export function releaseCredentialResponse(response: Response): void {
  credentialResponseReleases.get(response)?.();
  credentialResponseReleases.delete(response);
}

/**
 * Proxy headers (`Forwarded`, `X-Forwarded-*`): they do not move the connection, but an upstream
 * proxy that trusts them builds URLs or routes from them. A plain request drops them; the
 * credentialed paths refuse a request that carries them.
 */
const isProxyHeader = (name: string): boolean =>
  name === "forwarded" || name.startsWith("x-forwarded-");

/** `headers` without the plugin's proxy headers ({@link isProxyHeader}); `headers` if none. */
export function stripProxyHeaders(headers: Headers): Headers {
  const proxy = [...headers.keys()].filter(isProxyHeader);
  if (proxy.length === 0) return headers;
  const out = new Headers(headers);
  for (const name of proxy) out.delete(name);
  return out;
}

/** Leading and trailing HTTP whitespace, which `Headers` strips from a value. */
const HTTP_WHITESPACE = /^[\t\n\r ]+|[\t\n\r ]+$/g;

/**
 * A plain record of string headers without proxy headers, by lower-case name (values combined as
 * `Headers` combines them); undefined for any other shape, which `Headers` parses instead.
 */
function plainHeaders(headers: RequestInit["headers"]): Map<string, string> | undefined {
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) return undefined;
  const proto = Object.getPrototypeOf(headers);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const byName = new Map<string, string>();
  for (const [name, raw] of Object.entries(headers)) {
    if (typeof raw !== "string") return undefined;
    const lower = name.toLowerCase();
    if (isProxyHeader(lower)) return undefined;
    const value = raw.replace(HTTP_WHITESPACE, "");
    const before = byName.get(lower);
    byName.set(lower, before === undefined ? value : `${before}, ${value}`);
  }
  return byName;
}

/**
 * `init` without the plugin's proxy headers ({@link isProxyHeader}), and how to read a header
 * value of the request (null when absent).
 */
export function withoutProxyHeaders(init: RequestInit | undefined): {
  request: RequestInit;
  header?: (name: string) => string | null;
} {
  if (init?.headers === undefined) return { request: init ?? {} };
  // the usual shape, a plain record, is read as is: undici parses it once when it sends it
  const plain = plainHeaders(init.headers);
  if (plain !== undefined) return { request: init, header: (name) => plain.get(name) ?? null };
  const headers = new Headers(init.headers);
  const stripped = stripProxyHeaders(headers);
  return {
    request: stripped === headers ? init : { ...init, headers: stripped },
    header: (name) => stripped.get(name),
  };
}

export function sanitizeCredentialedResponse(response: Response, value: string): Response {
  const headers = new Headers();
  for (const [name, header] of response.headers) {
    if (!AUTH_HEADERS.has(name) && !name.includes(value.toLowerCase()) && !header.includes(value)) {
      headers.append(name, header);
    }
  }
  return new Response(response.body, { status: response.status, headers });
}

export function hasForbiddenHeaders(headers: Headers, forbidden: readonly string[]): boolean {
  return forbidden.some((name) => headers.has(name));
}

export function sameOrigin(configured: string, origin: string): boolean {
  try {
    return new URL(configured).origin === origin;
  } catch {
    return false;
  }
}
