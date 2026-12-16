import { OPERATION_RULES_MAX_ALLOWLIST, type SandboxLimits } from "@capybara-hq/plugin-sdk";
import type { KernelConfig } from "../config/schema.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { PlatformNetworkHostsSchema } from "../orgs/device-network-setting.js";
import type { DeviceNetworkSetting, OrgSettings } from "../orgs/settings.service.js";
import {
  type OutsideSandboxPermission as FullAccessPermission,
  readDeviceSandboxSettings,
} from "./device-sandbox-settings.js";
import { coversHost, type PublicNetwork, sameCoverage, within } from "./public-network.js";

/**
 * Device modes (auto mode spec §4.1–§4.3): who may choose auto mode, and the network each mode
 * gets. One pure function, {@link effectiveDevicePolicy}, combines the platform's switch
 * (`devices.outsideSandbox`), the org's (`outsideSandbox`, `deviceNetwork`) and the device's
 * mode. A device with no chosen mode follows the platform and the org.
 * It is a ceiling only: no device-chosen default mode selects how an operation runs (permission
 * runtime cutover 8.6); the conversation's permission profile does, within this ceiling.
 */

/**
 * The kernel-internal tier of a device (not `DeviceMode`, the program's os | docker run mode). It
 * is no longer a mode the person picks or the model runs at (approval-only profiles design: every
 * profile is sandboxed): `auto` only records that the platform, the org and a local owner allow
 * running outside the sandbox. It survives as the instance-limits tier (recorded with a cloud
 * instance's applied limits, so a changed tier updates or recreates it), the working root's reach
 * and the legacy `device_paths` text; the device sandbox (`device-sandbox.ts`) decides scope.
 */
export type SandboxMode = "auto" | "sandbox";

/** A device network: any public address (cloud only), or an allowlist. */
export type NetworkKind = "open-public" | "allowlist";

/** A device network with its hosts (`open-public` carries none). */
export interface DeviceNetwork {
  kind: NetworkKind;
  hosts: string[];
}

/**
 * What the policy reads of the platform: the effective Full switch (`readDevicesFullAccess`:
 * the startup config over the admin console's choice) and the `sandbox.limits` network fields.
 */
export interface DeploymentDevicePolicy {
  fullAccess: FullAccessPermission;
  limits: NetworkLimits;
}

/**
 * The platform's network fields (`sandbox.limits`): the kill switch, the allowlist and whether
 * organizations may go beyond it (org egress ceiling spec §D2).
 */
export type NetworkLimits = Pick<
  KernelConfig["sandbox"]["limits"],
  "egress" | "allowHosts" | "orgHosts"
>;

export { coversHost } from "./public-network.js";

/**
 * Whether `host` is beyond the platform's ceiling: `sandbox.limits.orgHosts` is `within` and no
 * entry of `sandbox.limits.allowHosts` covers it (a wildcard host is covered by a wider wildcard).
 * Only a super admin can allow such a host.
 */
export function orgHostOutsideCeiling(limits: NetworkLimits, host: string): boolean {
  if (limits.orgHosts !== "within") return false;
  const h = host.toLowerCase();
  return !limits.allowHosts.some((p) => coversHost(p.toLowerCase(), h));
}

/**
 * The org's effective allowlist (org egress ceiling spec §D1): empty under the kill switch; else
 * the org's extras (only those inside the ceiling under `within`) on top of the platform's list
 * minus the org's exclusions, or the extras alone when the org's base is `none`. The one place
 * that combines the platform's hosts with the org's.
 */
export function orgEffectiveHosts(
  limits: NetworkLimits,
  org: DeviceNetworkSetting | undefined,
): string[] {
  if (limits.egress === "none") return [];
  const extra = (org?.extraHosts ?? []).filter((h) => !orgHostOutsideCeiling(limits, h));
  if (org?.base === "none") return [...new Set(extra)];
  const excluded = new Set(org?.excludedHosts ?? []);
  return [...new Set([...limits.allowHosts.filter((h) => !excluded.has(h)), ...extra])];
}

/**
 * The org's cloud network in sandbox mode (spec §D2): the allowlist under the kill switch or the
 * platform ceiling (`orgHosts: within`), else the org's mode (open by default).
 */
