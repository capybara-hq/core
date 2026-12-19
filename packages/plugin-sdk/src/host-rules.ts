/**
 * Compare normalized, validated hosts or patterns. A wildcard covers subdomains at
 * any depth and narrower wildcards. Grant validation is separate from matching.
 */
export function coversHost(pattern: string, host: string): boolean {
  return pattern === host || (pattern.startsWith("*.") && host.endsWith(pattern.slice(1)));
}

/** Shared conformance cases for SDK consumers and standalone proxies. */
export const HOST_COVERAGE_VECTORS: readonly (readonly [
  pattern: string,
  host: string,
  expected: boolean,
])[] = [
  ["example.org", "example.org", true],
  ["example.org", "api.example.org", false],
  ["*.example.org", "example.org", false],
  ["*.example.org", "notexample.org", false],
  ["*.example.org", "api.example.org.evil", false],
  ["*.example.org", "api.example.org", true],
  ["*.example.org", "a.b.example.org", true],
  ["*.example.org", "*.example.org", true],
  ["*.example.org", "*.team.example.org", true],
  ["*.team.example.org", "*.example.org", false],
];

/** Known multi-label suffixes, including shared hosting where tenants control subdomains. */
export const MULTI_LABEL_SUFFIXES: readonly string[] = Object.freeze([
  "ac.uk",
  "co.uk",
  "gov.uk",
  "ltd.uk",
  "me.uk",
  "net.uk",
  "org.uk",
  "plc.uk",
  "com.cn",
  "edu.cn",
  "gov.cn",
  "net.cn",
  "org.cn",
  "com.hk",
  "org.hk",
  "com.tw",
  "org.tw",
  "co.jp",
  "ne.jp",
  "or.jp",
  "ac.jp",
  "co.kr",
  "or.kr",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "co.nz",
  "org.nz",
  "com.br",
  "com.mx",
  "com.sg",
  "com.my",
  "co.in",
  "co.za",
  "com.tr",
  "com.ar",
  "github.io",
  "gitlab.io",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
  "appspot.com",
  "web.app",
  "firebaseapp.com",
  "azurewebsites.net",
  "cloudfront.net",
  "amazonaws.com",
  "blogspot.com",
  "ngrok.io",
  "ngrok-free.app",
  "trycloudflare.com",
  "onrender.com",
  "fly.dev",
  "glitch.me",
]);

/**
 * Why a `*.` wildcard is too broad to add from the device page: its remainder is a whole public
 * suffix (one label such as `com`, or a known multi-label one such as `co.uk`, `github.io`);
 * null for an exact host or a narrower wildcard.
 */
export function publicSuffixWildcard(pattern: string): string | null {
  if (!pattern.startsWith("*.")) return null;
  const rest = pattern.slice(2).toLowerCase();
  if (!rest.includes(".") || MULTI_LABEL_SUFFIXES.includes(rest)) {
    return `Use a narrower domain; ${pattern.toLowerCase()} covers a whole public suffix.`;
  }
  return null;
}
