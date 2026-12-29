import { types } from "node:util";
import {
  type AddressClass,
  DEVICE_SERVICE_FILES_MAX_BYTES,
  DEVICE_SERVICE_MAX_MESSAGE,
  DEVICE_SERVICE_NAME_RE,
  type DeviceAccessCtx,
  DeviceAccessError,
  LOOPBACK_DATABASE_PORTS,
  LOOPBACK_MAX_PORTS_PER_SERVICE,
  type ServiceBlockedHost,
  SITE_ACCESS_ACTIONS,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { HOST_SCOPE_TEXT } from "../../../device-access/scope-text.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { deviceJson } from "./device-controls.js";
import { type DeviceFailure, parseDeviceError } from "./device-provider-errors.js";
import { envName, plain, relative } from "./device-service-spec.js";
import { CODEC_CONTROL_BYTES } from "./framing.js";
import { CODEC_SINK_CHUNK_BYTES, codecValue } from "./index.js";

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

// Only a kernel reply to a conversation target can carry this exact refusal.
// Keep the shared provider error codec closed in both directions.
export const START_REVIEW_FAILURE = Object.freeze({
  kind: "access",
  code: "host_consent_missing",
  message: "Device access was refused",
  startReviewRequested: true,
} as const);

export function decodeDeviceAccessError(value: unknown, targetEnsure = false): DeviceAccessError {
  checkFields(value);
  if (
    targetEnsure &&
    value !== null &&
    typeof value === "object" &&
    Object.hasOwn(value, "startReviewRequested")
  ) {
    const review = START_REVIEW_FAILURE;
    const fields = Object.entries(review);
    if (Object.keys(value).length !== fields.length) throw new IsolatedRpcError("invalid");
    for (const [key, expected] of fields) {
      if (Object.getOwnPropertyDescriptor(value, key)?.value !== expected)
        throw new IsolatedRpcError("invalid");
    }
    return new DeviceAccessError(review.code, review.message, { startReviewRequested: true });
  }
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

/**
 * A person scope as the child sends it (5.1e PR 4p): the reference the child mapped the handle it
 * was passed to, and the device it chose. The host resolves the reference to its own handle for
 * this invocation only and refuses anything else.
 */
const personAt = z.strictObject({
  person: z.string().min(1).max(256),
  deviceId: z.string().min(1).max(256),
});
export type DevicePersonAt = z.infer<typeof personAt>;

/**
 * The reference an org UI action's or query's person crosses as: that invocation has one person,
 * held by the host, so the child names it by this fixed text and nothing else.
 */
export const INVOCATION_PERSON = "invocation";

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

const loopbackPortsToolRequest = z.strictObject({ call: callIdentity, service });

/** A tool invocation's `loopbackPorts`: the call it passed and the service, nothing else. */
export function parseLoopbackPortsToolRequest(
  value: unknown,
): z.infer<typeof loopbackPortsToolRequest> {
  checkFields(value, 0, CALL_BOUNDS);
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(loopbackPortsToolRequest, value);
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
  | {
      ok: false;
      error:
        | Extract<DeviceFailure, { kind: "access" }>
        | typeof START_REVIEW_FAILURE
        | DeviceRouteApiFailure;
    };

/** Child side: the value of a reply, or the `DeviceAccessError` it carries. */
export function deviceAccessReplyValue(reply: unknown, targetEnsure = false): unknown {
  if (reply === null || typeof reply !== "object" || types.isProxy(reply))
    throw new IsolatedRpcError("invalid");
  const { ok } = reply as { ok?: unknown };
  if (ok === true) {
    const keys = Object.keys(reply);
    if (keys.some((key) => key !== "ok" && key !== "value")) throw new IsolatedRpcError("invalid");
    return (reply as { value?: unknown }).value;
  }
  if (ok !== false || Object.keys(reply).length !== 2) throw new IsolatedRpcError("invalid");
  throw decodeDeviceAccessError((reply as { error?: unknown }).error, targetEnsure);
}

// Requests and answers use the message limit. Service files share a separate aggregate limit.
// Both travel in chunks through handles bound to the invocation.

/** One upload or answer chunk, the codec sink chunk size. */
export const DEVICE_TRANSFER_CHUNK = CODEC_SINK_CHUNK_BYTES;
/** Open uploads and answers of one invocation at a time. */
export const DEVICE_TRANSFERS_PER_CALL = 2;
/** Service files of one `ensureService`: at most this many paths (their bytes share the cap). */
export const DEVICE_SERVICE_FILES_MAX = 1024;

const transferHandle = z.uuid();
const messageSize = z.int().min(0).max(DEVICE_SERVICE_MAX_MESSAGE);

const fileSize = z.int().min(0).max(DEVICE_SERVICE_FILES_MAX_BYTES);
const uploadOpen = z.union([
  z.strictObject({ call: callIdentity, size: messageSize.min(1) }),
  z.strictObject({ at: personAt, size: messageSize.min(1) }),
  z.strictObject({ call: callIdentity, files: z.literal(true), size: fileSize.min(1) }),
  z.strictObject({ at: personAt, files: z.literal(true), size: fileSize.min(1) }),
]);
export function parseUploadOpen(value: unknown): z.infer<typeof uploadOpen> {
  checkFields(value, 0, CALL_BOUNDS);
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(uploadOpen, value);
}

export function parseTransferHandle(value: unknown): string {
  return codecValue(transferHandle, value);
}

export function parseTransferOffset(value: unknown, files = false): number {
  return codecValue(files ? fileSize : messageSize, value);
}

const serviceRequest = z.strictObject({
  call: callIdentity,
  service,
  timeoutMs: z.int().min(1).max(2_147_483_647),
  ifRunning: z.boolean().optional(),
  upload: transferHandle.optional(),
});
export function parseServiceRequest(value: unknown): {
  call: DeviceCallIdentity;
  service: string;
  timeoutMs: number;
  ifRunning?: boolean;
  upload?: string;
} {
  checkFields(value, 0, { depth: 2, keys: 5, items: 0 });
  deviceJson(value, CODEC_CONTROL_BYTES);
  const { ifRunning, upload, ...rest } = codecValue(serviceRequest, value);
  return {
    ...rest,
    ...(ifRunning !== undefined && { ifRunning }),
    ...(upload !== undefined && { upload }),
  };
}

const specFields = {
  name: service,
  runtime: z.literal("node"),
  entry: plain,
  args: z.array(plain).max(DEVICE_SERVICE_FILES_MAX),
  env: z.record(envName, plain).optional(),
  // [path, size] in strictly ascending path order; the bytes follow in that order
  files: z
    .array(z.tuple([relative, fileSize]))
    .min(1)
    .max(DEVICE_SERVICE_FILES_MAX),
};
const ensureFrame = z.strictObject({
  call: callIdentity,
  spec: z.strictObject(specFields),
  upload: transferHandle.optional(),
});
export interface EnsureServiceFrame {
  call: DeviceCallIdentity;
  spec: {
    name: string;
    runtime: "node";
    entry: string;
    args: string[];
    env?: Record<string, string>;
    files: [string, number][];
  };
  upload?: string;
}
export function parseEnsureService(value: unknown): EnsureServiceFrame {
  checkFields(value, 0, { depth: 4, keys: 256, items: DEVICE_SERVICE_FILES_MAX });
  deviceJson(value, CODEC_CONTROL_BYTES);
  const { upload, spec, call } = codecValue(ensureFrame, value);
  return { call, ...checkedSpec(spec, upload) };
}

/** Path order, the size cap and the entry among the files; `env` only when present. */
function checkedSpec(
  spec: z.infer<z.ZodObject<typeof specFields>>,
  upload: string | undefined,
): Pick<EnsureServiceFrame, "spec" | "upload"> {
  let previous: string | undefined;
  let total = 0;
  for (const [path, size] of spec.files) {
    if (previous !== undefined && path <= previous) throw new IsolatedRpcError("invalid");
    previous = path;
    total += size;
  }
  if (total > DEVICE_SERVICE_FILES_MAX_BYTES || !spec.files.some(([path]) => path === spec.entry))
    throw new IsolatedRpcError("invalid");
  const { env, ...fields } = spec;
  return {
    spec: { ...fields, ...(env !== undefined && { env }) },
    ...(upload !== undefined && { upload }),
  };
}

// Host service methods of a person invocation (5.1e PR 4p): a conversation target call or an org
// UI action or query. The child names the person by the reference its handle maps to; the host
// substitutes its own original handle and runs the revision's ctx.deviceAccess with it.

const hostEnsureFrame = z.strictObject({
  at: personAt,
  spec: z.strictObject({ ...specFields, host: z.literal(true) }),
  upload: transferHandle.optional(),
});
export interface HostEnsureFrame {
  at: DevicePersonAt;
  spec: EnsureServiceFrame["spec"] & { host: true };
  upload?: string;
}
export function parseHostEnsure(value: unknown): HostEnsureFrame {
  checkFields(value, 0, { depth: 4, keys: 256, items: DEVICE_SERVICE_FILES_MAX });
  deviceJson(value, CODEC_CONTROL_BYTES);
  const { at, upload, spec } = codecValue(hostEnsureFrame, value);
  const { host: _host, ...rest } = spec;
  const checked = checkedSpec(rest, upload);
  return { at, ...checked, spec: { ...checked.spec, host: true } };
}

const hostRequestFrame = z.strictObject({
  at: personAt,
  service,
  timeoutMs: z.int().min(1).max(2_147_483_647),
  ifRunning: z.boolean().optional(),
  upload: transferHandle.optional(),
});
export function parseHostRequest(value: unknown): {
  at: DevicePersonAt;
  service: string;
  timeoutMs: number;
  ifRunning?: boolean;
  upload?: string;
} {
  checkFields(value, 0, { depth: 2, keys: 5, items: 0 });
  deviceJson(value, CODEC_CONTROL_BYTES);
  const { ifRunning, upload, ...rest } = codecValue(hostRequestFrame, value);
  return {
    ...rest,
    ...(ifRunning !== undefined && { ifRunning }),
    ...(upload !== undefined && { upload }),
  };
}

const personalDevicesFrame = z.strictObject({
  orgId: z.string().min(1).max(256),
  accountId: z.string().min(1).max(256),
});
export function parsePersonalDevicesRequest(value: unknown): z.infer<typeof personalDevicesFrame> {
  checkFields(value, 0, CALL_BOUNDS);
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(personalDevicesFrame, value);
}

/** The most personal devices one answer carries; a person has a handful. */
export const PERSONAL_DEVICES_MAX = 256;
const personalDevice = z.strictObject({
  deviceId: z.string().min(1).max(256),
  name: z.string().max(1024),
  online: z.boolean(),
  lastSeenAt: z.iso.datetime().nullable(),
  hostServices: z.boolean().nullable(),
  restartingHostServices: z.array(service).max(DEVICE_SERVICE_FILES_MAX),
  hostServiceStarts: z
    .array(
      z.strictObject({
        service,
        state: z.enum(["waiting", "denied", "running"]),
        version: z.string().min(1).max(256).nullable(),
        at: z.iso.datetime({ offset: true }),
      }),
    )
    .max(DEVICE_SERVICE_FILES_MAX),
});
const personalDevices = z.array(personalDevice).max(PERSONAL_DEVICES_MAX);

/** The host's `personalDevices` answer as it crosses: known fields only, bounded. */
export function parsePersonalDevices(
  value: unknown,
): Awaited<ReturnType<DeviceAccessCtx["personalDevices"]>> {
  return codecValue(personalDevices, value);
}

const absolute = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => v.startsWith("/") && !v.includes("\0"));
const serviceStatus = z.object({
  name: service,
  state: z.enum(["running", "stopped"]),
  startedAt: z
    .string()
    .refine((text) => Number.isFinite(new Date(text).getTime()))
    .nullable(),
  stateDir: absolute,
  codeDir: absolute.optional(),
  filesDigest: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .optional(),
});

/** The host's `ensureService` status as it crosses: known fields only, nothing undefined. */
export function parseServiceStatus(
  value: unknown,
): Awaited<ReturnType<DeviceAccessCtx["ensureService"]>> {
  const { codeDir, filesDigest, ...status } = codecValue(serviceStatus, value);
  return {
    ...status,
    ...(codeDir !== undefined && { codeDir }),
    ...(filesDigest !== undefined && { filesDigest }),
  };
}

const answerRef = z.strictObject({ response: transferHandle, size: messageSize.min(1) });
/** A `request` answer too large for one chunk: read back from `response`. */
export function parseAnswerRef(value: unknown): z.infer<typeof answerRef> {
  checkFields(value);
  return codecValue(answerRef, value);
}

// Route methods (5.1e PR 3b, routes design "Route scope and viewer snapshot"). A unary route
// invocation of an org embed caller with a conversation runs the viewer methods: the child sends
// the scope it believes in, the host refuses any field that differs from its own route caller's,
// and runs the backend with the host's scope and the route's viewer snapshot.

/** The route budget a device access call in a unary route works within (`performance.now()`). */
export const DEVICE_ACCESS_ROUTE_BUDGET_MS = 30_000;

export { HOST_SCOPE_TEXT };

/**
 * What every `ctx.deviceAccess` call refuses a run another member triggered with, or a viewer
 * scope outside its route: the same text in process and in an isolated child.
 */
export const DEVICE_ACCESS_NOT_OWNER_TEXT =
  "Browser tools only run for the conversation's owner on their own device.";

/**
 * A tool call context, not a viewer scope (`ctx.deviceAccess.request`'s `at`): the call's own
 * fields are there, where a scope names only the org, account and conversation.
 */
export function isToolCallShape(at: unknown): boolean {
  return (
    at !== null &&
    typeof at === "object" &&
    ("callId" in at || "signal" in at || "ownerAccountId" in at || "agentId" in at)
  );
}

const routeId = z.string().min(1).max(256);
const routeScopeFrame = z.strictObject({
  orgId: routeId,
  accountId: routeId,
  conversationId: routeId,
});
export type DeviceRouteScope = z.infer<typeof routeScopeFrame>;
const ROUTE_BOUNDS: FieldBounds = { depth: 2, keys: 6, items: 64 };

const routeFrames = {
  streamTicket: z.strictObject({ scope: routeScopeFrame, service }),
  addNetworkHosts: z.strictObject({
    scope: routeScopeFrame,
    hosts: z.array(z.string().min(1).max(253)).min(1).max(64),
  }),
  answerHandoff: z.strictObject({
    scope: routeScopeFrame,
    callId: routeId,
    handoffConversationId: routeId,
    done: z.boolean(),
  }),
  grantLoopbackPort: z.strictObject({
    scope: routeScopeFrame,
    service,
    port: z.int().min(1).max(65535),
  }),
  revokeLoopbackPort: z.strictObject({
    scope: routeScopeFrame,
    service,
    port: z.int().min(1).max(65535),
  }),
  loopbackPorts: z.strictObject({ scope: routeScopeFrame, service }),
  siteGrants: z.strictObject({ scope: routeScopeFrame, service }),
  revokeSiteGrant: z.strictObject({
    scope: routeScopeFrame,
    service,
    origin: z.string().min(1).max(300),
    action: z.enum(SITE_ACCESS_ACTIONS),
  }),
  request: z.strictObject({
    scope: routeScopeFrame,
    service,
    timeoutMs: z
      .int()
      .min(1)
      .max(2 ** 31 - 1),
  }),
} as const;
export type DeviceRouteMethod = keyof typeof routeFrames;
export const DEVICE_ROUTE_METHODS = Object.keys(routeFrames) as DeviceRouteMethod[];

export function parseRouteFrame<M extends DeviceRouteMethod>(
  method: M,
  value: unknown,
): z.infer<(typeof routeFrames)[M]> {
  checkFields(value, 0, ROUTE_BOUNDS);
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(routeFrames[method] as z.ZodType<unknown>, value) as z.infer<
    (typeof routeFrames)[M]
  >;
}

const ticket = z.strictObject({
  url: z.string().min(1).max(2048),
  expiresAt: z.string().refine((text) => {
    const date = new Date(text);
    return Number.isFinite(date.getTime()) && date.toISOString() === text;
  }),
});

export function parseStreamTicketResult(value: unknown): z.infer<typeof ticket> {
  checkFields(value);
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(ticket, value);
}

export function parseLoopbackGrantResult(
  value: unknown,
): Awaited<ReturnType<DeviceAccessCtx["grantLoopbackPort"]>> {
  checkFields(value);
  deviceJson(value, CODEC_CONTROL_BYTES);
  return codecValue(grant, value);
}

/**
 * The `ApiError` codes that cross the broker, per method, with their registered HTTP status
 * (routes design, "Errors that cross the broker"). Everything else, an allowlisted code of
 * another method included, collapses to `refused`. A unit test checks the statuses against
 * `ERROR_CODES`.
 */
export const DEVICE_ROUTE_API_ERRORS = {
  addNetworkHosts: { "device.network_not_allowed": 400 },
  answerHandoff: {
    "question.not_found": 404,
    "question.already_answered": 409,
    forbidden: 403,
    validation_failed: 400,
  },
} as const satisfies Partial<Record<DeviceRouteMethod, Record<string, number>>>;

/** The fixed message of each crossing `ApiError` code: never the backend's own text. */
export const DEVICE_ROUTE_API_MESSAGES: Record<string, string> = {
  "device.network_not_allowed":
    "Public network access cannot be changed from a conversation. Ask an administrator to review the network policy.",
  "question.not_found": "No pending question of this tool call in this conversation",
  "question.already_answered": "The question was already answered",
  forbidden: "Only the person who started the run can answer this question",
  validation_failed: "The answer is not valid for this question",
};

/** An allowlisted `ApiError` as a result value. */
export interface DeviceRouteApiFailure {
  kind: "api";
  code: string;
  status: number;
}

/** The allowlisted code and status of `method`, or undefined (the error is refused). */
export function routeApiFailure(
  method: DeviceRouteMethod,
  code: unknown,
): DeviceRouteApiFailure | undefined {
  const allowed = (DEVICE_ROUTE_API_ERRORS as Partial<Record<string, Record<string, number>>>)[
    method
  ];
  if (typeof code !== "string" || !allowed || !Object.hasOwn(allowed, code)) return undefined;
  return { kind: "api", code, status: allowed[code] as number };
}

/** An `Error` named `ApiError`, as the child rethrows an allowlisted failure of `method`. */
export function routeApiError(method: DeviceRouteMethod, value: unknown): Error {
  if (value === null || typeof value !== "object" || types.isProxy(value))
    throw new IsolatedRpcError("invalid");
  const { kind, code, status, ...rest } = value as Record<string, unknown>;
  const known = routeApiFailure(method, code);
  if (kind !== "api" || Object.keys(rest).length > 0 || !known || known.status !== status)
    throw new IsolatedRpcError("invalid");
  const error = new Error(DEVICE_ROUTE_API_MESSAGES[known.code]) as Error & {
    code: string;
    status: number;
  };
  error.name = "ApiError";
  error.code = known.code;
  error.status = known.status;
  return error;
}

/** {@link deviceAccessReplyValue} for a route method: an allowlisted `ApiError` too. */
export function deviceRouteReplyValue(method: DeviceRouteMethod, reply: unknown): unknown {
  if (
    reply !== null &&
    typeof reply === "object" &&
    !types.isProxy(reply) &&
    (reply as { ok?: unknown }).ok === false &&
    Object.keys(reply).length === 2 &&
    ((reply as { error?: unknown }).error as { kind?: unknown } | null)?.kind === "api"
  )
    throw routeApiError(method, (reply as { error: unknown }).error);
  return deviceAccessReplyValue(reply);
}
