/**
 * The object store's own origin, for the document CSP's `connect-src` (`lib/headers.ts`). Read by
 * server.mjs at startup and by the proxy (erasable TypeScript only and no imports, so server.mjs
 * loads it through Node's type stripping).
 *
 * Browsers send uploads to presigned URLs, and downloads redirect to them. When those URLs name
 * another origin than the web app's, the deployment names that origin here. It never comes from a
 * presigned URL: that would let whoever supplies one widen the policy.
 */

/** The environment variable that names the origin. */
export const DIRECT_ORIGIN_ENV = "CAPYBARA_WEB_OBJECT_STORE_DIRECT_ORIGIN";

/** An http(s) origin a CSP host-source can name: a DNS name or IPv4 address, optionally a port. */
const ORIGIN = /^https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?\/?$/i;

/**
 * Parses CAPYBARA_WEB_OBJECT_STORE_DIRECT_ORIGIN into a normalized origin; unset or empty means
 * none (the store is reached on the web origin). Anything but one plain origin throws, which stops
 * the web tier at startup: a path, query, credentials, wildcard, list, other scheme or IPv6 address.
 * The value is not repeated in the error, since it may be a URL with credentials.
 */
export function parseDirectOrigin(raw: string | undefined): string | undefined {
  const value = raw?.trim() ?? "";
  if (value === "") return undefined;
  if (ORIGIN.test(value) && URL.canParse(value)) return new URL(value).origin;
  throw new Error(
    `${DIRECT_ORIGIN_ENV} must be one http(s) origin such as https://files.example.com, without a path, query, credentials or wildcard`,
  );
}