export function orgCloudMode(
  limits: NetworkLimits,
  org: DeviceNetworkSetting | undefined,
): "open" | "allowlist" {
  if (limits.egress === "none" || limits.orgHosts === "within") return "allowlist";
  return org?.ceiling === "allowlist" || org?.default === "allowlist" ? "allowlist" : "open";
}

/**
 * The platform side of the policy, read live: the effective auto-mode switch and the
 * `sandbox.limits` network fields (in the caller's transaction when there is one).
 */
export async function readDeploymentDevicePolicy(
  db: KernelSchemaDb,
  config: Pick<KernelConfigService, "get" | "fieldSource">,
): Promise<DeploymentDevicePolicy> {
  const settings = await readDeviceSandboxSettings(db, config);
  return { fullAccess: settings.outsideSandbox, limits: config.get().sandbox.limits };
}

/** The org settings the policy reads. */
export type OrgDeviceSettings = Pick<OrgSettings, "outsideSandbox" | "deviceNetwork">;

/** The effective device policy of one device (or of a new device, with no choice of its own). */
export interface EffectiveDevicePolicy {
  /** min(the device's owner ceiling, {@link allowedMode}); `auto` unless that ceiling is sandbox. */
  mode: SandboxMode;
  /** `auto` only when the platform's and the org's `fullAccess` both allow it. */
  allowedMode: SandboxMode;
  /** The cloud network (auto mode's open network, the org's allowlist, or the kill switch). */
  network: DeviceNetwork;
}

/** The mode the platform and the org allow: `auto` only when neither turns it off. */
export function allowedDeviceMode(
  platform: FullAccessPermission,
  org: OrgDeviceSettings["outsideSandbox"],
): SandboxMode {
  return platform === "allowed" && org !== "off" ? "auto" : "sandbox";
}

/** The org's allowlist (the hosts a local device in sandbox mode may reach): {@link orgEffectiveHosts}. */
export function orgAllowedDomains(
  deployment: DeploymentDevicePolicy,
  org: OrgDeviceSettings,
): string[] {
  return orgEffectiveHosts(deployment.limits, org.deviceNetwork);
}

/**
 * The cloud network (auto mode spec §4.3): `open-public` in auto mode; in sandbox mode the org's
 * cloud network ({@link orgCloudMode}). `sandbox.limits.egress: none` forces an empty allowlist
 * (the platform kill switch, R20).
 */
export function deviceNetwork(
  deployment: DeploymentDevicePolicy,
  org: OrgDeviceSettings,
  mode: SandboxMode,
): DeviceNetwork {
  if (deployment.limits.egress === "none") return { kind: "allowlist", hosts: [] };
  // auto mode is the open public network (private ranges closed) whatever the org says; only
  // sandbox mode applies `deviceNetwork`
  if (mode === "auto") return { kind: "open-public", hosts: [] };
  if (orgCloudMode(deployment.limits, org.deviceNetwork) === "open") {
    return { kind: "open-public", hosts: [] };
  }
  return { kind: "allowlist", hosts: orgAllowedDomains(deployment, org) };
}

/** Resolve the device's chosen mode under the platform and org ceilings, then its network. */
export function effectiveDevicePolicy(
  deployment: DeploymentDevicePolicy,
  org: OrgDeviceSettings,
  deviceMode: SandboxMode | null,
): EffectiveDevicePolicy {
  const allowedMode = allowedDeviceMode(deployment.fullAccess, org.outsideSandbox);
  const mode: SandboxMode = allowedMode === "sandbox" ? "sandbox" : (deviceMode ?? "auto");
  return {
    mode,
    allowedMode,
    network: deviceNetwork(deployment, org, mode),
  };
}

/** A network with its hosts lowercased, sorted and deduplicated (`open-public` carries none). */
export const normalizeNetwork = (n: DeviceNetwork): DeviceNetwork =>
  n.kind === "open-public"
    ? { kind: "open-public", hosts: [] }
    : { kind: "allowlist", hosts: [...new Set(n.hosts.map((h) => h.toLowerCase()))].sort() };

/** Keep the effective network with the kernel's policy and pass it separately in rules. */
export interface DeviceLimits extends SandboxLimits {
  network: DeviceNetwork;
  mode: SandboxMode;
}

