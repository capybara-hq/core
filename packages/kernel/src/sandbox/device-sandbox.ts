import type { DeviceProviderDeclarations } from "@capybara-hq/plugin-sdk";
import { coversHost, type PublicNetwork, resolvePublicNetwork } from "./public-network.js";

/** Project scope retained for existing consent and binding checks. */
export type DeviceProjectReach = "machine" | "paths" | "workspace";

const projectReachOrder = { workspace: 0, paths: 1, machine: 2 } as const;

/** The narrower of two project reach settings. */
export function narrowerProjectReach(
  left: DeviceProjectReach,
  right: DeviceProjectReach,
): DeviceProjectReach {
  return projectReachOrder[left] <= projectReachOrder[right] ? left : right;
}

/** The sandbox network: the open public internet or an allowlist. `allowlist` is narrower. */
export type DeviceNetworkMode = "open" | "allowlist";

/**
 * The layer that set a ceiling, named by a disabled option and an actionable error. `provider` is
 * the provider's own limit.
 */
export type DeviceSandboxLayer = "platform" | "org" | "device" | "provider";

/** The effective device sandbox: the same under every permission profile. */
export interface DeviceSandbox {
  boundary: "operation" | "instance";
  /** The effective public policy. An empty allowlist denies all public destinations. */
  networkMode: DeviceNetworkMode | "none";
  /** The network limit recorded in consent evidence. */
  networkCeiling: DeviceNetworkMode | "none";
  /** The allowlist hosts, empty unless `networkMode` is `allowlist`. */
  hosts: readonly string[];
  /** Whether a call may be granted escalation outside the sandbox. */
  outsideSandbox: boolean;
  /** Live policy never permits a per-call expansion of public coverage. */
  perCallHosts: boolean;
  /** Private loopback ports need separate owner consent and an explicit grant. */
  loopbackPorts: boolean;
  /** The layer that set each ceiling, or null when nothing narrowed it. */
  layer: {
    network: DeviceSandboxLayer | null;
    outsideSandbox: DeviceSandboxLayer | null;
    outsideSandboxReason?: "reach";
    projectReach?: "platform" | "org";
  };
  /** Omitted at the default machine ceiling. */
  projectReach?: DeviceProjectReach;
}

/** Compute an ownerless target before checking whether the provider can install it. */
export function ownerlessDeviceSandbox(
  platform: PublicNetwork,
  org?: { hosts: readonly string[] },
): DeviceSandbox {
  const network = resolvePublicNetwork(platform, org);
  let networkLayer: "org" | "platform" | null = null;
  if (org) networkLayer = "org";
  else if (platform.mode === "allowlist") networkLayer = "platform";
  return {
    boundary: "instance",
    networkMode: network.mode,
    networkCeiling: network.mode,
    hosts: network.hosts,
    outsideSandbox: false,
    perCallHosts: false,
    loopbackPorts: false,
    layer: {
      network: networkLayer,
      outsideSandbox: "provider",
    },
  };
}

/** Owner rules ignore organization sandbox settings. Loopback requires current
 * enrollment and the owner's server consent in addition to provider capability. */
export function ownerDeviceSandbox(
  declarations: DeviceProviderDeclarations,
  outsideConsent = false,
): DeviceSandbox {
  const outsideSandbox = declarations.owner && declarations.outsideSandbox;
  return {
    boundary: "operation",
    networkMode: "open",
    networkCeiling: "open",
    hosts: [],
    outsideSandbox,
    perCallHosts: false,
    loopbackPorts: outsideSandbox && outsideConsent,
    layer: { network: null, outsideSandbox: outsideSandbox ? null : "provider" },
  };
}

/** Historical consent can include explicit exclusions. */
export type HostGrantCeiling =
  | { kind: "any"; excluded: readonly string[] }
  | { kind: "hosts"; hosts: readonly string[]; excluded?: readonly string[] };

export function hostGrantable(ceiling: HostGrantCeiling, host: string): boolean {
  const h = host.toLowerCase();
  if ((ceiling.excluded ?? []).some((x) => coversHost(x.toLowerCase(), h))) return false;
  if (ceiling.kind === "any") return true;
  return ceiling.hosts.some((p) => coversHost(p.toLowerCase(), h));
}

/** A canonical form of a ceiling (sorted, deduplicated, lowercased) for the consent fingerprint. */
export function canonicalHostCeiling(ceiling: HostGrantCeiling): HostGrantCeiling {
  const norm = (l: readonly string[]) => [...new Set(l.map((h) => h.toLowerCase()))].sort();
  if (ceiling.kind === "any") return { kind: "any", excluded: norm(ceiling.excluded) };
  return ceiling.excluded?.length
    ? { kind: "hosts", hosts: norm(ceiling.hosts), excluded: norm(ceiling.excluded) }
    : { kind: "hosts", hosts: norm(ceiling.hosts) };
}

const MODE_RANK = { none: 0, allowlist: 1, open: 2 } as const;

/**
 * The crossing ceilings a Full access consent covers (approval-only profiles design, "Consent
 * fingerprint"): running outside, the network ceiling and mode and the per-call host ceiling.
 */
export interface ConsentReach {
  projectReach?: DeviceProjectReach;
  outsideSandbox: boolean;
  networkCeiling: DeviceNetworkMode | "none";
  networkMode: DeviceNetworkMode | "none";
  hostCeiling: HostGrantCeiling;
}

/**
 * Whether `now` is within `consented` in every dimension: a narrowing keeps the consent, a widening
 * of any dimension needs a new one (Full access would otherwise auto-approve more).
 */
export function reachWithin(now: ConsentReach, consented: ConsentReach): boolean {
  const projectReach = now.projectReach ?? "machine";
  if (narrowerProjectReach(projectReach, consented.projectReach ?? "machine") !== projectReach)
    return false;
  if (now.outsideSandbox && !consented.outsideSandbox) return false;
  if (MODE_RANK[now.networkCeiling] > MODE_RANK[consented.networkCeiling]) return false;
  if (MODE_RANK[now.networkMode] > MODE_RANK[consented.networkMode]) return false;
  const a = now.hostCeiling,
    b = consented.hostCeiling;
  // every exclusion consented to still holds now: no host it covers became grantable
  const keepsExclusions = (b.excluded ?? []).every(
    (x) => (a.excluded ?? []).some((y) => coversHost(y, x)) || !hostGrantable(a, x),
  );
  if (!keepsExclusions) return false;
  if (a.kind === "any") return b.kind === "any";
  return a.hosts.every((h) => hostGrantable(b, h));
}
