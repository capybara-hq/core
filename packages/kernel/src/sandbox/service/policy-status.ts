import {
  DeviceAccessError,
  type DeviceProvider,
  type OperationRules,
  type SandboxHandle,
  type SandboxLimits,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { deviceUnavailable } from "../../devices/access.js";
import { deviceNotFound } from "../../devices/errors.js";
import type { ApiError } from "../../errors.js";
import { readSandboxLimitOverride } from "../../identity/settings.js";
import { effectiveSandboxLimits } from "../../orgs/settings.service.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import type { DeviceSandbox, HostGrantCeiling } from "../device-sandbox.js";
import type { DeviceCallScope } from "../isolated-device-seam.js";
import {
  type DeviceLimits,
  type DeviceNetwork,
  type EffectiveDevicePolicy,
  networkGeneration,
  readInstanceLimits,
  sameAppliedCoverage,
} from "../modes.js";
import { baselineRules } from "../operation-rules.js";
import type { DeviceProviderEntry } from "../providers.js";
import type { SandboxUseContext } from "../use-context.js";
import {
  bareHandle,
  deviceEngineUnauthorized,
  instanceLimitsState,
  isInstance,
} from "./helpers.js";
import type { DeviceLimitsState, Instance, Row, SandboxHost } from "./types.js";

/**
 * Whether the device of `orgId` can be used now: its provider is loaded and on in the org
 * (`DeviceProviderSelection.isOnInOrg`). A missing device, one of another org or one without
 * a provider is not.
 */
export async function availableFor(
  host: SandboxHost,
  deviceId: string,
  orgId: string,
): Promise<boolean> {
  const provider = await deviceProvider(host, deviceId, orgId);
  return provider != null && (await host.selection.isOnInOrg(orgId, provider));
}

/**
 * Whether the provider the device is bound to is loaded here, whatever
 * its org says: for lifecycle work that goes on while the org has the provider off (owed
 * revocations, cleanup).
 */
export async function providerLoaded(host: SandboxHost, deviceId: string): Promise<boolean> {
  return (await host.providerOf(deviceId)) !== undefined;
}

/**
 * The device's `devices.provider` (null: none recorded; undefined: no such device, or one of
 * another org with `orgId`).
 */
export async function deviceProvider(
  host: SandboxHost,
  deviceId: string,
  orgId?: string,
): Promise<string | null | undefined> {
  const row = await host.db
    .selectFrom("devices")
    .select("provider")
    .where("id", "=", deviceId)
    .$if(orgId !== undefined, (q) => q.where("org_id", "=", orgId as string))
    .executeTakeFirst();
  return row === undefined ? undefined : row.provider;
}

/**
 * The loaded provider the device is bound to (no org check: lifecycle work and reads that
 * need no use); undefined when the device is missing, has none or its provider is not loaded.
 */
export async function providerOf(
  host: SandboxHost,
  deviceId: string,
  orgId?: string,
): Promise<DeviceProviderEntry | undefined> {
  return host.providers.forDevice((await deviceProvider(host, deviceId, orgId)) ?? null);
}

/**
 * The provider a use of the device of `orgId` runs on: loaded and on in the org, else
 * `device.unavailable` (503, files kept); a missing device or one of another org is
 * `device.not_found`.
 */
export async function requireProvider(
  host: SandboxHost,
  deviceId: string,
  orgId: string,
): Promise<DeviceProviderEntry> {
  const row = await host.db
    .selectFrom("devices")
    .select(["provider", "engine_unauthorized_at"])
    .where("id", "=", deviceId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (row === undefined) throw deviceNotFound();
  // The cloud key that created it was retired as dead: no use or create can succeed again.
  if (row.engine_unauthorized_at !== null) throw deviceEngineUnauthorized();
  const provider = row.provider;
  const p = host.providers.forDevice(provider);
  if (!p || !(await host.selection.isOnInOrg(orgId, p.plugin))) throw deviceUnavailable(provider);
  return p;
}

/**
 * The entry a lease point calls the provider through: bound to its lease and authority, passed
 * explicitly (an isolated device point refuses any call made without one).
 */
export function bindProvider(
  host: SandboxHost,
  p: DeviceProviderEntry,
  scope: DeviceCallScope,
): DeviceProviderEntry {
  return host.providers.bound ? host.providers.bound(p, scope) : p;
}

/**
 * The loaded provider for lifecycle work on the device (no org check: cleanup and maintenance
 * go on while its org has the provider off), else `device.unavailable`; a missing device is
 * `device.not_found`.
 */
export async function loadedFor(host: SandboxHost, deviceId: string): Promise<DeviceProviderEntry> {
  const provider = await deviceProvider(host, deviceId);
  if (provider === undefined) throw deviceNotFound();
  const p = host.providers.forDevice(provider);
  if (!p) throw deviceUnavailable(provider);
  return p;
}

/** The device's per-call host grant ceiling (`PermissionFacts.readDevice`). */
export async function hostGrantCeiling(
  host: SandboxHost,
  device: { orgId: string; deviceId: string },
): Promise<HostGrantCeiling> {
  return (await host.facts.readDevice(device.orgId, device.deviceId)).hostCeiling;
}

/**
 * The device's effective sandbox limits (spec §8.4; auto mode spec §4.2), the same for every
 * provider.
 */
export async function deviceLimits(
  host: SandboxHost,
  device: { orgId: string; deviceId?: string },
  opts: { policy?: EffectiveDevicePolicy } = {},
): Promise<DeviceLimits> {
  const cfg = host.config.get().sandbox;
  const [policy, override] = await Promise.all([
    opts.policy ?? host.devicePolicy(device),
    readSandboxLimitOverride(host.db.db, device.orgId),
  ]);
  return effectiveSandboxLimits(
    {
      cpu: cfg.limits.cpu,
      memoryMb: cfg.limits.memoryMb,
      diskMb: cfg.limits.diskMb,
      maxCommandSeconds: cfg.limits.maxCommandSeconds,
      mode: policy.mode,
      network: { kind: policy.network.kind, hosts: [...policy.network.hosts] },
    },
    override,
  );
}

/** Standing grants use the same public policy as a new ownerless instance. */
export async function ceilingLimits(
  host: SandboxHost,
  orgId: string,
): Promise<SandboxLimits & { network: DeviceNetwork }> {
  const [ceiling, override] = await Promise.all([
    host.facts.orgHostGrantCeiling(orgId),
    readSandboxLimitOverride(host.db.db, orgId),
  ]);
  const cfg = host.config.get().sandbox;
  return effectiveSandboxLimits(
    {
      cpu: cfg.limits.cpu,
      memoryMb: cfg.limits.memoryMb,
      diskMb: cfg.limits.diskMb,
      maxCommandSeconds: cfg.limits.maxCommandSeconds,
      network:
        ceiling.kind === "any"
          ? { kind: "open-public" as const, hosts: [] }
          : { kind: "allowlist" as const, hosts: [...ceiling.hosts] },
    },
    override,
  );
}

/** Public host refusals and effective coverage from the same device snapshot. */
export async function hostRefusal(
  host: SandboxHost,
  device: { orgId: string; deviceId: string },
): Promise<{
  refusal: (host: string) => string | null;
  box: DeviceSandbox;
}> {
  const { refusal, box } = await host.facts.deviceSandboxFacts(device.orgId, device.deviceId);
  return { refusal, box };
}

/** The limits state of a device's instance for its page, read without a lease. */
export async function limitsState(
  host: SandboxHost,
  device: { orgId: string; deviceId: string },
  opts: { policy?: EffectiveDevicePolicy } = {},
): Promise<DeviceLimitsState> {
  const [policy, row, p] = await Promise.all([
    opts.policy ?? host.devicePolicy(device),
    host.db
      .selectFrom("device_instances")
      .select(["provider", "status", "handle", "fs_status", "instance_limits", "generation"])
      .where("device_id", "=", device.deviceId)
      .where("org_id", "=", device.orgId)
      .executeTakeFirst(),
    host.providerOf(device.deviceId, device.orgId),
  ]);
  return instanceLimitsState(policy, p && row?.provider === p.plugin ? row : undefined);
}

/** Run inside final admission, under the authority lock. An old holder may never
 * publish a freshly read policy under the token of a different publication. */
export async function verifiedNetwork(
  host: SandboxHost,
  orgId: string,
  deviceId: string,
  h: SandboxHandle,
): Promise<DeviceNetwork> {
  const subject = { orgId, deviceId };
  const row = await host.db
    .selectFrom("device_instances as i")
    .innerJoin("devices as d", "d.id", "i.device_id")
    .selectAll("i")
    .where("i.device_id", "=", deviceId)
    .where("i.org_id", "=", orgId)
    .where("d.org_id", "=", orgId)
    .whereRef("i.provider", "=", "d.provider")
    .where("d.deleted_at", "is", null)
    .executeTakeFirst();
  const token = h.networkFence?.token;
  if (
    row?.status === "running" &&
    row.handle &&
    row.fs_status !== "lost" &&
    token !== undefined &&
    token === networkGeneration(row) &&
    canonicalJson(bareHandle(row.handle)) === canonicalJson(bareHandle(h))
  ) {
    const rec = readInstanceLimits(row.instance_limits);
    const policy = await host.devicePolicy(subject);
    if (rec.applied && !rec.pending && !rec.unapplied && sameAppliedCoverage(rec.applied, policy)) {
      const provider = host.providers.forDevice(row.provider);
      if (provider) {
        baselineRules(provider.impl.declarations, rec.applied.network);
        return rec.applied.network;
      }
    }
  }
  throw new DeviceAccessError(
    "not_running",
    "Device network authority changed. Retry with the current settings.",
  );
}

/** The held handle identifies the publication. Resolve it again inside admission,
 * before recording the intent. Native reads carry the same baseline as commands. */
export function verifyPublication(
  host: SandboxHost,
  ctx: { orgId: string; deviceId: string },
  h: SandboxHandle,
  provider: Pick<DeviceProvider, "declarations">,
) {
  return async (rules: OperationRules): Promise<OperationRules> => {
    const network = await host.verifiedNetwork(ctx.orgId, ctx.deviceId, h);
    const baseline = baselineRules(provider.declarations, network);
    if ((baseline.writeRoots === "instance") !== (rules.writeRoots === "instance"))
      throw new SandboxScopeDeniedError(
        "Device provider changed. Retry with the current settings.",
      );
    return provider.declarations.owner ? rules : baseline;
  };
}

/**
 * The device's instance state as shown to people (read only, no lease): `running` /
 * `suspended` and the last use.
 */
export async function status(
  host: SandboxHost,
  orgId: string,
  deviceId: string,
): Promise<{ status: "running" | "suspended"; lastUsedAt: Date } | null> {
  const row = await host.db
    .selectFrom("device_instances")
    .select(["status", "last_used_at"])
    .where("device_id", "=", deviceId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  if (!row || (row.status !== "running" && row.status !== "suspended")) return null;
  return { status: row.status, lastUsedAt: row.last_used_at };
}

/**
 * The instance the device records now (its `created_at`), while it has one that runs or is
 * suspended; null otherwise.
 */
export async function currentInstance(
  host: SandboxHost,
  deviceId: string,
): Promise<{ createdAt: Date; provider: string | null } | null> {
  // org-filter: deviceId is the device its caller already resolved in its org (the tool's bound
  // device); the instance row is keyed by its device
  const row = await host.db
    .selectFrom("device_instances")
    .select(["status", "handle", "created_at", "provider"])
    .where("device_id", "=", deviceId)
    .executeTakeFirst();
  if (!row || row.handle === null) return null;
  if (row.status !== "running" && row.status !== "suspended") return null;
  return { createdAt: row.created_at, provider: row.provider };
}

/**
 * The limits a device's instance must run with for this use (auto mode spec §4.2), read fresh,
 * the same for every provider.
 */
export async function wantedLimits(
  host: SandboxHost,
  ctx: SandboxUseContext,
): Promise<DeviceLimits> {
  return await host.deviceLimits(ctx);
}

export async function readRow(
  host: SandboxHost,
  ctx: { orgId: string; deviceId: string },
): Promise<Row | undefined> {
  // org-filter: reads org_id and throws foreign below: a filter would turn another org's device
  // into a missing one
  const row = await host.db
    .selectFrom("device_instances")
    .selectAll()
    .where("device_id", "=", ctx.deviceId)
    .executeTakeFirst();
  if (row && row.org_id !== ctx.orgId) throw foreign(ctx);
  return row;
}

/** The instance row belongs to another org: reported as not found, so ids cannot be probed. */
export function foreign(_ctx: { orgId: string; deviceId: string }): ApiError {
  return deviceNotFound();
}

/**
 * Recorded running with the device's provider on files not lost (lost ones go through the
 * exclusive path, which refuses them), and not the instance found gone.
 */
export function usable(
  row: Row | undefined,
  p: DeviceProviderEntry,
  gone: Instance | null,
): row is Row & { handle: SandboxHandle } {
  return (
    row !== undefined &&
    row.status === "running" &&
    row.fs_status !== "lost" &&
    row.provider === p.plugin &&
    row.handle !== null &&
    !isInstance(row, gone)
  );
}
