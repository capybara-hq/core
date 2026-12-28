import { createHash } from "node:crypto";
import { BlockList } from "node:net";
import {
  type OperationRules,
  parseOperationRules,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { parseCidr } from "../../../net/public-address.js";
import { EGRESS_HEALTHCHECK, EGRESS_PROFILE } from "../../device-engine-guard/create-body.js";
import {
  ENABLE_ICC_OPTION,
  hasKernelProfile,
  INHIBIT_IPV4_OPTION,
  KERNEL_NETWORK_LABEL,
} from "../../device-engine-guard/networks.js";
import { SANDBOX_SECCOMP_OPT } from "../../device-engine-guard/seccomp-profile.js";
import { isStrictObject } from "../../device-engine-guard/strict-json.js";
import { checkHost, IMAGE_LABEL, stateOf } from "./container-profile.js";
import { canonicalJson, empty, record, requireProof, same } from "./protocol.js";
import {
  type DockerProfile,
  dockerNames,
  type EgressRules,
  type EgressState,
  FENCE,
  PROXY_PORT,
  SOCKS_PORT,
} from "./types.js";

export function egressRules(
  p: DockerProfile,
  publicNetwork: OperationRules["publicNetwork"],
): EgressRules {
  // The SDK's own parse: the allowlist's bound and each host's shape.
  const parsed = parseOperationRules({ writeRoots: "instance", privateHosts: [], publicNetwork });
  if (parsed.publicNetwork === "open") {
    if (p.egress.refuseOpenNetwork)
      throw new SandboxScopeDeniedError(
        "This Docker device refuses open network access (refuseOpenNetwork); use an allowlist.",
      );
    return { mode: "open-public", allow: [] };
  }
  return { mode: "allowlist", allow: [...new Set(parsed.publicNetwork.allowlist)].sort() };
}

/** The proxy's environment: its mode, ports, the fence it was published under, its lists. */
export function egressEnv(p: DockerProfile, rules: EgressRules, fence: string): string[] {
  return [
    `MODE=${rules.mode}`,
    `PORT=${PROXY_PORT}`,
    `SOCKS_PORT=${SOCKS_PORT}`,
    `FENCE=${fence}`,
    ...(rules.mode === "allowlist" ? [`ALLOW_HOSTS=${JSON.stringify(rules.allow)}`] : []),
    ...(p.egress.deniedCidrs.length > 0
      ? [`DENIED_CIDRS=${JSON.stringify(p.egress.deniedCidrs)}`]
      : []),
  ];
}

const EGRESS_ENV_KEYS = ["MODE", "PORT", "SOCKS_PORT", "FENCE", "ALLOW_HOSTS", "DENIED_CIDRS"];

/** The digest the proxy's `rules` label carries: its whole environment but the fence. */
export function rulesDigest(p: DockerProfile, rules: EgressRules): string {
  const env = egressEnv(p, rules, "0").filter((entry) => !entry.startsWith("FENCE="));
  return createHash("sha256").update(canonicalJson(env)).digest("hex");
}

function egressLabels(p: DockerProfile, rules: EgressRules, fence: string) {
  return {
    owner: "kernel",
    device: `cap-device-${p.identity.deviceId}`,
    role: "egress",
    fence,
    rules: rulesDigest(p, rules),
  };
}

/** The egress proxy (rc.42's profile, C4b): mount-free, its image's user, fixed small limits. */
export function dockerEgressBody(p: DockerProfile, rules: EgressRules, fence: string) {
  const n = dockerNames(p.identity.deviceId, p.identity.generation);
  return {
    Image: p.egressImage,
    User: EGRESS_PROFILE.user,
    Env: egressEnv(p, rules, fence),
    Labels: egressLabels(p, rules, fence),
    Healthcheck: EGRESS_HEALTHCHECK,
    HostConfig: {
      Privileged: false,
      CapDrop: ["ALL"],
      // Its outbound leg; the device's internal network is its second endpoint.
      NetworkMode: p.egress.network,
      PidMode: "",
      IpcMode: "private",
      CgroupnsMode: "private",
      UTSMode: "",
      UsernsMode: "",
      SecurityOpt: ["no-new-privileges", SANDBOX_SECCOMP_OPT],
      ReadonlyRootfs: true,
      Runtime: p.runtime,
      Init: true,
      NanoCpus: EGRESS_PROFILE.nanoCpus,
      Memory: EGRESS_PROFILE.memory,
      MemorySwap: EGRESS_PROFILE.memory,
      PidsLimit: EGRESS_PROFILE.pidsLimit,
      ShmSize: EGRESS_PROFILE.shmSize,
    },
    NetworkingConfig: { EndpointsConfig: { [p.egress.network]: {}, [n.network]: {} } },
  };
}

/** The device's internal network: no gateway on the host (inhibit_ipv4), no IPv6, no exit. */
export function dockerInternalNetworkBody(deviceId: string) {
  return {
    Name: dockerNames(deviceId, "").network,
    Driver: "bridge",
    Internal: true,
    EnableIPv6: false,
    Options: { [INHIBIT_IPV4_OPTION]: "true" },
    Labels: { [KERNEL_NETWORK_LABEL]: "kernel" },
  };
}

/** The shared egress network: the proxies leave through it and cannot reach each other. */
export function dockerEgressNetworkBody(name: string) {
  return {
    Name: name,
    Driver: "bridge",
    EnableIPv6: false,
    Options: { [ENABLE_ICC_OPTION]: "false" },
    Labels: { [KERNEL_NETWORK_LABEL]: "kernel" },
  };
}

/** Docker reports the endpoint on container inspect and its IPAM pool on network inspect. */
export function matchesDeviceSubnet(address: string, network: unknown) {
  const pools = record(record(network).IPAM).Config;
  if (!Array.isArray(pools) || pools.length !== 1) return false;
  const subnet = record(pools[0]).Subnet;
  const cidr = typeof subnet === "string" ? parseCidr(subnet) : undefined;
  if (cidr?.[2] !== "ipv4" || cidr[1] === 0) return false;
  const range = new BlockList();
  range.addSubnet(cidr[0], cidr[1], "ipv4");
  return (
    range.check(address, "ipv4") &&
    address !== "0.0.0.0" &&
    !address.startsWith("127.") &&
    !address.startsWith("169.254.")
  );
}

export function proxyEnv(address: string): Record<string, string> {
  const proxy = `http://${address}:${PROXY_PORT}`;
  const env: Record<string, string> = {
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
  };
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "GRPC_PROXY",
    "grpc_proxy",
  ])
    env[key] = proxy;
  return env;
}