/** Only resource limits are sent to the provider. */
export function providerLimits({
  cpu,
  memoryMb,
  diskMb,
  maxCommandSeconds,
}: DeviceLimits): SandboxLimits {
  return { cpu, memoryMb, diskMb, maxCommandSeconds };
}

/**
 * What the kernel records of a cloud instance's limits (auto mode spec §4.2). The kind of its
 * network decides whether a running instance must change, and so do its hosts: a host the
 * instance's list allows that the desired list does not ({@link appliedWider}, applied at once) or
 * a desired host the instance's list does not cover ({@link appliedLacksHost}, a host added to the
 * device's or the org's list, applied per the provider's `limitsApplyAt`: at the next use, or
 * after a file reset). Resources reach instances created afterwards. `mode` is recorded but never
 * decides a change ({@link sameApplied}, {@link appliedWider}):
 * a cloud device has no outside of its sandbox and the mode never reaches a provider
 * ({@link providerLimits}), so a mode that follows the platform's or org's outside-sandbox setting
 * must not update every cloud instance when that setting is toggled (Docker would recreate it
 * without its egress proxy; approval-only profiles design).
 */
export interface AppliedLimits {
  mode: SandboxMode;
  network: DeviceNetwork;
}

/** The {@link AppliedLimits} of `limits`. */
export const appliedOf = (limits: {
  mode: SandboxMode;
  network: DeviceNetwork;
}): AppliedLimits => ({
  mode: limits.mode,
  network: { kind: limits.network.kind, hosts: [...limits.network.hosts] },
});

/** Whether `a` and `b` are the same network kind (null, unknown, is never the same; no mode). */
export const sameApplied = (a: AppliedLimits | null | undefined, b: AppliedLimits): boolean =>
  a != null && a.network.kind === b.network.kind;

const coverage = (network: DeviceNetwork): PublicNetwork => ({
  mode: network.kind === "open-public" ? "open" : "allowlist",
  hosts: network.hosts,
});

/** Compare validated coverage without replacing the installed list with the policy target. */
export function sameAppliedCoverage(
  a: AppliedLimits | null | undefined,
  b: AppliedLimits,
): boolean {
  const installed = appliedFrom(a, "installed");
  const target = appliedFrom(b, "target");
  return (
    installed !== null &&
    target !== null &&
    sameApplied(installed, target) &&
    sameCoverage(coverage(installed.network), coverage(target.network))
  );
}

/**
 * Whether applied limits `a` are more permissive than desired limits `b` in its network (spec
 * §124): open public addresses where `b` is an allowlist, or an allowlisted host `b`'s allowlist
 * does not cover. Narrower or equal is false; unknown (null) is false here (callers treat unknown
 * separately). The mode is not a dimension ({@link AppliedLimits}).
 */
export function appliedWider(a: AppliedLimits | null | undefined, b: AppliedLimits): boolean {
  return a != null && !within(coverage(a.network), coverage(b.network));
}

/**
 * Whether desired limits `b` allow a host that applied limits `a` do not cover, both allowlists
 * (device-provider spec §6.3): a host added to the device's own list, or to the org's or the
 * platform's, which the instance gets at its next use (or, with limits fixed at its file system,
 * after a file reset). Unknown (null) is false here, as for {@link appliedWider}; a change of kind
 * is {@link sameApplied}'s. The mode is not a dimension ({@link AppliedLimits}).
 */
export function appliedLacksHost(a: AppliedLimits | null | undefined, b: AppliedLimits): boolean {
  if (a == null || a.network.kind !== "allowlist" || b.network.kind !== "allowlist") return false;
  return !within(coverage(b.network), coverage(a.network));
}

/**
 * Whether the network a provider reports its instance enforces (`installed`, from
 * `DeviceProvider.appliedNetwork`) may allow more than the kernel's record `recorded` (issue
 * #766): the open public network over an allowlist, or a host no recorded entry covers (hosts
 * compare lowercased). An unknown record (null) compares with `target`. Anything that is not a
 * network the kernel can read (null: the provider cannot tell; a malformed answer) counts as wider:
 * the remedy only applies the desired limits again, so failing closed never widens. Equal or
 * narrower is false. The mode is not a dimension ({@link AppliedLimits}).
 */
