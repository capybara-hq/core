import { boundedArray, controlId, memberCount, strictRecord } from "./device-control-fields.js";
import { DEVICE_SERVICE_ID_RE } from "./device-provider.js";
import { MACHINE_CONSENT_EPOCH_RE, validatePrivateHost } from "./device-rules.js";
import { classifyAddress } from "./network-classes.js";

export const SERVICE_NETWORK_MAX_SCOPES = 64;
export const SERVICE_NETWORK_MAX_HOSTS = 64;
export const SERVICE_NETWORK_MAX_LOOPBACK_PORTS = 64;
export const SERVICE_NETWORK_MAX_LEASE_MS = 60_000;

/** Exact receipt after blocking old connections and closing retired contexts and tunnels. */
export interface ServiceNetworkAck {
  service: string;
  /** The authenticated MachineConsent enrollment. */
  epoch: string;
  revision: number;
}

/**
 * Only the kernel selects the route for a sandbox service request. Never accept a
 * plugin-chosen route. Use the trusted original call for watches and resumed calls.
 * Bind viewers to their exact verified conversation and live scope. Generate a fresh
 * UUID v4 or v7 when private host authority changes. Port-only updates retain the ID.
 */
export interface ServiceNetworkRoute {
  conversationId: string;
  scopeId: string;
}

/**
 * A live kernel grant for this conversation only. Match literal `localhost`, `127.0.0.1`
 * or `[::1]` and this port exactly. Never accept a DNS alias, private host entry or
 * plugin payload as loopback authority.
 */
export interface ServiceNetworkLoopbackPort {
  port: number;
  /** Absolute Unix milliseconds. Enforce the earlier of wall and monotonic expiry
   * independently per port and for the enclosing lease. Close only expired grants. */
  expiresAt: number;
}

/** Exact owner-approved destinations, each including a port. Check every resolved address
 * before dialing it. Preserve public policy and all fixed denials, including loopback. */
export interface ServiceNetworkScope extends ServiceNetworkRoute {
  /**
   * Kernel-issued cutoff in positive safe Unix milliseconds, 30 minutes after the last
   * verified activity. Enforce independently of the service lease. Relays validate the
   * value without consulting their clock. Renewal preserves scope and credential identity.
   */
  idleExpiresAt: number;
  hosts: string[];
  /**
   * Omission grants no ports. Port-only changes preserve the context and proxy credentials.
   * Publish port gates atomically, enabling new ports only at commit. Close revoked and
   * expired sockets before acknowledging the replacement. Keep unrelated ports live.
   */
  loopbackPorts?: ServiceNetworkLoopbackPort[];
}

/**
 * The kernel batches renewal of all live scopes into one full replacement per service
 * and authenticated enrollment. Empty scopes retire all. Persist the high-water
 * revision and content digest per enrollment and service. Reject stale or conflicting retries.
 * Never restore authority from disk. Require fresh authenticated sync after any disconnect,
 * restart or daemon loss. Invalidate on those events, enrollment change and lease expiry.
 * On removal or change, block old access before waiting for daemon teardown.
 */
export interface ServiceNetworkSnapshot extends ServiceNetworkAck {
  /** Unix ms. At receipt enforce the earlier of wall expiry and the remaining monotonic
   * budget, bounded by SERVICE_NETWORK_MAX_LEASE_MS. Refuse uncertain time or exhausted
   * budgets. Only a higher revision may renew. Replays never reset the budget. */
  expiresAt: number;
  scopes: ServiceNetworkScope[];
}

/** Ephemeral machine-local credentials for one context. Never log, persist or relay them. */
export interface ServiceNetworkProxy {
  server: string;
  username: string;
  password: string;
}

export interface ServiceNetworkBinding extends ServiceNetworkRoute {
  /** Copy the kernel's {@link ServiceNetworkScope.idleExpiresAt} unchanged. Close the
   * context at expiry. Updating this deadline alone preserves the context and proxy. */
  idleExpiresAt: number;
  proxy: ServiceNetworkProxy;
}

