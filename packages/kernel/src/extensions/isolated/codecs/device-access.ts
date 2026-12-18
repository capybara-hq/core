import { types } from "node:util";
import {
  type AddressClass,
  DEVICE_SERVICE_NAME_RE,
  type DeviceAccessCtx,
  DeviceAccessError,
  LOOPBACK_DATABASE_PORTS,
  LOOPBACK_MAX_PORTS_PER_SERVICE,
  type ServiceBlockedHost,
  SITE_ACCESS_ACTIONS,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { IsolatedRpcError } from "../rpc-frame.js";
import { deviceJson } from "./device-controls.js";
import { type DeviceFailure, parseDeviceError } from "./device-provider-errors.js";
import { CODEC_CONTROL_BYTES } from "./framing.js";
import { codecValue } from "./index.js";

type Inventory = {
  [Method in keyof DeviceAccessCtx]: readonly [
    wrapper:
      | "named-service"
      | "named-host"
      | "named-host-at-dispatch"
      | "any-service"
      | "loopback"
      | "site"
      | "withdrawal",
    scope: string,
    completion: ReturnType<DeviceAccessCtx[Method]> extends Promise<unknown>
      ? "promise"
      : ReturnType<DeviceAccessCtx[Method]> extends void
        ? "void"
        : never,
    operation: string,
  ];
};

// Descriptive only. Every method needs the declared group and its backend checks.
// Withdrawal remains possible after the live permission is lost.
export const deviceAccessInventory = {
  ensureService: ["named-service", "owner-tool", "promise", "reviewed-files"],
  // This is the SDK tool scope. Browser panel refreshes separately require a verified
  // viewer binding and can only request a running service.
  request: ["named-service", "owner-tool", "promise", "bytes"],
  reportBlockedHosts: ["any-service", "tool", "void", "observation"],
  streamTicket: ["any-service", "viewer", "promise", "single-use-ticket"],
  addNetworkHosts: ["any-service", "owner", "promise", "refused"],
  answerHandoff: ["any-service", "owner-pending-handoff", "promise", "answer"],
  grantLoopbackPort: ["loopback", "attended-owner-panel-service-port", "promise", "grant"],
  revokeLoopbackPort: ["withdrawal", "owner-loopback-service-port", "promise", "revoke"],
  loopbackPorts: ["loopback", "owner-service", "promise", "read"],
  requestSiteAccess: ["site", "owner-tool", "promise", "handoff"],
  siteGrants: ["site", "owner-service", "promise", "read"],
  revokeSiteGrant: ["withdrawal", "owner-site-service-origin-action", "promise", "revoke"],
  ensureHostService: ["named-host", "tool-or-person", "promise", "reviewed-files"],
  hostRequest: ["named-host", "tool-or-person", "promise", "bytes"],
  stopHostService: ["withdrawal", "tool-or-person-declared-host", "promise", "stop"],
  personalDevices: ["any-service", "org-account", "promise", "read"],
  onServiceEvent: ["named-host-at-dispatch", "setup", "void", "disposable-callback"],
} as const satisfies Inventory;

// These frames have at most two object levels. Reject fields that JSON would
// silently omit or a schema could read through a hidden getter.
type FieldBounds = { depth: number; keys: number; items: number };
const LISTING_BOUNDS: FieldBounds = { depth: 1, keys: 4, items: LOOPBACK_MAX_PORTS_PER_SERVICE };

function checkFields(value: unknown, depth = 0, bounds: FieldBounds = LISTING_BOUNDS): void {
  if (value === null || typeof value !== "object") return;
  if (depth > bounds.depth || types.isProxy(value)) throw new IsolatedRpcError("invalid");
  const array = Array.isArray(value);
  if (array && value.length > bounds.items) throw new IsolatedRpcError("invalid");
  const keys = Reflect.ownKeys(value);
  if (array ? keys.length !== value.length + 1 : keys.length > bounds.keys)
    throw new IsolatedRpcError("invalid");
  for (const key of keys) {
    if (array && key === "length") continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      key === "__proto__" ||
      !field?.enumerable ||
      !Object.hasOwn(field, "value")
    )
      throw new IsolatedRpcError("invalid");
    checkFields(field.value, depth + 1, bounds);
  }
}

