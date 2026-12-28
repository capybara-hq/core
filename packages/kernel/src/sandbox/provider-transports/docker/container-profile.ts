import { currentScope } from "../../../infra/database/org-scope.js";
import { AGENT_CAPABILITIES, hasAgentCapabilities } from "../../device-engine-guard/create-body.js";
import { SANDBOX_SECCOMP_OPT } from "../../device-engine-guard/seccomp-profile.js";
import { isStrictObject } from "../../device-engine-guard/strict-json.js";
import {
  DockerTransportRefusal,
  empty,
  isPlain,
  off,
  positive,
  record,
  requireProof,
  same,
} from "./protocol.js";
import {
  CIDR,
  type ContainerState,
  DOCKER_ID,
  type DockerProfile,
  dockerNames,
  EGRESS_NETWORK,
  FENCE,
  IMAGE_REF,
  MIB,
  MOUNTS,
  PIDS_LIMIT,
  type Route,
  UUID,
  UUID_V4,
  type VolumeRole,
} from "./types.js";

export function validate(route: Route, p: DockerProfile, fileSystemMethod = false) {
  const workspace = fileSystemMethod && p.identity.role === "workspace";
  const i = p.identity;
  const scope = currentScope();
  requireProof(
    scope?.kind === "org" &&
      scope.orgId === i.orgId &&
      i.provider === "device-docker" &&
      (i.role === "instance" || workspace) &&
      i.engineId &&
      i.deploymentId &&
      route.engineId === i.engineId &&
      route.deploymentId === i.deploymentId &&
      new URL(route.origin).origin === route.origin &&
      /^https?:/.test(route.origin),
  );
  // The guard scopes mounts by this UUID (create-body.ts), so nothing else may stand in for it.
  requireProof(UUID.test(i.deviceId));
  if (workspace) requireProof(i.allocationId === p.fileSystem.allocationId && i.resourceId === "");
  const ids = workspace
    ? [i.generation, p.fileSystem.allocationId]
    : [i.allocationId, i.generation, p.fileSystem.allocationId];
  requireProof(new Set(ids).size === ids.length && ids.every((id) => UUID_V4.test(id)));
  requireProof(i.resourceId === "" || DOCKER_ID.test(i.resourceId));
  requireProof(FENCE.test(i.fence) && Number.isSafeInteger(Number(i.fence)));
  requireProof(IMAGE_REF.test(p.image) && IMAGE_REF.test(p.egressImage));
  const e = p.egress;
  requireProof(
    isPlain(e) &&
      typeof e.network === "string" &&
      EGRESS_NETWORK.test(e.network) &&
      !e.network.startsWith("cap-device-") &&
      Array.isArray(e.deniedCidrs) &&
      e.deniedCidrs.length <= 64 &&
      e.deniedCidrs.every((cidr) => typeof cidr === "string" && CIDR.test(cidr)) &&
      typeof e.refuseOpenNetwork === "boolean",
  );
  requireProof(/^[0-9a-f]{64}$/.test(p.agentDigest));
  requireProof(p.runtime === "runsc" || p.runtime === "runc");
  if (!workspace) {
    positive(p.nanoCpus);
    positive(p.memory);
  }
  if (p.fileSystem.diskMb !== undefined) positive(p.fileSystem.diskMb);
  requireProof(p.memory % MIB === 0);
  positive(p.diskMb);
  requireProof(
    p.volumeDriver === undefined ||
      (/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(p.volumeDriver) && p.volumeDriver !== "local"),
  );
}

export function instanceLabels(p: DockerProfile) {
  const i = p.identity;
  return {
    owner: "kernel",
    device: `cap-device-${i.deviceId}`,
    binding: i.allocationId,
    role: "instance",
    generation: i.generation,
    fence: i.fence,
  };
}

export function volumeLabels(p: DockerProfile, role: VolumeRole) {
  return {
    owner: "kernel",
    device: `cap-device-${p.identity.deviceId}`,
    binding: p.fileSystem.allocationId,
    role,
  };
}

/** rc.42's sizes: /tmp is half the memory within [16 MiB, disk]; /dev/shm a quarter, ≤ 1 GiB. */
function sizes(p: DockerProfile) {
  const memoryMb = p.memory / MIB;
  return {
    tmpMb: Math.max(16, Math.min(p.diskMb, Math.floor(memoryMb / 2))),
    shm: Math.min(1024 * MIB, Math.floor(memoryMb / 4) * MIB),
  };
}