/**
 * The supervisor sends this dedicated first frame to the reviewed platform Browser daemon.
 * No plugin request follows. Browser runs in the sandbox and gains no host service access.
 *
 * The daemon sees the proxy credentials for every scope in the replacement. Conversation
 * isolation depends on this trusted platform code selecting a private context only for
 * the exact kernel-supplied {@link ServiceNetworkRoute}. Never accept a plugin-chosen
 * route or fall back to a shared context when a scoped request fails to match.
 */
export interface ServiceNetworkEnvelope extends ServiceNetworkAck {
  kind: "network";
  expiresAt: number;
  scopes: ServiceNetworkBinding[];
}

const identityFields = ["service", "epoch", "revision"];
const routeFields = ["conversationId", "scopeId"];
const replacementFields = [...identityFields, "expiresAt", "scopes"];

function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new TypeError("Expected a positive safe integer");
  return value;
}

function identity({ service, epoch, revision }: Record<string, unknown>): ServiceNetworkAck {
  if (
    typeof service !== "string" ||
    !DEVICE_SERVICE_ID_RE.test(service) ||
    typeof epoch !== "string" ||
    !MACHINE_CONSENT_EPOCH_RE.test(epoch)
  )
    throw new TypeError("Invalid service or enrollment");
  return Object.freeze({ service, epoch, revision: positive(revision) });
}

function networkAck(value: unknown): ServiceNetworkAck {
  return identity(strictRecord(value, identityFields, "service network receipt"));
}

/** Compare with the issued replacement on the authenticated instance before settling it. */
export function parseServiceNetworkAck(
  value: unknown,
  expected: ServiceNetworkAck,
): ServiceNetworkAck {
  const ack = networkAck(value);
  if (
    ack.service !== expected.service ||
    ack.epoch !== expected.epoch ||
    ack.revision !== expected.revision
  )
    throw new TypeError("Service network receipt does not match");
  return ack;
}

function route({ conversationId, scopeId }: Record<string, unknown>): ServiceNetworkRoute {
  if (
    typeof scopeId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(scopeId)
  )
    throw new TypeError("Expected a UUID v4 or v7 scope ID");
  return Object.freeze({ conversationId: controlId(conversationId, "conversationId"), scopeId });
}

export function parseServiceNetworkRoute(value: unknown): ServiceNetworkRoute {
  return route(strictRecord(value, routeFields, "service network route"));
}

function destination(value: unknown): string {
  if (typeof value !== "string" || validatePrivateHost(value).length || !/:\d+$/.test(value))
    throw new TypeError("Expected an exact private host and port");
  const host = value.slice(0, value.lastIndexOf(":"));
  // The URL parser canonicalizes alternate numeric IP spellings and IPv6 compression.
  if (
    !URL.canParse(`http://${value}`) ||
    new URL(`http://${value}`).hostname !== host ||
    host === "localhost" ||
    host.endsWith(".localhost")
  )
    throw new TypeError("Expected a canonical private destination");
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) {
    const cls = classifyAddress(host.startsWith("[") ? host.slice(1, -1) : host);
    if (cls !== "private" && cls !== "cgnat" && cls !== "ula")
      throw new TypeError("Expected a private address");
  }
  return value;
}

function loopbackPorts(value: unknown): ServiceNetworkLoopbackPort[] {
  const seen = new Set<number>();
  const ports = boundedArray(value, SERVICE_NETWORK_MAX_LOOPBACK_PORTS, "loopbackPorts").map(
    (entry) => {
      const o = strictRecord(entry, ["port", "expiresAt"], "loopback grant");
      const port = positive(o.port);
      if (port > 65535 || seen.has(port))
        throw new TypeError("Expected distinct loopback ports in 1..65535");
      seen.add(port);
      return Object.freeze({ port, expiresAt: positive(o.expiresAt) });
    },
  );
  Object.freeze(ports);
  return ports;
}