/**
 * The device's egress proxy on inspect (before its start too): ours by its labels, its fence
 * readable, then every profile constant (spec §2.3, #2312) as the instance's are checked. Its
 * environment is returned for the caller's comparison.
 */
export function checkEgress(info: Record<string, unknown>, p: DockerProfile): EgressState {
  const n = dockerNames(p.identity.deviceId, p.identity.generation);
  const config = record(info.Config);
  const labels = record(config.Labels);
  requireProof(
    info.Name === `/${n.egress}` &&
      labels.owner === "kernel" &&
      labels.device === `cap-device-${p.identity.deviceId}` &&
      labels.role === "egress" &&
      typeof labels.fence === "string" &&
      FENCE.test(labels.fence) &&
      Number.isSafeInteger(Number(labels.fence)) &&
      typeof labels.rules === "string" &&
      /^[0-9a-f]{64}$/.test(labels.rules) &&
      Object.keys(labels).every(
        (key) =>
          ["owner", "device", "role", "fence", "rules"].includes(key) || IMAGE_LABEL.test(key),
      ),
  );
  const host = record(info.HostConfig);
  const profiled = record(dockerEgressBody(p, { mode: "allowlist", allow: [] }, "0").HostConfig);
  checkHost(host, profiled);
  requireProof(info.AppArmorProfile === "" || info.AppArmorProfile === "docker-default");
  for (const [key, value] of Object.entries(profiled)) requireProof(same(host[key], value));
  requireProof(
    config.Image === p.egressImage &&
      config.User === EGRESS_PROFILE.user &&
      same(config.Healthcheck, EGRESS_HEALTHCHECK) &&
      empty(host.Mounts) &&
      empty(info.Mounts) &&
      Array.isArray(config.Env) &&
      config.Env.every((entry) => typeof entry === "string"),
  );
  const networks = record(record(info.NetworkSettings).Networks);
  requireProof(same(Object.keys(networks).sort(), [p.egress.network, n.network].sort()));
  const internal = networks[n.network];
  return {
    // A proxy inspected before start need not have an address yet.
    address: isStrictObject(internal) ? internal.IPAddress : undefined,
    fence: labels.fence,
    rules: labels.rules,
    // Only the proxy's own variables: the image adds its PATH and the like.
    env: (config.Env as string[]).filter((entry) =>
      EGRESS_ENV_KEYS.includes(entry.slice(0, entry.indexOf("="))),
    ),
    state: stateOf(info),
    health: record(info.State).Health,
  };
}

export const healthOf = (health: unknown) =>
  isStrictObject(health) ? (health as Record<string, unknown>).Status : undefined;

/** A network on inspect: its exact name and the kernel profile (the guard's own predicate). */
export function checkNetwork(value: unknown, name: string, p: DockerProfile, internal: boolean) {
  const v = record(value);
  requireProof(
    v.Name === name &&
      v.Driver === "bridge" &&
      v.EnableIPv6 === false &&
      v.Internal === internal &&
      hasKernelProfile(value, name, p.egress.network, "inspect"),
  );
}
