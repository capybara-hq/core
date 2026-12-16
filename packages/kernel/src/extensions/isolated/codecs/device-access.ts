import { types } from "node:util";
import {
  DEVICE_SERVICE_NAME_RE,
  type DeviceAccessCtx,
  DeviceAccessError,
  LOOPBACK_DATABASE_PORTS,
  LOOPBACK_MAX_PORTS_PER_SERVICE,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { IsolatedRpcError } from "../rpc-frame.js";
import { deviceJson } from "./device-controls.js";
import { parseDeviceError } from "./device-provider-errors.js";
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
function checkFields(value: unknown, depth = 0): void {
  if (value === null || typeof value !== "object") return;
  if (depth > 1 || types.isProxy(value)) throw new IsolatedRpcError("invalid");
  const array = Array.isArray(value);
  if (array && value.length > LOOPBACK_MAX_PORTS_PER_SERVICE) throw new IsolatedRpcError("invalid");
  const keys = Reflect.ownKeys(value);
  if (array ? keys.length !== value.length + 1 : keys.length > 4)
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
    checkFields(field.value, depth + 1);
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
