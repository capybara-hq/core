import {
  DeviceAccessError,
  type DeviceAccessScope,
  type DeviceServiceSpec,
  type DeviceServiceStatus,
  type Logger,
  type LoopbackGrantView,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import {
  DEVICE_ACCESS_NOT_OWNER_TEXT,
  isToolCallShape,
} from "../../extensions/isolated/codecs/device-access.js";
import { isDatabasePort, type LoopbackGrantRow } from "../../sandbox/loopback-grants.js";
import { mapSandboxError } from "../../tools/builtins/sandbox/common.js";
import type { DeviceAccessCaller } from "./types.js";

/** Maps the device resolution's API errors to the extension's refusal codes. */
export function refusal(e: unknown, log: Pick<Logger, "warn">): unknown {
  if (e instanceof ApiError) {
    if (e.code === "device.not_found" || e.code === "sandbox.unavailable")
      return new DeviceAccessError("no_device", e.message, { cause: e });
    if (e.code === "device.unavailable")
      return new DeviceAccessError("provider_unavailable", e.message, { cause: e });
  }
  // every other device or provider failure as the sandbox tools say it (the provider cannot be
  // reached, the machine is offline or outdated, the outcome is unknown, ...): an actionable
  // ToolError the extension passes on, never its own guess
  return mapSandboxError(e, log);
}

/**
 * The launch as it runs: `env K=V … node <codeDir ?? stateDir>/<entry> <args…>` (no `env` without
 * env): the entry runs from the service's code directory when the provider keeps code apart.
 */
export function launchArgv(spec: DeviceServiceSpec, status: DeviceServiceStatus): string[] {
  const env = Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${v}`);
  return [
    ...(env.length > 0 ? ["env", ...env] : []),
    "node",
    launchEntry(spec, status),
    ...spec.args,
  ];
}

/** The absolute entry a launch runs: `<codeDir ?? stateDir>/<entry>`. */
export function launchEntry(spec: DeviceServiceSpec, status: DeviceServiceStatus): string {
  const dir = status.codeDir ?? status.stateDir;
  return `${dir.replace(/\/+$/, "")}/${spec.entry}`;
}

/** A grant record as the extension sees it. */
export function viewOf(row: LoopbackGrantRow): LoopbackGrantView {
  return {
    port: row.port,
    source: row.source,
    expiresAt: row.expiresAt,
    database: isDatabasePort(row.port),
  };
}

/**
 * The declared service a report came from: `named` when the caller declares it, the caller's only
 * service when it names none, else null.
 */
export function reportedService(
  caller: DeviceAccessCaller,
  named: string | undefined,
): string | null {
  // host services have no sandbox network: never a loopback grant's service
  const sandboxed = caller.services.filter((s) => !(caller.hostServices ?? []).includes(s));
  if (named !== undefined) return sandboxed.includes(named) ? named : null;
  return sandboxed.length === 1 ? (sandboxed[0] as string) : null;
}

/** A provider's status under the extension's own service name (the provider names the id). */
export function asNamed(status: DeviceServiceStatus, name: string): DeviceServiceStatus {
  return { ...status, name };
}

export function assertDeclared(caller: DeviceAccessCaller, service: string): void {
  // a host service is reached only through the host methods and their admission
  if ((caller.hostServices ?? []).includes(service))
    throw new DeviceAccessError(
      "host_not_declared",
      `The device service ${JSON.stringify(service)} is a host service of ${caller.extension}: use ensureHostService, hostRequest and stopHostService.`,
    );
  if (!caller.services.includes(service))
    throw new DeviceAccessError(
      "service_not_declared",
      `The device service ${JSON.stringify(service)} is not declared in permissions.deviceAccess.services of ${caller.extension}.`,
    );
}

/** What the ordinary service path refuses a host spec with. */
export function hostSpecRefused(name: string): DeviceAccessError {
  return new DeviceAccessError(
    "host_not_declared",
    `The device service spec ${JSON.stringify(name)} sets host: a host service starts only through ensureHostService.`,
  );
}

export function assertSiteAccessCaller(caller: DeviceAccessCaller, service: string): void {
  if (caller.siteAccess !== true || caller.superseded?.()) {
    throw new DeviceAccessError(
      "site_access_not_declared",
      "This extension does not have an active site access permission.",
    );
  }
  assertDeclared(caller, service);
}

/** A tool call context, not a viewer scope (`isToolCallShape`). */
export function isToolCall(at: ToolCallContext | DeviceAccessScope): at is ToolCallContext {
  return isToolCallShape(at);
}

export function assertCallOwner(call: ToolCallContext): void {
  if (call.ownerAccountId === undefined || call.accountId !== call.ownerAccountId)
    throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
}

/** Whether `sessionId` is an active, unrevoked, unexpired session of active account `accountId`. */
export async function liveViewer(
  db: KernelSchemaDb,
  sessionId: string,
  accountId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom("sessions")
    .innerJoin("accounts", "accounts.id", "sessions.account_id")
    .select("sessions.id")
    .where("sessions.id", "=", sessionId)
    .where("sessions.account_id", "=", accountId)
    .where("accounts.status", "=", "active")
    .where("sessions.revoked_at", "is", null)
    .where("sessions.expires_at", ">", sql<Date>`now()`)
    .executeTakeFirst();
  return row !== undefined;
}