const listing = z.strictObject({
  method: z.literal("loopbackPorts"),
  reference: z.string().regex(/^[0-9a-f]{32}$/),
  service: z.string().regex(DEVICE_SERVICE_NAME_RE),
});

export function parseLoopbackPortsRequest(value: unknown): Pick<
  Parameters<DeviceAccessCtx["loopbackPorts"]>[0],
  "service"
> & {
  method: "loopbackPorts";
  reference: string;
} {
  checkFields(value);
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(listing, value);
}

const grant = z
  .strictObject({
    port: z.int().min(1).max(65535),
    source: z.enum(["human", "review-model", "full-access", "owner-panel"]),
    expiresAt: z.string().refine((text) => {
      const date = new Date(text);
      return Number.isFinite(date.getTime()) && date.toISOString() === text;
    }),
    database: z.boolean(),
  })
  .refine(({ database, port }) => database === LOOPBACK_DATABASE_PORTS.includes(port));

const grants = z
  .array(grant)
  .refine((list) => list.every(({ port }, index) => port > (list[index - 1]?.port ?? 0)));

export function parseLoopbackPortsResult(
  value: unknown,
): Awaited<ReturnType<DeviceAccessCtx["loopbackPorts"]>> {
  checkFields(value);
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(grants, value);
}

export function decodeDeviceAccessError(value: unknown): DeviceAccessError {
  checkFields(value);
  const failure = parseDeviceError(value);
  if (failure.kind !== "access") throw new IsolatedRpcError("invalid");
  return new DeviceAccessError(
    failure.code,
    failure.message,
    failure.details ? { details: failure.details } : undefined,
  );
}

// Tool-scoped calls (5.1e PR 2). The child sends only data; the host substitutes the scope.

/** Per-invocation limits of `reportBlockedHosts` (wiring design, "Deadlines and limits"). */
export const BLOCKED_HOST_LIMITS = Object.freeze({
  frames: 32,
  hostsPerFrame: 64,
  hosts: 256,
  hostBytes: 253,
  urlBytes: 2048,
});

/**
 * The identity of the call the child passed. The host compares it with the invocation's own tool
 * call and refuses a mismatch, so a call the child built itself is refused, never replaced.
 */
const callIdentity = z.strictObject({
  callId: z.string().min(1).max(256),
  conversationId: z.string().min(1).max(256),
});
export type DeviceCallIdentity = z.infer<typeof callIdentity>;

const service = z.string().regex(DEVICE_SERVICE_NAME_RE);
const ADDRESS_CLASSES = [
  "public",
  "private",
  "cgnat",
  "ula",
  "link-local",
  "metadata",
  "loopback",
  "multicast",
  "broadcast",
  "unspecified",
  "nat64",
  "reserved",
] as const satisfies readonly AddressClass[];
// Every SDK address class has a wire form (a new class fails to compile here).
const everyClass: Exclude<AddressClass, (typeof ADDRESS_CLASSES)[number]> extends never
  ? true
  : never = true;
void everyClass;
const utf8 = (max: number) =>
  z.string().refine((text) => Buffer.byteLength(text, "utf8") <= max && text.length > 0);
const blockedHost = z.strictObject({
  host: utf8(BLOCKED_HOST_LIMITS.hostBytes),
  layer: z.enum(["device", "org", "address", "unknown"]),
  port: z.int().min(1).max(65535).optional(),
  class: z.enum(ADDRESS_CLASSES).optional(),
});
const blockedReport = z.strictObject({
  call: callIdentity,
  hosts: z.array(blockedHost).min(1).max(BLOCKED_HOST_LIMITS.hostsPerFrame),
  opts: z
    .strictObject({
      url: utf8(BLOCKED_HOST_LIMITS.urlBytes).optional(),
      service: service.optional(),
    })
    .optional(),
});
const REPORT_BOUNDS: FieldBounds = {
  depth: 3,
  keys: 4,
  items: BLOCKED_HOST_LIMITS.hostsPerFrame,
};

