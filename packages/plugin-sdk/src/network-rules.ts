import { canonicalHost } from "./canonical-host.js";
import { strictRecord } from "./device-control-fields.js";
import { coversHost, publicSuffixWildcard } from "./host-rules.js";
import { validateAllowHost, validatePrivateHost } from "./host-validation.js";
import { type AddressClass, classifyAddress } from "./network-classes.js";

/** A grant or an observed destination. Opaque tunnels must use tcp, regardless of port. */
export type NetworkRule = Readonly<{
  scope: "public" | "private";
  host: string;
  port: number;
  protocol: "http" | "https" | "ws" | "wss" | "tcp";
}>;

function privateName(host: string): string {
  if (validatePrivateHost(host).length) throw new TypeError("Invalid private network host");
  if (host.includes(":") || /^[0-9.]+$/.test(host)) {
    // The device validator also accepts host:port. Accept only a bare literal here.
    const literal = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    let kind: AddressClass;
    try {
      kind = classifyAddress(literal);
    } catch {
      throw new TypeError("Expected a private IP literal without a port");
    }
    if (kind !== "private" && kind !== "cgnat" && kind !== "ula")
      throw new TypeError("Expected a private address");
    if (literal.includes(":")) return new URL(`http://[${literal}]`).hostname.slice(1, -1);
  }
  return host;
}

/**
 * Parse a grant at a trust boundary. Public rules allow DNS patterns. Private rules allow
 * exact names or private literals. Callers must still verify the resolved address class
 * and the authorized scope independently. Throws on any unknown field or invalid value.
 */
export function parseNetworkRule(value: unknown): NetworkRule {
  const { scope, host, port, protocol } = strictRecord(
    value,
    ["scope", "host", "port", "protocol"],
    "network rule",
  );
  if (scope !== "public" && scope !== "private")
    throw new TypeError("Expected a public or private network scope");
  if (
    protocol !== "http" &&
    protocol !== "https" &&
    protocol !== "ws" &&
    protocol !== "wss" &&
    protocol !== "tcp"
  )
    throw new TypeError("Unknown network protocol");
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new TypeError("Expected a port from 1 to 65535");
  if (typeof host !== "string" || host.length > 253)
    throw new TypeError("Expected a host of at most 253 characters");
  let name = canonicalHost(host);
  if (scope === "private") name = privateName(name);
  else if (validateAllowHost(name).length || publicSuffixWildcard(name) !== null)
    throw new TypeError("Invalid public network host");
  return Object.freeze({ scope, host: name, port, protocol });
}

/** An observed HTTP or WebSocket destination. URL parsing supplies the scheme and port. */
export function networkRuleForUrl(scope: NetworkRule["scope"], url: URL): NetworkRule {
  const protocol = url.protocol.slice(0, -1);
  if (protocol !== "http" && protocol !== "https" && protocol !== "ws" && protocol !== "wss")
    throw new TypeError("Unsupported URL protocol");
  const defaultPort = protocol === "https" || protocol === "wss" ? 443 : 80;
  const port = url.port ? Number(url.port) : defaultPort;
  const rule = parseNetworkRule({ scope, host: url.hostname, port, protocol });
  if (rule.host.startsWith("*.")) throw new TypeError("Expected an exact destination");
  return rule;
}

/** Stable identity for an approval within its existing owner and authorization context. */
export function networkRuleKey(rule: NetworkRule): string {
  const { scope, host, port, protocol } = parseNetworkRule(rule);
  return JSON.stringify([scope, protocol, host, port]);
}

function checked(value: unknown): NetworkRule | null {
  try {
    return parseNetworkRule(value);
  } catch {
    return null;
  }
}

function covers(a: NetworkRule, b: NetworkRule): boolean {
  return (
    a.scope === b.scope &&
    a.protocol === b.protocol &&
    a.port === b.port &&
    coversHost(a.host, b.host)
  );
}

/** Whether the grant covers the requested rule, including a narrower pattern. */
export function coversNetworkRule(grant: unknown, requested: unknown): boolean {
  const a = checked(grant);
  const b = checked(requested);
  return !!a && !!b && covers(a, b);
}

/** Require an exact observed destination. Invalid or unknown inputs deny. */
export function matchesNetworkRule(grant: unknown, destination: unknown): boolean {
  const a = checked(grant);
  const b = checked(destination);
  return !!a && !!b && !b.host.startsWith("*.") && covers(a, b);
}

/** Returns the narrower rule, or null for disjoint or malformed operands. */
export function intersectNetworkRules(left: unknown, right: unknown): NetworkRule | null {
  const a = checked(left);
  const b = checked(right);
  if (!a || !b) return null;
  if (covers(a, b)) return b;
  if (covers(b, a)) return a;
  return null;
}

const example: NetworkRule = {
  scope: "public",
  host: "api.example.org",
  port: 443,
  protocol: "https",
};
const wildcard: NetworkRule = { ...example, host: "*.example.org" };
const internal: NetworkRule = { ...example, scope: "private" };
/** JSON-compatible coverage cases for SDK consumers and standalone proxies. */
export const NETWORK_RULE_VECTORS: readonly (readonly [
  grant: NetworkRule,
  requested: NetworkRule,
  covered: boolean,
])[] = [
  [wildcard, { ...example, host: "A.B.Example.org" }, true],
  [wildcard, { ...example, host: "example.org" }, false],
  [wildcard, { ...example, host: "*.team.example.org" }, true],
  [example, { ...example, port: 8443 }, false],
  [example, { ...example, protocol: "wss" }, false],
  [example, { ...example, protocol: "tcp" }, false],
  [{ ...example, host: "*.github.io" }, { ...example, host: "team.github.io" }, false],
  [{ ...example, host: "https://api.example.org" }, example, false],
  [{ ...example, port: 0 }, { ...example, port: 0 }, false],
  [{ ...example, port: 65536 }, { ...example, port: 65536 }, false],
  [{ ...example, protocol: "tcp" }, { ...example, protocol: "tcp" }, true],
  [example, internal, false],
  [internal, example, false],
  [{ ...internal, host: "[fd00:0::1]" }, { ...internal, host: "fd00::1" }, true],
  [internal, { ...internal, host: "10.0.0.1" }, false],
];