function scope(value: unknown): ServiceNetworkScope {
  const o = strictRecord(
    value,
    [...routeFields, "idleExpiresAt", "hosts", "loopbackPorts"],
    "service network scope",
  );
  const hosts = boundedArray(o.hosts, SERVICE_NETWORK_MAX_HOSTS, "hosts").map(destination);
  if (!hosts.length || new Set(hosts).size !== hosts.length)
    throw new TypeError("Expected distinct private destinations");
  Object.freeze(hosts);
  return Object.freeze({
    ...route(o),
    idleExpiresAt: positive(o.idleExpiresAt),
    hosts,
    ...(o.loopbackPorts !== undefined && { loopbackPorts: loopbackPorts(o.loopbackPorts) }),
  });
}

function binding(value: unknown): ServiceNetworkBinding {
  const o = strictRecord(
    value,
    [...routeFields, "idleExpiresAt", "proxy"],
    "service network binding",
  );
  const { server, username, password } = strictRecord(
    o.proxy,
    ["server", "username", "password"],
    "local proxy",
  );
  const match = typeof server === "string" && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(server);
  if (
    typeof server !== "string" ||
    !match ||
    Number(match[1]) > 65535 ||
    typeof username !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(username) ||
    typeof password !== "string" ||
    !/^[A-Za-z0-9_-]{22,128}$/.test(password)
  )
    throw new TypeError("Invalid local proxy");
  return Object.freeze({
    ...route(o),
    idleExpiresAt: positive(o.idleExpiresAt),
    proxy: Object.freeze({ server, username, password }),
  });
}

function replacement<T extends ServiceNetworkRoute>(
  o: Record<string, unknown>,
  parse: (v: unknown) => T,
) {
  const scopes = boundedArray(o.scopes, SERVICE_NETWORK_MAX_SCOPES, "scopes").map(parse);
  if (
    new Set(scopes.map((s) => s.conversationId)).size !== scopes.length ||
    new Set(scopes.map((s) => s.scopeId)).size !== scopes.length
  )
    throw new TypeError("Expected distinct conversations and scope IDs");
  Object.freeze(scopes);
  return { ...identity(o), expiresAt: positive(o.expiresAt), scopes };
}

/** Validate shape only. Check enrollment, revision, clock and live approvals separately. */
export function parseServiceNetworkSnapshot(value: unknown): ServiceNetworkSnapshot {
  return Object.freeze(
    replacement(strictRecord(value, replacementFields, "service network snapshot"), scope),
  );
}

function networkEnvelope(value: unknown): ServiceNetworkEnvelope {
  const o = strictRecord(value, ["kind", ...replacementFields], "service network envelope");
  if (o.kind !== "network") throw new TypeError("Expected a network envelope");
  const result = replacement(o, binding);
  const credentials = new Set(
    result.scopes.map(({ proxy }) => `${proxy.username}:${proxy.password}`),
  );
  if (credentials.size !== result.scopes.length)
    throw new TypeError("Expected per-scope proxy credentials");
  return Object.freeze({ kind: "network", ...result });
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

// Even the largest valid replacement with maximal credentials fits in 64 KiB.
function decode<T>(body: Uint8Array, parse: (value: unknown) => T): T | null {
  if (body.byteLength > 65536) return null;
  try {
    const text = decoder.decode(body);
    const result = parse(JSON.parse(text));
    // Compare member counts after strict reconstruction. JSON.parse silently overwrites
    // duplicate names, including escaped ones. All fields in these two frames are required.
    if (memberCount(text) !== memberCount(JSON.stringify(result))) return null;
    return result;
  } catch {
    return null;
  }
}

/** Unframed socket JSON for the supervisor's replacement. */
export function encodeServiceNetworkEnvelope(value: ServiceNetworkEnvelope): Uint8Array {
  return encoder.encode(JSON.stringify(networkEnvelope(value)));
}

export function parseServiceNetworkEnvelope(body: Uint8Array): ServiceNetworkEnvelope | null {
  return decode(body, networkEnvelope);
}

/** Unframed socket JSON. Send only after enforcement and teardown. */
export function encodeServiceNetworkAck(value: ServiceNetworkAck): Uint8Array {
  return encoder.encode(JSON.stringify(networkAck(value)));
}

export function decodeServiceNetworkAck(
  body: Uint8Array,
  expected: ServiceNetworkAck,
): ServiceNetworkAck | null {
  return decode(body, (value) => parseServiceNetworkAck(value, expected));
}
