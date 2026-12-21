import { OPERATION_RULES_MAX_ALLOWLIST, type SandboxLimits } from "@capybara-hq/plugin-sdk";
import { StoredPlatformNetworkHostsSchema } from "../orgs/device-network-setting.js";
import { type PublicNetwork, sameCoverage, within } from "./public-network.js";

export { coversHost } from "./public-network.js";

/** The internal execution tier of an owner device or a sandboxed instance. */
export type SandboxMode = "auto" | "sandbox";

/** A device network: any public address, or an allowlist. */
export type NetworkKind = "open-public" | "allowlist";

/** A device network with its hosts (`open-public` carries none). */
export interface DeviceNetwork {
  kind: NetworkKind;
  hosts: string[];
}

/** A resolved device policy. The device's owner controls and provider determine its tier. */
export interface EffectiveDevicePolicy {
  mode: SandboxMode;
  allowedMode: SandboxMode;
  network: DeviceNetwork;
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
 * (device-provider spec §6.3): a host added to the org's or the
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
  const hosts = StoredPlatformNetworkHostsSchema.safeParse(net.hosts);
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