function tmpfs(p: DockerProfile) {
  return {
    // Writable by the sandbox user through the sticky world mode, never through uid= (#2312).
    "/tmp": `size=${sizes(p).tmpMb}m,mode=1777,nosuid,nodev`,
    // The incarnation and the workspace-walked record: root's (spec §2.4).
    "/run/cap": "size=8m,mode=0755,nosuid,nodev,noexec",
  };
}

/** Profile v2 (spec §2.6). The guard's create allowlist admits exactly these keys. */
export function dockerContainerBody(p: DockerProfile) {
  const n = dockerNames(p.identity.deviceId, p.identity.generation);
  return {
    Image: p.image,
    User: "0",
    WorkingDir: "/workspace",
    Env: ["LANG=C.UTF-8"],
    Cmd: ["/opt/cap/init"],
    Labels: instanceLabels(p),
    HostConfig: {
      Privileged: false,
      CapDrop: ["ALL"],
      CapAdd: [...AGENT_CAPABILITIES],
      // Only the device's internal network: its egress proxy is its one peer and way out.
      NetworkMode: n.network,
      PidMode: "",
      IpcMode: "private",
      CgroupnsMode: "private",
      UTSMode: "",
      UsernsMode: "",
      SecurityOpt: ["no-new-privileges", SANDBOX_SECCOMP_OPT],
      Mounts: MOUNTS.map(([role, Target, ReadOnly]) => ({
        Type: "volume",
        Source: n.volumes[role],
        Target,
        ReadOnly,
      })),
      ReadonlyRootfs: true,
      Tmpfs: tmpfs(p),
      Runtime: p.runtime,
      Init: true,
      NanoCpus: p.nanoCpus,
      Memory: p.memory,
      MemorySwap: p.memory,
      PidsLimit: PIDS_LIMIT,
      ShmSize: sizes(p).shm,
    },
  };
}

/** Docker's default masked and read-only /proc and /sys paths (dockerd 29); none may be missing. */
const MASKED_PATHS = [
  "/proc/acpi",
  "/proc/asound",
  "/proc/interrupts",
  "/proc/kcore",
  "/proc/keys",
  "/proc/latency_stats",
  "/proc/sched_debug",
  "/proc/scsi",
  "/proc/timer_list",
  "/proc/timer_stats",
  "/sys/firmware",
];
const READONLY_PATHS = ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"];
const covers = (value: unknown, paths: readonly string[]) =>
  Array.isArray(value) &&
  value.every((path) => typeof path === "string") &&
  paths.every((path) => value.includes(path));

/**
 * The HostConfig fields the profile does not set but Docker answers with a non-empty default.
 * Every other field the profile does not set must be empty (null, "", 0, false, [] or {}), so a
 * field this transport does not know fails closed unless it is off (#2312 C4a review).
 */
const HOST_DEFAULTS: Readonly<Record<string, (value: unknown) => boolean>> = {
  // The daemon's log driver: daemon configuration, not the create's.
  LogConfig: (v) =>
    isStrictObject(v) &&
    typeof v.Type === "string" &&
    isStrictObject(v.Config) &&
    Object.keys(v).length === 2,
  RestartPolicy: (v) =>
    isStrictObject(v) &&
    (v.Name === "no" || v.Name === "") &&
    v.MaximumRetryCount === 0 &&
    Object.keys(v).length === 2,
  ConsoleSize: (v) => same(v, [0, 0]),
  MaskedPaths: (v) => covers(v, MASKED_PATHS),
  ReadonlyPaths: (v) => covers(v, READONLY_PATHS),
};

/** Image metadata labels Docker copies onto the container; inert to Docker itself. */
export const IMAGE_LABEL = /^org\.opencontainers\.image\.[a-z.]+$/;

/** The HostConfig of an inspected container against its profile: profiled keys exact, the rest
 * at Docker's default or off, Docker's masked and read-only paths kept. */
export function checkHost(host: Record<string, unknown>, profiled: Record<string, unknown>) {
  for (const [key, value] of Object.entries(host)) {
    if (Object.hasOwn(profiled, key)) continue;
    const rule = HOST_DEFAULTS[key];
    requireProof(rule ? rule(value) : off(value));
  }
  requireProof(
    HOST_DEFAULTS.MaskedPaths?.(host.MaskedPaths) &&
      HOST_DEFAULTS.ReadonlyPaths?.(host.ReadonlyPaths),
  );
}

// Only for stopping an existing allocation. Never use these observed settings to
// create, resume or publish anything. All ownership, mount and limit checks still apply.
export function stopProfile(info: Record<string, unknown>, p: DockerProfile): DockerProfile {
  const runtime = record(info.HostConfig).Runtime;
  const image = record(info.Config).Image;
  requireProof(
    (runtime === "runc" || runtime === "runsc") &&
      typeof image === "string" &&
      IMAGE_REF.test(image),
  );
  return { ...p, runtime, image };
}