export function parseBlockedHostsReport(value: unknown): {
  call: DeviceCallIdentity;
  hosts: ServiceBlockedHost[];
  opts?: { url?: string; service?: string };
} {
  checkFields(value, 0, REPORT_BOUNDS);
  deviceJson(value, CODEC_CONTROL_BYTES);
  const report = codecValue(blockedReport, value);
  const hosts = report.hosts.map(({ host, layer, port, class: closed }) => ({
    host,
    layer,
    ...(port !== undefined && { port }),
    ...(closed !== undefined && { class: closed }),
  }));
  const opts = report.opts && {
    ...(report.opts.url !== undefined && { url: report.opts.url }),
    ...(report.opts.service !== undefined && { service: report.opts.service }),
  };
  return { call: report.call, hosts, ...(opts && { opts }) };
}

const siteAsk = z.strictObject({
  call: callIdentity,
  ask: z.strictObject({
    service,
    action: z.enum(SITE_ACCESS_ACTIONS),
    origin: z.string().min(1).max(300),
    detail: z.string().max(20_000),
  }),
});
const CALL_BOUNDS: FieldBounds = { depth: 2, keys: 4, items: 0 };

export function parseSiteAccessRequest(value: unknown): z.infer<typeof siteAsk> {
  checkFields(value, 0, CALL_BOUNDS);
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(siteAsk, value);
}

const siteGrantsRequest = z.strictObject({ call: callIdentity, service });

export function parseSiteGrantsRequest(value: unknown): z.infer<typeof siteGrantsRequest> {
  checkFields(value, 0, CALL_BOUNDS);
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(siteGrantsRequest, value);
}

/** Live site grants of one root and service: one per origin and action, at most this many. */
export const SITE_GRANTS_MAX = 256;
const siteGrant = z.strictObject({
  origin: z.string().min(1).max(300),
  action: z.enum(SITE_ACCESS_ACTIONS),
  source: z.literal("human"),
  expiresAt: z.string().refine((text) => {
    const date = new Date(text);
    return Number.isFinite(date.getTime()) && date.toISOString() === text;
  }),
});

export function parseSiteGrantsResult(
  value: unknown,
): Awaited<ReturnType<DeviceAccessCtx["siteGrants"]>> {
  checkFields(value, 0, { depth: 1, keys: 4, items: SITE_GRANTS_MAX });
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(z.array(siteGrant).max(SITE_GRANTS_MAX), value);
}

/**
 * A device access answer as it crosses to the child: the value, or a refusal whose only typed form
 * is a `DeviceAccessError` (fixed message, `details` only for `host_consent_missing`).
 */
export type DeviceAccessReply =
  | { ok: true; value?: unknown }
  | { ok: false; error: Extract<DeviceFailure, { kind: "access" }> };

/** Child side: the value of a reply, or the `DeviceAccessError` it carries. */
export function deviceAccessReplyValue(reply: unknown): unknown {
  if (reply === null || typeof reply !== "object" || types.isProxy(reply))
    throw new IsolatedRpcError("invalid");
  const { ok } = reply as { ok?: unknown };
  if (ok === true) {
    const keys = Object.keys(reply);
    if (keys.some((key) => key !== "ok" && key !== "value")) throw new IsolatedRpcError("invalid");
    return (reply as { value?: unknown }).value;
  }
  if (ok !== false || Object.keys(reply).length !== 2) throw new IsolatedRpcError("invalid");
  throw decodeDeviceAccessError((reply as { error?: unknown }).error);
}
