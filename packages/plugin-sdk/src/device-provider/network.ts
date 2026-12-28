import type { AddressClass } from "../network-classes.js";

/**
 * A host a device service saw refused, with the layer that refused it
 * (`ctx.deviceAccess.reportBlockedHosts`), the refused port and, for a closed address, its class.
 * A `localhost` or loopback literal refused at the `address` layer is what a loopback port ask
 * starts from.
 */
export interface ServiceBlockedHost {
  host: string;
  layer: NetworkBlockLayer;
  /** The refused port; absent: the HTTPS port (443). */
  port?: number;
  /**
   * The closed address class when `layer` is `address` and known (`classifyAddress`, or
   * `loopback` for `localhost`).
   */
  class?: AddressClass;
}

/**
 * The layer that refused a network host: `device` (the org allows it, the device's local policy
 * does not), `org` (not in the org's effective egress), `address` (an IP literal or a name that
 * points to a private or local address; never grantable), `unknown`.
 */
export type NetworkBlockLayer = "device" | "org" | "address" | "unknown";

/**
 * The only hosts a loopback port grant reaches (`ctx.deviceAccess.grantLoopbackPort`): the IPv4
 * and IPv6 loopback literals and the name `localhost`, which the device dials without DNS. Every
 * other loopback literal (`127.0.0.2`) and every private, link-local or metadata address stays
 * closed.
 */
export const LOOPBACK_GRANT_HOSTS = Object.freeze(["127.0.0.1", "::1", "localhost"] as const);

/**
 * Whether `host` is one of {@link LOOPBACK_GRANT_HOSTS}: `::1` may also be written `[::1]`, and
 * `localhost` matches case-insensitively. A trailing dot, a subdomain of `localhost` or an
 * IPv4-mapped address is not one.
 */
export function isLoopbackGrantHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "localhost";
}

/**
 * Well-known database ports (PostgreSQL, MySQL, Redis, MongoDB): a grant to one is allowed but
 * flagged (`LoopbackGrantView.database`) and named in the approval and review texts.
 */
export const LOOPBACK_DATABASE_PORTS: readonly number[] = Object.freeze([5432, 3306, 6379, 27017]);

/** The most live loopback port grants one device service holds at once. */
export const LOOPBACK_MAX_PORTS_PER_SERVICE = 32;

/**
 * The layer of a refusal by a device's sandbox proxy, read from the reason the proxy gives: the
 * status phrase of its 403 answer to a CONNECT, or the reason in its violation line
 * (`deny network-outbound <host>:<port> (<reason>)`).
 *
 * - `address`: the destination's address is closed (an IP literal in a closed class, or a name
 *   resolving to a private or local address: "address is …", "resolved to …"), or the host is
 *   malformed. No host grant reaches it, only a command run outside the sandbox.
 * - `device`: the host is not on the call's allowlist (`rules.publicNetwork.allowlist`: "host is
 *   not on the allow list").
 * - `unknown`: any other reason (a proxy that names none, a failed fake-IP lookup).
 */
export function sandboxProxyRefusalLayer(reason: string): NetworkBlockLayer {
  const r = reason.trim().toLowerCase();
  if (r.startsWith("address is ") || r.startsWith("resolved to ") || r === "malformed host")
    return "address";
  if (r === "host is not on the allow list") return "device";
  return "unknown";
}