export function stateOf(info: Record<string, unknown>): ContainerState {
  const state = record(info.State);
  const status = state.Status;
  if (status === "running" && state.Running === true && state.Paused === false) return "running";
  if (status === "paused" && state.Running === true && state.Paused === true) return "paused";
  if (status === "created" && state.Running === false) return "created";
  if (status === "exited" && state.Running === false) return "exited";
  throw new DockerTransportRefusal();
}

/**
 * The profile constants on the inspected container (spec §2.3, #2312): the identity, the image
 * and command, every namespace, the capability and seccomp layers, the quota, the mounts and the
 * network; every other HostConfig field at its default (HOST_DEFAULTS) or off, Docker's masked
 * and read-only paths kept, the default AppArmor profile, and no label but ours and the image's
 * metadata. Anything else, including an unknown state, refuses.
 */
export function checkContainer(info: Record<string, unknown>, p: DockerProfile): ContainerState {
  const n = dockerNames(p.identity.deviceId, p.identity.generation);
  const config = record(info.Config);
  const host = record(info.HostConfig);
  const labels = record(config.Labels);
  const own = instanceLabels(p);
  for (const [key, value] of Object.entries(own)) requireProof(labels[key] === value);
  requireProof(
    Object.keys(labels).every((key) => Object.hasOwn(own, key) || IMAGE_LABEL.test(key)),
  );
  checkHost(host, record(dockerContainerBody(p).HostConfig));
  // The daemon's default AppArmor profile; the guard refuses every AppArmor option.
  requireProof(info.AppArmorProfile === "" || info.AppArmorProfile === "docker-default");
  const mounts = host.Mounts;
  requireProof(
    info.Id === p.identity.resourceId &&
      info.Name === `/${n.container}` &&
      config.Image === p.image &&
      config.User === "0" &&
      same(config.Cmd, ["/opt/cap/init"]) &&
      empty(config.Entrypoint) &&
      host.Privileged === false &&
      same(host.CapDrop, ["ALL"]) &&
      hasAgentCapabilities(host.CapAdd) &&
      empty(host.Devices) &&
      empty(host.DeviceRequests) &&
      empty(host.Binds) &&
      empty(host.VolumesFrom) &&
      empty(host.PortBindings) &&
      host.PublishAllPorts !== true &&
      host.NetworkMode === n.network &&
      host.PidMode === "" &&
      host.IpcMode === "private" &&
      host.CgroupnsMode === "private" &&
      host.UTSMode === "" &&
      host.UsernsMode === "" &&
      same(host.SecurityOpt, ["no-new-privileges", SANDBOX_SECCOMP_OPT]) &&
      host.ReadonlyRootfs === true &&
      same(host.Tmpfs, tmpfs(p)) &&
      host.Runtime === p.runtime &&
      host.Init === true &&
      host.NanoCpus === p.nanoCpus &&
      host.Memory === p.memory &&
      host.MemorySwap === p.memory &&
      host.PidsLimit === PIDS_LIMIT &&
      host.ShmSize === sizes(p).shm &&
      Array.isArray(mounts) &&
      mounts.length === MOUNTS.length,
  );
  // Docker drops `ReadOnly: false` from the answer.
  MOUNTS.forEach(([role, target, readOnly], index) => {
    const mount = record((mounts as unknown[])[index]);
    requireProof(
      mount.Type === "volume" &&
        mount.Source === n.volumes[role] &&
        mount.Target === target &&
        (mount.ReadOnly === undefined ? false : mount.ReadOnly) === readOnly &&
        Object.keys(mount).every((key) => ["Type", "Source", "Target", "ReadOnly"].includes(key)),
    );
  });
  const active = info.Mounts;
  requireProof(Array.isArray(active) && active.length === MOUNTS.length);
  for (const [role, target, readOnly] of MOUNTS) {
    const mount = (active as unknown[]).find(
      (m) => isStrictObject(m) && m.Destination === target,
    ) as Record<string, unknown> | undefined;
    requireProof(
      mount &&
        mount.Type === "volume" &&
        mount.Name === n.volumes[role] &&
        mount.RW === !readOnly &&
        mount.Driver === (p.volumeDriver ?? "local"),
    );
  }
  const networks = record(record(info.NetworkSettings).Networks);
  requireProof(same(Object.keys(networks), [n.network]));
  return stateOf(info);
}