export function installedWider(
  installed: unknown,
  recorded: AppliedLimits | null,
  target: AppliedLimits,
): boolean {
  const against = recorded ?? target;
  if (typeof installed !== "object" || installed === null) return true;
  const { kind, hosts } = installed as { kind?: unknown; hosts?: unknown };
  if (kind === "open-public")
    return !Array.isArray(hosts) || hosts.length !== 0 || against.network.kind !== "open-public";
  if (kind !== "allowlist" || !Array.isArray(hosts)) return true;
  if (!hosts.every((h): h is string => typeof h === "string")) return true;
  const network = installedNetwork({ kind, hosts: hosts.map((h) => h.toLowerCase()) });
  if (!network) return true;
  return appliedWider({ mode: against.mode, network }, against);
}

const isMode = (v: unknown): v is SandboxMode => v === "auto" || v === "sandbox";

/** The wire limit constrains an installation, never the target awaiting reconciliation. */
export function installedNetwork(value: unknown): DeviceNetwork | null {
  return readNetwork(value, "installed");
}

function readNetwork(value: unknown, source: "installed" | "target"): DeviceNetwork | null {
  if (typeof value !== "object" || value === null) return null;
  const net = value as Record<string, unknown>;
  if (net.kind !== "open-public" && net.kind !== "allowlist") return null;
  if (
    source === "installed" &&
    Array.isArray(net.hosts) &&
    net.hosts.length > OPERATION_RULES_MAX_ALLOWLIST
  )
    return null;
  const hosts = PlatformNetworkHostsSchema.safeParse(net.hosts);
  if (!hosts.success || (net.kind === "open-public" && hosts.data.length)) return null;
  return { kind: net.kind, hosts: hosts.data };
}

function appliedFrom(v: unknown, source: "installed" | "target"): AppliedLimits | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!isMode(o.mode)) return null;
  const network = readNetwork(o.network, source);
  return network ? { mode: o.mode, network } : null;
}

/** Even an unreadable pending target may have reached the provider. */
export function hasPendingLimits(v: unknown): boolean {
  return typeof v === "object" && v !== null && Object.hasOwn(v, "pending");
}

/**
 * `device_instances.instance_limits` installation evidence: `applied` is what the instance runs with
 * (null: unknown, e.g. an instance made before auto mode recorded tiers, which differs from every
 * effective value); `unapplied` is a newer value the provider could not apply without a file
 * reset; `pending` is the target of an `update` the kernel sent and never heard back from (device
 * update fencing design §7.2): the instance enforces `applied`, or `pending` if that update landed,
 * so the next exclusive use applies the desired limits again.
 */
export function readInstanceLimits(v: unknown): {
  applied: AppliedLimits | null;
  unapplied: AppliedLimits | null;
  pending: AppliedLimits | null;
} {
  if (typeof v !== "object" || v === null) return { applied: null, unapplied: null, pending: null };
  const raw = v as Record<string, unknown>;
  const pending = appliedFrom(raw.pending, "target");
  const unapplied = appliedFrom(raw.unapplied, "target");
  const damaged =
    (hasPendingLimits(v) && !pending) || (Object.hasOwn(v, "unapplied") && !unapplied);
  return { applied: damaged ? null : appliedFrom(v, "installed"), unapplied, pending };
}

/** The JSON written to `device_instances.instance_limits`. */
export function instanceLimitsJson(
  applied: AppliedLimits | null,
  unapplied?: AppliedLimits,
  pending?: AppliedLimits,
  networkGeneration?: number,
): string | null {
  if (applied === null && unapplied === undefined && pending === undefined) return null;
  return JSON.stringify({
    ...(applied !== null && appliedOf(applied)),
    ...(networkGeneration !== undefined && { networkGeneration }),
    ...(unapplied !== undefined && { unapplied: appliedOf(unapplied) }),
    ...(pending !== undefined && { pending: appliedOf(pending) }),
  });
}

/** Row generations also advance for bookkeeping. Equivalent readers must keep the same
 * network token until a new baseline is committed, regardless of their arrival order. */
export function networkGeneration(row: {
  instance_limits: unknown;
  generation: number;
}): number | undefined {
  if (!readInstanceLimits(row.instance_limits).applied) return undefined;
  const generation = (row.instance_limits as { networkGeneration?: unknown } | null)
    ?.networkGeneration;
  return typeof generation === "number" &&
    Number.isSafeInteger(generation) &&
    generation >= 0 &&
    generation <= row.generation
    ? generation
    : undefined;
}
