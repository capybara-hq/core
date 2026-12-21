import { createHash } from "node:crypto";
import { BlockList, isIPv4 } from "node:net";
import {
  DEVICE_BACKGROUND_TAIL_MAX_BYTES,
  DEVICE_BACKGROUND_TAIL_MIN_BYTES,
  type ExecResult,
  type ExecStatus,
  type ExecTail,
  FileSystemGoneError,
  isDeviceRequestNotSent,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_SCAN_RESULTS,
  type OperationRules,
  parseOperationRules,
  SANDBOX_TAG_RE,
  SandboxGoneError,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
  StaleFenceError,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { currentScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import { parseCidr } from "../../net/public-address.js";
import {
  AGENT_CAPABILITIES,
  AGENT_ENTRY,
  EGRESS_HEALTHCHECK,
  EGRESS_PROFILE,
  hasAgentCapabilities,
} from "../device-engine-guard/create-body.js";
import {
  ENABLE_ICC_OPTION,
  hasKernelProfile,
  INHIBIT_IPV4_OPTION,
  KERNEL_NETWORK_LABEL,
} from "../device-engine-guard/networks.js";
import { SANDBOX_SECCOMP_OPT } from "../device-engine-guard/seccomp-profile.js";
import { isStrictObject, parseStrictJson } from "../device-engine-guard/strict-json.js";
import { NetworkRepublishRequiredError } from "../network-republish.js";
import { assertDockerStopIdentity, type BoundDeviceCall } from "../provider-dispatch.js";
import type {
  DeviceTransport,
  DockerStopIdentity,
  InspectionOrigin,
  StopTarget,
  StopTransport,
} from "./contracts.js";
import type { ExecCredentials } from "./credentials.js";
import { resolveEnv } from "./credentials.js";

/**
 * The Docker production transport (spec 2026-12-19-docker-production-transport-design.md, C4a):
 * profile v2 and the lifecycle and file methods, each a closed template of Engine requests whose
 * every answer is validated. The in-container agent (image contract v2, `/opt/cap/supervisor`) is
 * reached only through short attached execs: create the exec, inspect it, start it with a 101
 * upgrade, write one stdin frame, read the framed stdout to its result, close (spec §2.7).
 *
 * Names are deterministic: the device's file system is `cap-device-<deviceId>` (three volumes,
 * `-ws`, `-skills` and `-state`), its instance the container `cap-device-<deviceId>-g<generation>`.
 *
 * Network (C4b): the instance sits only on its device's internal network `cap-device-<id>-net`
 * (no gateway, no IPv6), whose one other member is the device's egress proxy
 * `cap-device-<id>-egress`, also on the shared egress network. The proxy is the instance's only
 * way out, so while it is absent (between a republication's delete and its start) the instance
 * has no egress path at all.
 */
export interface DockerProfile {
  /** The instance; `resourceId` is its bound Docker ID, or "" before `create`. */
  identity: DockerStopIdentity;
  /** The allocation the file system's volumes are labelled with (`createFileSystem`'s). */
  fileSystem: { allocationId: string; diskMb?: number };
  /** The digest-pinned v2 sandbox image of the reviewed revision. */
  image: string;
  /** The digest-pinned egress proxy image (pulled with the sandbox image). */
  egressImage: string;
  /** The egress proxy's deployment settings (C4b). */
  egress: {
    /** The shared egress network (the guard's, default `cap-sandbox`). */
    network: string;
    /** The deployment's own ranges the proxy refuses on top of its closed classes. */
    deniedCidrs: readonly string[];
    /** `extensionConfig."device-docker".refuseOpenNetwork`: no open-public proxy. */
    refuseOpenNetwork: boolean;
  };
  /** The kernel's pin of the agent tree: every frame carries it, `version` must answer it. */
  agentDigest: string;
  /** The runtime the route forces: always runsc in isolated placement (spec §2.6, S7 (b)). */
  runtime: "runsc" | "runc";
  /** Bytes, a whole number of MiB. */
  memory: number;
  nanoCpus: number;
  diskMb: number;
  /** The configured volume driver; only then does a volume carry `DriverOpts.size` (§2.3). */
  volumeDriver?: string;
}

/**
 * A command's fields (the SDK `ExecRequest` without the kernel's provenance, which the agent never
 * sees). `background` only for `startBackground`.
 */
export interface DockerCommand {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  tag: string;
  rules: OperationRules;
  background?: { outputPath: string; retainUntilMs: number; taskId: string };
}

/**
 * What a rules-bearing call publishes (SDK `DeviceProvider`, instance network): its public network
 * and the network fence the kernel committed for those rules (`SandboxHandle.networkFence`).
 */
export interface DockerNetwork {
  publicNetwork: OperationRules["publicNetwork"];
  networkFence: string;
}

export type DockerWork =
  | { method: "createFileSystem" | "suspend" | "destroyFileSystem" }
  /** A create publishes under the instance's own fence (`identity.fence`). */
  | { method: "create"; publicNetwork: OperationRules["publicNetwork"] }
  /** A foreground command: started detached, then followed by short `status` and `tail`. */
  | (ExecCredentials & { method: "exec"; req: DockerCommand; networkFence: string })
  | (ExecCredentials & { method: "startBackground"; req: DockerCommand; networkFence: string })
  | { method: "backgroundStatus"; tag: string }
  | { method: "backgroundTail"; tag: string; fromByte: number; maxBytes: number }
  | { method: "kill"; tags: readonly string[] }
  /** `live`: the tags whose supervisors `settle` keeps (spec §5: settle on every resume). */
  | ({ method: "resume"; live: readonly string[] } & DockerNetwork)
  | { method: "destroy"; fence: string | null }
  | { method: "destroyByName"; name: string; fence: string | null }
  | { method: "destroyFileSystemByName"; name: string }
  | ({ method: "readFile"; path: string; maxBytes: number } & DockerNetwork)
  | ({
      method: "writeFile";
      path: string;
      bytes: Uint8Array;
      writeRoots: readonly string[] | "instance";
    } & DockerNetwork)
  | ({ method: "stat"; path: string } & DockerNetwork)
  | { method: "list"; path: string; limit: number }
  | { method: "scan"; path: string };

export type DockerValue =
  | null
  | "resumed"
  | "gone"
  | { name: string }
  | { resourceId: string }
  | { data: Buffer; truncated: boolean }
  | { size: number; isDir: boolean }
  | { entries: { name: string; isDir: boolean }[]; truncated: boolean }
  | { path: string; suggestedName: string }[]
  | ExecResult
  | { startedAt: string }
  | ExecStatus
  | ExecTail
  | { killed: string[]; stopped: string[] };

type Method = DockerWork["method"];
type Step = { step: Method; localIds: readonly string[] };
type Check = () => Promise<void>;
type Route = InspectionOrigin & { origin: string };
type Proof = Route & { image: string; runtime: "runsc" | "runc"; imagesReady: boolean };

/** Supplied only by the host (`DeviceEngineRoutes`). send is bound to one attested connection
 * and never redials. attest measures the Engine through the guard, checks the pairing record and
 * every required fact, and answers the enrolled engine_id, the pinned image and the forced
 * runtime. The profile constants (namespaces, read-only root, capabilities) are checked on the
 * created container by inspect before start (spec §2.3), never claimed by attest.
 * bind commits a new immutable engine identity before it can be used. */
export interface DockerRoute extends Route {
  verifiedIncarnation?: (value: string) => Promise<void>;
  attest: (signal: AbortSignal) => Promise<Proof>;
  send: (wire: string, signal: AbortSignal) => Promise<unknown>;
  /** One short attached exec start: the stdin frame in, the demultiplexed stdout out. */
  attach: (wire: string, stdin: Buffer, signal: AbortSignal) => Promise<Buffer>;
  bind: (allocationId: string, resourceId: string, signal: AbortSignal) => Promise<boolean>;
  secret: (key: "registryAuth") => string;
}
interface StopRoute extends Route {
  cleanupCredentialRef: string;
  attest: DockerRoute["attest"];
  send: DockerRoute["send"];
  /** The agent's `kill` of an owed tag (a short attached exec, as for work). */
  attach: DockerRoute["attach"];
  /** Independent durable evidence of admission fencing and descendant exit. */
  verifyStop: (target: StopTarget, signal: AbortSignal) => Promise<boolean>;
}
interface RetirementRoute extends StopRoute {
  authorizeRetirement: (target: StopTarget, signal: AbortSignal) => Promise<boolean>;
}

/** rc.42's values (plugins device-docker): the process cap and the stop grace. */
export const PIDS_LIMIT = 1024;
export const STOP_SECONDS = 5;
const MIB = 1024 * 1024;
const API = "/v1.44";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DOCKER_ID = /^[0-9a-f]{64}$/;
const IMAGE_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/;
const FENCE = /^(0|[1-9]\d*)$/;
/** The shared egress network's name: a `cap-` name the guard admits, lowercase as HAProxy's. */
const EGRESS_NETWORK = /^cap-[a-z0-9][a-z0-9_.-]{0,62}$/;
const CIDR = /^(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}\/[0-9]{1,2}|[0-9a-f:]{2,39}\/[0-9]{1,3})$/;
/** Image contract v2. */
const CONTRACT = 2;
const FRAME_V = 2;
const FRAME_MAX = 8_454_144;
/** The agent's largest reply frame: its relay limit. */
const REPLY_MAX = 2 * FRAME_MAX;
const MAX_READ = 8 * MIB;
/** A command tag: a lowercase UUIDv7 (the agent's check_tag). */
const TAG_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** The deterministic names of a device's file system and of one instance generation. */
export function dockerNames(deviceId: string, generation: string) {
  const fileSystem = `cap-device-${deviceId}`;
  return {
    fileSystem,
    container: `${fileSystem}-g${generation}`,
    /** The device's internal network and its egress proxy (C4b): one each per device. */
    network: `${fileSystem}-net`,
    egress: `${fileSystem}-egress`,
    volumes: {
      workspace: `${fileSystem}-ws`,
      skills: `${fileSystem}-skills`,
      state: `${fileSystem}-state`,
    },
  } as const;
}

// Provision, verify and delete each volume once, even when it has multiple mounts.
const VOLUME_ROLES = ["workspace", "skills", "state"] as const;
type VolumeRole = (typeof VOLUME_ROLES)[number];
/** Only the root skills.sync verb can traverse the private 0700 parent (§2.6). */
const MOUNTS: readonly (readonly [VolumeRole, string, boolean])[] = [
  ["workspace", "/workspace", false],
  ["skills", "/skills", true],
  ["skills", "/opt/capybara/skills", false],
  ["state", "/var/lib/capybara", false],
];

/** A refusal of the transport's own checks: nothing more is sent. */
export class DockerTransportRefusal extends Error {
  constructor(message = "Docker device request refused") {
    super(message);
    this.name = "DockerTransportRefusal";
  }
}
/** The agent answered `ok: false`; `code` is its refusal code. */
export class DockerAgentRefusal extends Error {
  constructor(
    readonly subcommand: string,
    readonly code: string,
    detail: string,
  ) {
    super(`The sandbox agent refused ${subcommand} (${code})${detail ? `: ${detail}` : ""}`);
    this.name = "DockerAgentRefusal";
  }
}

function requireProof(value: unknown, message?: string): asserts value {
  if (!value) throw new DockerTransportRefusal(message);
}
function positive(n: number) {
  requireProof(Number.isSafeInteger(n) && n > 0);
  return n;
}
function record(value: unknown): Record<string, unknown> {
  requireProof(isStrictObject(value));
  return value;
}
function exactKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = record(value);
  const own = Object.keys(object);
  requireProof(own.length === keys.length && keys.every((key) => Object.hasOwn(object, key)));
  return object;
}
/**
 * Deep equality that ignores prototypes: the route's strict parse answers null-prototype objects.
 * Key order does not matter; array order does.
 */
function same(actual: unknown, expected: unknown): boolean {
  try {
    return canonicalJson(actual) === canonicalJson(expected);
  } catch {
    return false;
  }
}
const isGone = (value: unknown) => same(value, { status: 404 });
/** null, [] or {} all mean "none" in an inspect answer (Docker drops empty fields unevenly). */
const empty = (value: unknown) =>
  value === null ||
  value === undefined ||
  (Array.isArray(value) && value.length === 0) ||
  (isStrictObject(value) && Object.keys(value).length === 0);

/** The agent's own path rule (check_path): absolute, normalized, no `.` segment, no trailing /. */
function agentPath(path: string) {
  requireProof(
    typeof path === "string" &&
      validateSandboxPathShape(path).length === 0 &&
      !LONE_SURROGATE.test(path) &&
      (path === "/" || !path.endsWith("/")) &&
      path.split("/").every((segment) => segment !== "." && decodedSegment(segment) !== "."),
    "The path must be absolute and normalized.",
  );
  return path;
}
function decodedSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
function under(path: string, root: string) {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

function validate(route: Route, p: DockerProfile, fileSystemMethod = false, kubernetes = false) {
  const workspace = fileSystemMethod && p.identity.role === "workspace";
  const i = p.identity;
  const scope = currentScope();
  requireProof(
    scope?.kind === "org" &&
      scope.orgId === i.orgId &&
      i.provider === (kubernetes ? "device-kubernetes" : "device-docker") &&
      (i.role === "instance" || workspace) &&
      i.engineId &&
      i.deploymentId &&
      route.engineId === i.engineId &&
      route.deploymentId === i.deploymentId &&
      (kubernetes
        ? route.origin.startsWith("kubernetes:") && p.runtime === "runsc"
        : new URL(route.origin).origin === route.origin && /^https?:/.test(route.origin)),
  );
  // The guard scopes mounts by this UUID (create-body.ts), so nothing else may stand in for it.
  requireProof(UUID.test(i.deviceId));
  if (workspace) requireProof(i.allocationId === p.fileSystem.allocationId && i.resourceId === "");
  const ids = workspace
    ? [i.generation, p.fileSystem.allocationId]
    : [i.allocationId, i.generation, p.fileSystem.allocationId];
  requireProof(new Set(ids).size === ids.length && ids.every((id) => UUID_V4.test(id)));
  requireProof(i.resourceId === "" || (kubernetes ? UUID : DOCKER_ID).test(i.resourceId));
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

function instanceLabels(p: DockerProfile) {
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
function volumeLabels(p: DockerProfile, role: VolumeRole) {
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

type State = "created" | "running" | "paused" | "exited";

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
const off = (value: unknown) =>
  value === "" || value === 0 || value === false || value === undefined || empty(value);
/** Image metadata labels Docker copies onto the container; inert to Docker itself. */
const IMAGE_LABEL = /^org\.opencontainers\.image\.[a-z.]+$/;

// Only for stopping an existing allocation. Never use these observed settings to
// create, resume or publish anything. All ownership, mount and limit checks still apply.
function stopProfile(info: Record<string, unknown>, p: DockerProfile): DockerProfile {
  const runtime = record(info.HostConfig).Runtime;
  const image = record(info.Config).Image;
  requireProof(
    (runtime === "runc" || runtime === "runsc") &&
      typeof image === "string" &&
      IMAGE_REF.test(image),
  );
  return { ...p, runtime, image };
}

/**
 * The profile constants on the inspected container (spec §2.3, #2312): the identity, the image
 * and command, every namespace, the capability and seccomp layers, the quota, the mounts and the
 * network; every other HostConfig field at its default (HOST_DEFAULTS) or off, Docker's masked
 * and read-only paths kept, the default AppArmor profile, and no label but ours and the image's
 * metadata. Anything else, including an unknown state, refuses.
 */
function checkContainer(info: Record<string, unknown>, p: DockerProfile): State {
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

function stateOf(info: Record<string, unknown>): State {
  const state = record(info.State);
  const status = state.Status;
  if (status === "running" && state.Running === true && state.Paused === false) return "running";
  if (status === "paused" && state.Running === true && state.Paused === true) return "paused";
  if (status === "created" && state.Running === false) return "created";
  if (status === "exited" && state.Running === false) return "exited";
  throw new DockerTransportRefusal();
}

/** The egress proxy's ports (rc.42's egress-proxy/proxy.mjs): HTTP CONNECT and SOCKS5. */
const PROXY_PORT = 3128;
const SOCKS_PORT = 1080;
/** The guard's request body limit (its MAX_REQUEST_BODY, HAProxy's 32 KiB). */
export const MAX_CREATE_BODY = 32 * 1024;
/** How long a started egress proxy may take to answer its probe (it takes ~200 ms). */
const EGRESS_READY_MS = 15_000;

/** The proxy mode and host list a public network maps to (an empty allowlist refuses all). */
interface EgressRules {
  mode: "open-public" | "allowlist";
  allow: string[];
}
function egressRules(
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
function egressEnv(p: DockerProfile, rules: EgressRules, fence: string): string[] {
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
function rulesDigest(p: DockerProfile, rules: EgressRules): string {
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
function matchesDeviceSubnet(address: string, network: unknown) {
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

function proxyEnv(address: string): Record<string, string> {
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

/** The HostConfig of an inspected container against its profile: profiled keys exact, the rest
 * at Docker's default or off, Docker's masked and read-only paths kept. */
function checkHost(host: Record<string, unknown>, profiled: Record<string, unknown>) {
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

/** The egress proxy as inspected: the fence it was published under and whether it serves. */
interface EgressState {
  address: unknown;
  fence: string;
  rules: string;
  env: string[];
  state: State;
  health: unknown;
}
/**
 * The device's egress proxy on inspect (before its start too): ours by its labels, its fence
 * readable, then every profile constant (spec §2.3, #2312) as the instance's are checked. Its
 * environment is returned for the caller's comparison.
 */
function checkEgress(info: Record<string, unknown>, p: DockerProfile): EgressState {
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
const healthOf = (health: unknown) =>
  isStrictObject(health) ? (health as Record<string, unknown>).Status : undefined;

/** A network on inspect: its exact name and the kernel profile (the guard's own predicate). */
function checkNetwork(value: unknown, name: string, p: DockerProfile, internal: boolean) {
  const v = record(value);
  requireProof(
    v.Name === name &&
      v.Driver === "bridge" &&
      v.EnableIPv6 === false &&
      v.Internal === internal &&
      hasKernelProfile(value, name, p.egress.network, "inspect"),
  );
}

/** Canonical JSON as the agent writes and reads it: sorted keys, no whitespace, integers only. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    requireProof(Number.isSafeInteger(value));
    return String(value);
  }
  if (typeof value === "string") {
    requireProof(!LONE_SURROGATE.test(value));
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  requireProof(isStrictObject(value));
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${canonicalJson(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

/** Only a local serialization refusal can carry this fixed diagnostic through the broker. */
const frameRefusals = new WeakSet<DockerTransportRefusal>();
export function isDockerFrameRefusal(error: unknown): error is DockerTransportRefusal {
  return frameRefusals.has(error as DockerTransportRefusal);
}
function refuseFrame(message: string): never {
  const error = new DockerTransportRefusal(message);
  frameRefusals.add(error);
  throw error;
}
function checkFrameSize(size: number) {
  if (size > FRAME_MAX)
    refuseFrame(
      "The Docker agent frame exceeds 8 MiB + 64 KiB. Reduce the input or other request fields.",
    );
}

export function checkedDockerInput(value: string) {
  if (typeof value !== "string" || LONE_SURROGATE.test(value))
    refuseFrame("Provide valid Unicode for Docker stdin. Remove unpaired UTF-16 surrogates.");
  return value;
}

function encodeInput(value: string) {
  checkedDockerInput(value);
  checkFrameSize(4 * Math.ceil(Buffer.byteLength(value) / 3));
  const bytes = Buffer.from(value);
  try {
    return bytes.toString("base64");
  } finally {
    bytes.fill(0);
  }
}

/** The limit covers the entire canonical JSON body, excluding its four-byte length. */
function requestFrame(fields: Record<string, unknown>) {
  const body = canonicalJson(fields);
  const size = Buffer.byteLength(body);
  checkFrameSize(size);
  const frame = Buffer.alloc(4 + size);
  frame.writeUInt32BE(size);
  frame.write(body, 4);
  return frame;
}

/**
 * The agent's stdout for a subcommand that streams nothing: exactly one canonical result frame
 * and no byte after it. Throws {@link DockerAgentRefusal} for `ok: false`.
 */
function agentResult(sub: string, stdout: Buffer): unknown {
  requireProof(stdout.length >= 4);
  const size = stdout.readUInt32BE(0);
  requireProof(size <= REPLY_MAX && stdout.length === 4 + size);
  const body = stdout.subarray(4);
  let frame: unknown;
  try {
    frame = parseStrictJson(body, REPLY_MAX);
  } catch {
    throw new DockerTransportRefusal();
  }
  requireProof(canonicalJson(frame) === body.toString("utf8"));
  const result = record(frame);
  requireProof(result.t === "result");
  if (result.ok === true) return exactKeys(result, ["t", "ok", "value"]).value;
  requireProof(result.ok === false);
  const error = exactKeys(exactKeys(result, ["t", "ok", "error"]).error, ["code", "message"]);
  requireProof(typeof error.code === "string" && /^[a-z_]{1,64}$/.test(error.code));
  requireProof(typeof error.message === "string");
  // The message comes from inside the sandbox: bounded, without control characters.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are replaced
  const detail = error.message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
  throw new DockerAgentRefusal(sub, error.code, detail);
}

function base64(value: unknown, max: number): Buffer {
  requireProof(
    typeof value === "string" &&
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value),
  );
  const data = Buffer.from(value, "base64");
  requireProof(data.length <= max && data.toString("base64") === value);
  return data;
}

/** Exported for tests only: the transport's per-call Engine session. */
export { session as dockerSessionForTests };

function session(
  route: Pick<DockerRoute, "origin" | "send"> & Partial<Pick<DockerRoute, "attach">>,
  p: DockerProfile,
  check: Check,
  signal: AbortSignal,
  attested: Check = check,
) {
  const i = p.identity;
  const n = dockerNames(i.deviceId, i.generation);
  async function guard() {
    signal.throwIfAborted();
    await check();
    signal.throwIfAborted();
  }
  function wire(
    method: "GET" | "POST" | "DELETE",
    path: string,
    query: Record<string, string>,
    body?: object,
    auth?: string,
  ) {
    return JSON.stringify({
      origin: route.origin,
      method,
      path: `${API}/${path}`,
      query,
      headers: auth
        ? { "X-Registry-Auth": auth }
        : body
          ? { "Content-Type": "application/json" }
          : {},
      ...(body && { body }),
    });
  }
  /**
   * One Engine request with the call's check (attest and lease) before and after it. Keep both:
   * publish()'s explicit lease checks are only sound because every step passes through here.
   */
  async function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    query: Record<string, string> = {},
    body?: () => object,
    auth?: () => string,
  ) {
    // Sent, and its answer known, before the trailing check: a create this call made is
    // remembered even when that check then fails (the lease was lost meanwhile).
    const result = await sendChecked(method, path, query, body, auth);
    await guard();
    return result;
  }
  async function sendChecked(
    method: "GET" | "POST" | "DELETE",
    path: string,
    query: Record<string, string>,
    body?: () => object,
    auth?: () => string,
  ) {
    await guard();
    const result = await route.send(wire(method, path, query, body?.(), auth?.()), signal);
    // A strictly parsed answer has no prototype: read the own field only.
    const id =
      typeof result === "object" && result !== null && Object.hasOwn(result, "Id")
        ? (result as { Id?: unknown }).Id
        : undefined;
    if (
      method === "POST" &&
      path === "containers/create" &&
      query.name === n.egress &&
      typeof id === "string" &&
      DOCKER_ID.test(id)
    )
      createdEgress.add(id);
    return result;
  }
  /** The Ids of this device's egress proxy that this call's own creates answered (C4b). */
  const createdEgress = new Set<string>();
  /**
   * Removes a container this call created, by its Id, on an attested Engine but without the
   * lease: a call that lost its lease still takes back what it made (fail closed), and a full Id
   * can name nothing a newer holder created.
   */
  async function removeOwn(id: string) {
    // Only what this call itself created for its own device's proxy: never an Id an earlier
    // call, another call or another device's create returned, nor one this call only inspected.
    requireProof(DOCKER_ID.test(id) && createdEgress.has(id));
    signal.throwIfAborted();
    await attested();
    const removed = await route.send(
      wire("DELETE", `containers/${id}`, { force: "true", v: "false" }),
      signal,
    );
    createdEgress.delete(id);
    return removed;
  }
  /** The container by its deterministic name; undefined when the Engine has none. */
  async function inspect(name: string = n.container): Promise<Record<string, unknown> | undefined> {
    const value = await request("GET", `containers/${name}/json`);
    return isGone(value) ? undefined : record(value);
  }
  function verifyVolume(role: VolumeRole, value: unknown) {
    const v = record(value);
    requireProof(
      v.Name === n.volumes[role] &&
        v.Driver === (p.volumeDriver ?? "local") &&
        same(v.Labels, volumeLabels(p, role)) &&
        (p.volumeDriver === undefined
          ? empty(v.Options)
          : same(v.Options, { size: `${p.fileSystem.diskMb ?? p.diskMb}M` })),
    );
  }
  /** Every volume of the file system, checked; FileSystemGoneError when one is missing. */
  async function volumes() {
    for (const role of VOLUME_ROLES) {
      const value = await request("GET", `volumes/${n.volumes[role]}`);
      if (isGone(value))
        throw new FileSystemGoneError(`The device's file system is gone (${role} volume missing).`);
      verifyVolume(role, value);
    }
  }
  /**
   * One short attached exec of the agent as root (spec §2.4, §2.7): the exec is created and its
   * inspect checked against the exact command before the start, which carries the one frame.
   */
  async function agent(
    sub: string,
    fields: Record<string, unknown> = {},
    ids: readonly string[] = [],
  ) {
    // The identity is read live: a create binds its resource ID before the first agent call.
    const resourceId = p.identity.resourceId;
    requireProof(route.attach && DOCKER_ID.test(resourceId));
    // argv carries only opaque IDs (command tags); everything else travels in the frame
    const relay = ["service.open", "service.send", "service.poll", "service.close"].includes(sub);
    requireProof(
      (!relay || ids.length === 1) &&
        ids.every((id) => typeof id === "string" && (relay ? UUID_V4 : TAG_V7).test(id)),
    );
    // A frame with credentials is serialized here, right before its exchange, and never kept.
    const frame = requestFrame({
      ...fields,
      v: FRAME_V,
      agentDigest: p.agentDigest,
    });
    try {
      const created = exactKeys(
        await request("POST", `containers/${n.container}/exec`, {}, () => ({
          Cmd: [AGENT_ENTRY, sub, ...ids],
          User: "0",
          WorkingDir: "/",
          Env: [],
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          Privileged: false,
        })),
        ["Id"],
      );
      const id = created.Id;
      requireProof(typeof id === "string" && DOCKER_ID.test(id));
      const inspected = record(await request("GET", `exec/${id}/json`));
      requireProof(
        inspected.ID === id &&
          inspected.ContainerID === resourceId &&
          inspected.Running === false &&
          inspected.OpenStdin === true &&
          same(inspected.ProcessConfig, {
            tty: false,
            entrypoint: AGENT_ENTRY,
            arguments: [sub, ...ids],
            privileged: false,
            user: "0",
          }),
      );
      await guard();
      const start = JSON.stringify({
        origin: route.origin,
        method: "POST",
        path: `${API}/exec/${id}/start`,
        query: {},
        headers: { "Content-Type": "application/json" },
        body: { Detach: false, Tty: false },
      });
      const stdout = await route.attach(start, frame, signal);
      // The tunnel ended its connection: this attest is the next connection's first exchange.
      await guard();
      return agentResult(sub, stdout);
    } finally {
      frame.fill(0);
    }
  }
  /**
   * Every new incarnation, before any work (spec §2.4, §5): `settle` makes the incarnation and
   * keeps only the live tags, `harden` locks it down, `version` proves the pinned tree.
   */
  async function prepare(live: readonly string[]) {
    const settled = exactKeys(await agent("settle", { now: Date.now(), live: [...live] }), [
      "incarnation",
      "swept",
    ]);
    requireProof(
      typeof settled.incarnation === "string" &&
        settled.incarnation.length > 0 &&
        Number.isSafeInteger(settled.swept),
    );
    const hardened = exactKeys(await agent("harden"), ["hardened", "incarnation"]);
    requireProof(hardened.hardened === true && hardened.incarnation === settled.incarnation);
    const version = exactKeys(await agent("version"), [
      "contract",
      "treeSha256",
      "ptraceScope",
      "workspaceChecked",
    ]);
    requireProof(
      version.contract === CONTRACT &&
        version.treeSha256 === p.agentDigest &&
        version.workspaceChecked === true &&
        (version.ptraceScope === "absent" ||
          (Number.isSafeInteger(version.ptraceScope) && (version.ptraceScope as number) >= 1)),
      "The sandbox agent does not match the pinned version.",
    );
    return settled.incarnation;
  }
  return { n, request, removeOwn, inspect, verifyVolume, volumes, agent, prepare, guard };
}

// Inspect own data descriptors before any await or JSON serialization can hide an override.
function exactStep(value: Step, method: Method, localId: string) {
  requireProof(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === 2,
  );
  const step = Object.getOwnPropertyDescriptor(value, "step");
  const ids = Object.getOwnPropertyDescriptor(value, "localIds");
  requireProof(
    step?.enumerable && step.value === method && ids?.enumerable && Array.isArray(ids.value),
  );
  const refs: unknown[] = ids.value;
  const count = method === "create" || method === "createFileSystem" ? 0 : 1;
  requireProof(
    Object.getPrototypeOf(refs) === Array.prototype &&
      refs.length === count &&
      Reflect.ownKeys(refs).length === count + 1,
  );
  if (count) {
    const only = Object.getOwnPropertyDescriptor(refs, "0");
    requireProof(localId && only?.enumerable && only.value === localId);
  }
}

const FILE_SYSTEM_METHODS = new Set<Method>([
  "createFileSystem",
  "destroyFileSystem",
  "destroyFileSystemByName",
]);

/** The most tags one `kill` names (the SDK's and the agent's bound). */
const MAX_KILL_TAGS = 1000;
/** An environment variable name the agent accepts (its ENV_KEY). */
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A background task's label (`bt_` and six base32 characters): never a path. */
const TASK_ID = /^bt_[a-z2-7]{6}$/;
/** Where a command runs when the call names no directory (the image's HOME). */
const DEFAULT_CWD = "/workspace";
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A command's own fields (spec §2.4 `exec`): the transport enforces the rules it can, refuses the
 * rest before anything is sent. Write roots other than the whole instance cannot be held inside
 * the container, so they refuse (the kernel sends `"instance"` to a provider without an owner);
 * private hosts and outside-sandbox runs are never declared.
 */
function checkCommand(
  op: Extract<DockerWork, { method: "exec" | "startBackground" }>,
  credentials: ExecCredentials,
) {
  const r = op.req;
  requireProof(
    isPlain(r) &&
      typeof r.command === "string" &&
      r.command !== "" &&
      typeof r.tag === "string" &&
      TAG_V7.test(r.tag) &&
      Number.isSafeInteger(r.timeoutMs) &&
      r.timeoutMs > 0 &&
      Number.isSafeInteger(r.maxOutputBytes) &&
      r.maxOutputBytes > 0,
  );
  agentPath(r.cwd ?? DEFAULT_CWD);
  const env = r.env ?? {};
  requireProof(isPlain(env));
  for (const [key, value] of Object.entries(env))
    requireProof(ENV_KEY.test(key) && typeof value === "string" && !value.includes("\0"));
  for (const key of Object.keys(credentials.secretEnv ?? {}))
    requireProof(ENV_KEY.test(key) && !Object.hasOwn(env, key));
  const rules = r.rules;
  requireProof(isPlain(rules) && rules.outsideSandbox !== true);
  requireProof(Array.isArray(rules.privateHosts) && rules.privateHosts.length === 0);
  if (rules.writeRoots !== "instance")
    throw new SandboxScopeDeniedError(
      "This Docker device enforces writes for the whole instance only; the call's write roots cannot be held.",
    );
  if (op.method === "exec") return requireProof(r.background === undefined);
  const b = r.background;
  requireProof(
    isPlain(b) &&
      Object.keys(b).every((key) => ["outputPath", "retainUntilMs", "taskId"].includes(key)) &&
      Number.isSafeInteger(b.retainUntilMs) &&
      typeof b.taskId === "string" &&
      TASK_ID.test(b.taskId),
  );
  agentPath(b.outputPath);
}
function isPlain(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** The network a rules-bearing work publishes, checked before anything is sent; else undefined. */
export function networkOf(op: DockerWork, p: DockerProfile): DockerNetwork | undefined {
  switch (op.method) {
    case "create":
      return { publicNetwork: op.publicNetwork, networkFence: p.identity.fence };
    case "exec":
    case "startBackground":
      return { publicNetwork: op.req.rules?.publicNetwork, networkFence: op.networkFence };
    case "resume":
    case "readFile":
    case "writeFile":
    case "stat":
      return { publicNetwork: op.publicNetwork, networkFence: op.networkFence };
    default:
      return undefined;
  }
}

/** The work's own fields, checked before anything is sent. */
function checkWork(
  op: DockerWork,
  p: DockerProfile,
  credentials: ExecCredentials = {},
  skillsSync?: true,
) {
  requireProof(
    !("skillsSync" in op) &&
      (skillsSync === undefined || (skillsSync === true && op.method === "writeFile")),
  );
  const network = networkOf(op, p);
  if (network) {
    requireProof(
      typeof network.networkFence === "string" &&
        FENCE.test(network.networkFence) &&
        Number.isSafeInteger(Number(network.networkFence)),
    );
    const body = dockerEgressBody(p, egressRules(p, network.publicNetwork), network.networkFence);
    // The guard's and HAProxy's body limit: a list that cannot be sent refuses here, actionably.
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_CREATE_BODY)
      throw new SandboxScopeDeniedError(
        "The network allowlist is too long for this Docker device's egress proxy; shorten it.",
      );
  }
  const n = dockerNames(p.identity.deviceId, p.identity.generation);
  const created = p.identity.resourceId !== "";
  switch (op.method) {
    case "createFileSystem":
    case "destroyFileSystem":
      return;
    case "create":
      return requireProof(!created);
    case "destroyByName":
    case "destroyFileSystemByName":
      // Both name the device: its file system name (`cap-device-<id>`). The container's name
      // follows from the device and this instance's generation (dockerNames).
      requireProof(op.name === n.fileSystem);
      if (op.method === "destroyFileSystemByName") return;
      return requireProof(op.fence === null || FENCE.test(op.fence));
    case "destroy":
      return requireProof(created && (op.fence === null || FENCE.test(op.fence)));
    case "resume":
      return requireProof(
        created &&
          Array.isArray(op.live) &&
          op.live.length <= 4096 &&
          op.live.every((tag) => typeof tag === "string" && SANDBOX_TAG_RE.test(tag)),
      );
    case "suspend":
      return requireProof(created);
    case "readFile":
      agentPath(op.path);
      return requireProof(
        created && Number.isSafeInteger(op.maxBytes) && op.maxBytes >= 0 && op.maxBytes <= MAX_READ,
      );
    case "writeFile":
      agentPath(op.path);
      requireProof(created && op.bytes instanceof Uint8Array);
      if (skillsSync !== undefined)
        requireProof(
          skillsSync === true && op.path.startsWith("/skills/"),
          "Skills preparation requires a file below /skills/.",
        );
      if (op.writeRoots !== "instance") {
        requireProof(Array.isArray(op.writeRoots));
        for (const root of op.writeRoots) agentPath(root);
        if (!op.writeRoots.some((root) => under(op.path, root)))
          throw new SandboxScopeDeniedError(`${op.path} is outside the call's write roots.`);
      }
      return;
    case "stat":
    case "scan":
      agentPath(op.path);
      return requireProof(created);
    case "list":
      agentPath(op.path);
      return requireProof(
        created &&
          Number.isSafeInteger(op.limit) &&
          op.limit >= 0 &&
          op.limit <= MAX_DEVICE_LIST_ENTRIES,
      );
    case "exec":
    case "startBackground":
      requireProof(created);
      return checkCommand(op, credentials);
    case "backgroundStatus":
      return requireProof(created && typeof op.tag === "string" && TAG_V7.test(op.tag));
    case "backgroundTail":
      return requireProof(
        created &&
          typeof op.tag === "string" &&
          TAG_V7.test(op.tag) &&
          Number.isSafeInteger(op.fromByte) &&
          op.fromByte >= 0 &&
          Number.isSafeInteger(op.maxBytes) &&
          op.maxBytes >= DEVICE_BACKGROUND_TAIL_MIN_BYTES &&
          op.maxBytes <= DEVICE_BACKGROUND_TAIL_MAX_BYTES,
      );
    case "kill":
      return requireProof(
        created &&
          Array.isArray(op.tags) &&
          op.tags.length >= 1 &&
          op.tags.length <= MAX_KILL_TAGS &&
          op.tags.every((tag) => typeof tag === "string" && TAG_V7.test(tag)) &&
          new Set(op.tags).size === op.tags.length,
      );
    default:
      throw new DockerTransportRefusal("Unsupported Docker operation");
  }
}

/** A file name's bound (one path segment on Linux). */
const NAME_MAX = 255;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the C0 and C1 controls are the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the C0 and C1 controls are the point
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;

function fileValue(op: DockerWork, value: unknown): DockerValue {
  switch (op.method) {
    case "readFile": {
      const v = record(value);
      if (v.bytes === null && Object.keys(v).length === 1) return null;
      const r = exactKeys(v, ["bytes", "truncated"]);
      requireProof(typeof r.truncated === "boolean");
      return { data: base64(r.bytes, op.maxBytes), truncated: r.truncated };
    }
    case "writeFile":
      requireProof(same(value, { written: op.bytes.length }));
      return null;
    case "stat": {
      if (value === null) return null;
      const r = exactKeys(value, ["size", "isDir"]);
      requireProof(Number.isSafeInteger(r.size) && (r.size as number) >= 0);
      requireProof(typeof r.isDir === "boolean");
      return { size: r.size as number, isDir: r.isDir };
    }
    case "list": {
      if (value === null) return null;
      const r = exactKeys(value, ["entries", "truncated"]);
      requireProof(
        typeof r.truncated === "boolean" &&
          Array.isArray(r.entries) &&
          r.entries.length <= op.limit,
      );
      const entries = (r.entries as unknown[]).map((entry) => {
        const e = exactKeys(entry, ["name", "isDir"]);
        requireProof(
          typeof e.name === "string" &&
            e.name !== "" &&
            e.name !== "." &&
            e.name !== ".." &&
            !e.name.includes("/") &&
            !CONTROL.test(e.name) &&
            Buffer.byteLength(e.name) <= NAME_MAX &&
            typeof e.isDir === "boolean",
        );
        return { name: e.name, isDir: e.isDir };
      });
      return { entries, truncated: r.truncated };
    }
    case "scan": {
      requireProof(Array.isArray(value) && value.length <= MAX_DEVICE_SCAN_RESULTS);
      return (value as unknown[]).map((entry) => {
        const e = exactKeys(entry, ["path", "suggestedName"]);
        requireProof(typeof e.path === "string" && typeof e.suggestedName === "string");
        agentPath(e.path);
        // A display name the agent suggests: control characters dropped, one plain segment.
        const name = e.suggestedName.replace(CONTROLS, "");
        requireProof(
          under(e.path, op.path) &&
            name !== "" &&
            !name.includes("/") &&
            !name.includes("..") &&
            Buffer.byteLength(name) <= NAME_MAX,
        );
        return { path: e.path, suggestedName: name };
      });
    }
    default:
      throw new DockerTransportRefusal();
  }
}

/** The verb and frame fields of a file method (image contract v2). */
function fileFrame(op: DockerWork, skillsSync?: true): [string, Record<string, unknown>] {
  switch (op.method) {
    case "readFile":
      return ["file.read", { path: op.path, maxBytes: op.maxBytes }];
    case "writeFile":
      return [
        skillsSync === true ? "skills.sync" : "file.write",
        { path: op.path, bytes: Buffer.from(op.bytes).toString("base64") },
      ];
    case "stat":
      return ["file.stat", { path: op.path }];
    case "list":
      return ["list", { path: op.path, limit: op.limit }];
    case "scan":
      return ["scan", { path: op.path }];
    default:
      throw new DockerTransportRefusal();
  }
}

/** Resolve the command inputs once for both the preflight and the actual frame. */
function commandFrame(
  op: Extract<DockerWork, { method: "exec" | "startBackground" }>,
  credentials: ExecCredentials,
  network: Record<string, string>,
) {
  const r = op.req;
  return {
    runAs: "sandbox",
    command: r.command,
    cwd: r.cwd ?? DEFAULT_CWD,
    env: { ...(r.env ?? {}), ...resolveEnv(credentials.secretEnv) },
    timeoutMs: r.timeoutMs,
    maxOutputBytes: r.maxOutputBytes,
    network: { env: network },
    ...(credentials.secureInput !== undefined && { stdin: encodeInput(credentials.secureInput()) }),
    ...(r.background && {
      background: {
        outputPath: r.background.outputPath,
        retainUntilMs: r.background.retainUntilMs,
        taskId: r.background.taskId,
      },
    }),
  };
}

/** `exec` / `background.start`: the command's identity under its root supervisor. */
function acceptedValue(value: unknown) {
  const r = exactKeys(value, [
    "accepted",
    "pid",
    "startTime",
    "bootId",
    "incarnation",
    "startedAt",
  ]);
  requireProof(
    typeof r.accepted === "boolean" &&
      Number.isSafeInteger(r.pid) &&
      (r.pid as number) > 0 &&
      Number.isSafeInteger(r.startTime) &&
      (r.startTime as number) >= 0 &&
      typeof r.bootId === "string" &&
      r.bootId.length > 0 &&
      r.bootId.length <= 64 &&
      typeof r.incarnation === "string" &&
      r.incarnation.length > 0 &&
      typeof r.startedAt === "string" &&
      ISO_TIME.test(r.startedAt),
  );
  return { accepted: r.accepted as boolean, startedAt: r.startedAt as string };
}

/** `status` (a sandbox verb: untrusted data, for the model and the device page only). */
function statusValue(value: unknown): ExecStatus {
  const r = record(value);
  const keys = Object.keys(r);
  const allowed = (extra: readonly string[]) =>
    keys.every((key) => key === "state" || extra.includes(key));
  const started =
    r.startedAt === undefined || (typeof r.startedAt === "string" && ISO_TIME.test(r.startedAt));
  switch (r.state) {
    case "running":
      requireProof(allowed(["startedAt"]) && started);
      return { state: "running" };
    case "exited": {
      requireProof(allowed(["exitCode", "startedAt", "timedOut", "finishedAt"]) && started);
      const code = r.exitCode;
      requireProof(
        Object.hasOwn(r, "exitCode") &&
          (code === null ||
            (Number.isSafeInteger(code) && (code as number) >= 0 && (code as number) <= 255)),
      );
      requireProof(r.timedOut === undefined || (r.timedOut === true && code === null));
      requireProof(
        r.finishedAt === undefined ||
          (typeof r.finishedAt === "string" && ISO_TIME.test(r.finishedAt)),
      );
      return {
        state: "exited",
        exitCode: code as number | null,
        ...(r.timedOut === true && { timedOut: true as const }),
      };
    }
    case "too_old":
    case "unknown":
      requireProof(keys.length === 1);
      return { state: r.state };
    default:
      throw new DockerTransportRefusal();
  }
}

/** `tail`: one window of the combined output, from `offset`, at most `maxBytes` of it. */
function tailValue(value: unknown, offset: number, maxBytes: number) {
  const r = exactKeys(value, ["chunks", "next", "done", "truncated"]);
  requireProof(
    Array.isArray(r.chunks) &&
      r.chunks.length <= maxBytes &&
      Number.isSafeInteger(r.next) &&
      (r.next as number) >= offset &&
      (r.next as number) - offset <= maxBytes &&
      typeof r.done === "boolean" &&
      typeof r.truncated === "boolean",
  );
  const out = { stdout: "", stderr: "" };
  let bytes = 0;
  for (const chunk of r.chunks as unknown[]) {
    const c = exactKeys(chunk, ["stream", "text"]);
    requireProof((c.stream === "stdout" || c.stream === "stderr") && typeof c.text === "string");
    out[c.stream] += c.text;
    bytes += Buffer.byteLength(c.text as string);
  }
  // Decoding replaces an invalid byte with U+FFFD (3 bytes): never more than 3 per byte read.
  requireProof(bytes <= 3 * ((r.next as number) - offset));
  if (r.next === offset) requireProof(bytes === 0);
  return {
    ...out,
    next: r.next as number,
    done: r.done as boolean,
    truncated: r.truncated as boolean,
  };
}

/** `kill`: `stopped` and `killed` (a subset of it) name only the requested tags. */
function killValue(value: unknown, tags: readonly string[]) {
  const r = exactKeys(value, ["killed", "stopped"]);
  const subset = (list: unknown, of: readonly string[]) =>
    Array.isArray(list) &&
    list.every((tag) => typeof tag === "string" && of.includes(tag)) &&
    new Set(list).size === list.length;
  requireProof(subset(r.stopped, tags));
  requireProof(subset(r.killed, r.stopped as string[]));
  return { killed: [...(r.killed as string[])], stopped: [...(r.stopped as string[])] };
}

/** A pull's last progress line names the exact pinned reference. */
function pulled(value: unknown, image: string) {
  const status = record(value).status;
  requireProof(
    status === `Status: Downloaded newer image for ${image}` ||
      status === `Status: Image is up to date for ${image}`,
  );
}

/** How long past its own time limit a foreground command may take to be reported ended. */
const EXEC_SETTLE_MS = 30_000;
/** The status poll's first and longest pause. */
const POLL_FIRST_MS = 50;
const POLL_MAX_MS = 1000;

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** A single host-authorized transition consumes its reference synchronously.
 * All intermediate engine steps are private to the transition. */
export function dockerTransport(
  host: DockerRoute,
  profile: DockerProfile,
  bound: BoundDeviceCall<Method>,
  work: DockerWork,
  localId: string,
  skillsSync?: true,
): DeviceTransport<Method, Step, { value: DockerValue }> {
  const route = { ...host };
  const p = structuredClone(profile);
  // Keep the host's pinned command input functions apart from cloned work.
  // Only command preflight reads them.
  const { secretEnv, secureInput, ...fields } = work as DockerWork & ExecCredentials;
  const credentials: ExecCredentials = {
    ...(secretEnv !== undefined && { secretEnv }),
    ...(secureInput !== undefined && { secureInput }),
  };
  const op = structuredClone(fields) as DockerWork;
  const i = p.identity;
  let used = false;
  return {
    async dispatch(call, step) {
      requireProof(!used && bound === call && op.method === call.method);
      exactStep(step, op.method, localId);
      used = true;
      validate(route, p, FILE_SYSTEM_METHODS.has(op.method));
      checkWork(op, p, credentials, skillsSync);
      const names = dockerNames(i.deviceId, i.generation);
      const fs = FILE_SYSTEM_METHODS.has(op.method);
      requireProof(
        call.orgId === i.orgId &&
          call.deviceId === i.deviceId &&
          call.provider === i.provider &&
          call.generation === (fs ? p.fileSystem.allocationId : i.allocationId) &&
          // The ledger binds the file system to its name and the instance to its Docker ID; a
          // create has no ID yet and names its container.
          call.instanceId ===
            (fs
              ? names.fileSystem
              : op.method === "create" || op.method === "destroyByName"
                ? names.container
                : i.resourceId),
      );
      const { signal } = call;
      let ready = false;
      async function attested() {
        const proof = await route.attest(signal);
        requireProof(
          proof &&
            proof.engineId === route.engineId &&
            proof.deploymentId === route.deploymentId &&
            proof.origin === route.origin &&
            proof.image === p.image &&
            proof.runtime === p.runtime &&
            typeof proof.imagesReady === "boolean",
        );
        ready = proof.imagesReady;
      }
      async function check() {
        await attested();
        await call.check();
        requireProof(performance.now() < call.parentDeadline);
      }
      const s = session(route, p, check, signal, attested);
      async function bind(allocation: string, id: string) {
        await s.guard();
        requireProof((await route.bind(allocation, id, signal)) === true);
        await s.guard();
      }
      /** The running instance for work: a paused one is started first (SDK auto-start). */
      async function running(): Promise<void> {
        const info = await s.inspect();
        if (!info) throw new SandboxGoneError("The device's instance is gone.");
        const state = checkContainer(info, p);
        if (state === "running") return;
        // The route starts only a container it created; a stopped one is replaced by the kernel.
        if (state !== "paused") throw new SandboxGoneError("The device's instance is not running.");
        requireProof((await s.request("POST", `containers/${names.container}/unpause`)) === null);
        const after = await s.inspect();
        requireProof(after && checkContainer(after, p) === "running");
      }
      /** The instance's labels before a removal: ours, and not fenced past this call. */
      function removable(info: Record<string, unknown>, fence: string | null, id?: string) {
        const labels = record(record(info.Config).Labels);
        requireProof(
          info.Name === `/${names.container}` &&
            labels.owner === "kernel" &&
            labels.device === `cap-device-${i.deviceId}` &&
            labels.role === "instance" &&
            labels.binding === i.allocationId &&
            labels.generation === i.generation &&
            typeof labels.fence === "string" &&
            FENCE.test(labels.fence) &&
            (id === undefined || info.Id === id),
        );
        if (fence !== null && Number(labels.fence) > Number(fence))
          throw new StaleFenceError("A newer holder owns this instance.", {
            current: Number(labels.fence),
          });
      }
      /**
       * After a started instance's prepare refused: remove it in the same dispatch, so no method
       * ever works against an agent that was not settled, hardened and proven (#2312 C4a review).
       * The prepare's refusal is what the caller sees; a removal that cannot be sent leaves the
       * name to the kernel's owed destroy, and the agent refuses hardened verbs meanwhile.
       */
      async function preparedOrRemoved(live: readonly string[]) {
        let incarnation: string;
        try {
          incarnation = await s.prepare(live);
        } catch (error) {
          try {
            const path = `containers/${names.container}`;
            requireProof((await s.request("DELETE", path, { force: "true", v: "false" })) === null);
            requireProof(isGone(await s.request("GET", `${path}/json`)));
          } catch {
            // The refusal above stands either way.
          }
          throw error;
        }
        // Losing the kernel fence or database after a proven prepare is not an
        // agent failure. Preserve the instance and its outstanding service stops.
        await route.verifiedIncarnation?.(incarnation);
      }
      async function removeContainer(fence: string | null, id?: string) {
        const info = await s.inspect();
        if (!info) return;
        removable(info, fence, id);
        const path = `containers/${names.container}`;
        requireProof((await s.request("DELETE", path, { force: "true", v: "false" })) === null);
        requireProof(isGone(await s.request("GET", `${path}/json`)));
      }
      /** The published proxy, refused when a newer holder published it (before any removal). */
      async function publishedProxy(fence: string | null) {
        const found = await s.inspect(names.egress);
        if (!found) return undefined;
        const current = checkEgress(found, stopProfile(found, p));
        if (fence !== null && Number(current.fence) > Number(fence))
          throw new StaleFenceError("A newer holder published this device's network.", {
            current: Number(current.fence),
          });
        return current;
      }
      /** The device's egress proxy (fenced like the instance) and internal network, if present. */
      async function removeNetwork(fence: string | null) {
        if (await publishedProxy(fence)) {
          const path = `containers/${names.egress}`;
          requireProof((await s.request("DELETE", path, { force: "true", v: "false" })) === null);
          requireProof(isGone(await s.request("GET", `${path}/json`)));
        }
        const path = `networks/${names.network}`;
        const value = await s.request("GET", path);
        if (isGone(value)) return;
        checkNetwork(value, names.network, p, true);
        requireProof((await s.request("DELETE", path)) === null);
        requireProof(isGone(await s.request("GET", path)));
      }

      /** A network, created when missing (only by a publication), then checked on inspect. */
      async function ensureNetwork(name: string, internal: boolean) {
        const path = `networks/${name}`;
        let value = await s.request("GET", path);
        if (isGone(value)) {
          const created = record(
            await s.request("POST", "networks/create", {}, () =>
              internal ? dockerInternalNetworkBody(i.deviceId) : dockerEgressNetworkBody(name),
            ),
          );
          requireProof(
            typeof created.Id === "string" &&
              Object.keys(created).every((key) => key === "Id" || key === "Warning"),
          );
          value = await s.request("GET", path);
        }
        checkNetwork(value, name, p, internal);
      }
      /** A started egress proxy: running, then healthy within EGRESS_READY_MS. */
      async function egressReady(id: string) {
        const until = performance.now() + EGRESS_READY_MS;
        for (let wait = POLL_FIRST_MS; ; wait = Math.min(2 * wait, POLL_MAX_MS)) {
          const info = await s.inspect(names.egress);
          requireProof(info && info.Id === id);
          const state = checkEgress(info, p);
          requireProof(state.state === "running", "The device's egress proxy stopped.");
          const health = healthOf(state.health);
          if (health === "healthy") return state;
          requireProof(
            health === "starting" && performance.now() < until,
            "The device's egress proxy did not become ready.",
          );
          await pause(wait, signal);
        }
      }
      /**
       * The instance network of a rules-bearing call (SDK instance network; #2312 C4b, option B):
       * the published proxy is compared with the call's rules and fence. A higher published fence
       * is stale for this call. Equal rules and fence on a serving proxy leave it as it is. Any
       * other difference is published only by the device's exclusive holder: delete, create and
       * start with the call's rules and fence, the lease checked right before. A shared call
       * refuses typed instead, before anything but inspects was sent, and the kernel upgrades
       * once. A narrowing deletes the proxy, so every open connection ends with it; while it is
       * absent the instance, on its internal network alone, has no egress path at all.
       */
      async function publish({ publicNetwork, networkFence: fence }: DockerNetwork) {
        const rules = egressRules(p, publicNetwork);
        const env = egressEnv(p, rules, fence);
        const digest = rulesDigest(p, rules);
        const found = await s.inspect(names.egress);
        const current = found && checkEgress(found, p);
        if (current && Number(current.fence) > Number(fence))
          throw new StaleFenceError("A newer holder published this device's network.", {
            current: Number(current.fence),
          });
        if (
          current &&
          current.fence === fence &&
          current.rules === digest &&
          same(current.env, env) &&
          current.state === "running" &&
          healthOf(current.health) === "healthy"
        )
          return current;
        if (call.exclusive !== true) throw new NetworkRepublishRequiredError(publicNetwork, fence);
        await ensureNetwork(p.egress.network, false);
        await ensureNetwork(names.network, true);
        const path = `containers/${names.egress}`;
        // The explicit `call.check()`s below (before the delete, before the create, after the
        // create, after the healthy wait) repeat what `s.request` already does: it checks the
        // lease before and after every Engine request. They are acceptable as written only
        // because that per-request check covers each step; it must never be removed or
        // "simplified" on the strength of these.
        const raced = () =>
          new StaleFenceError("Another holder republished this device's network meanwhile.");
        if (found) {
          // The proxy this call inspected, by its Id: a lease lost after the check can remove
          // only that one, never a newer holder's proxy under the same name.
          const old = found.Id;
          requireProof(typeof old === "string" && DOCKER_ID.test(old));
          await call.check();
          const removed = await s.request("DELETE", `containers/${old}`, {
            force: "true",
            v: "false",
          });
          if (isGone(removed)) throw raced();
          requireProof(removed === null);
          if (await s.inspect(names.egress)) throw raced();
        }
        await call.check();
        const created = exactKeys(
          await s.request("POST", "containers/create", { name: names.egress }, () =>
            dockerEgressBody(p, rules, fence),
          ),
          ["Id", "Warnings"],
        );
        const id = created.Id;
        requireProof(typeof id === "string" && DOCKER_ID.test(id));
        try {
          requireProof(created.Warnings === null || Array.isArray(created.Warnings));
          // The profile constants on inspect, before the start (spec §2.3).
          const made = await s.inspect(names.egress);
          requireProof(made && made.Id === id);
          const before = checkEgress(made, p);
          requireProof(
            before.state === "created" &&
              before.fence === fence &&
              before.rules === digest &&
              same(before.env, env),
          );
          await call.check();
          requireProof((await s.request("POST", `${path}/start`)) === null);
          const serving = await egressReady(id);
          await call.check();
          return serving;
        } catch (error) {
          // Fail closed: the proxy this call created goes, by its Id; the device then has no
          // egress until the next publication. Best effort: a dead route leaves it to that one.
          await s.removeOwn(id).catch(() => undefined);
          throw error;
        }
      }

      async function prepareCommand(
        command: Extract<DockerWork, { method: "exec" | "startBackground" }>,
      ) {
        // Publication can replace the proxy. Reserve the longest possible IPv4 spelling
        // before any publication, then serialize again with the actual address at attach.
        const fields = commandFrame(command, credentials, proxyEnv("255.255.255.255"));
        checkFrameSize(
          Buffer.byteLength(canonicalJson({ ...fields, v: FRAME_V, agentDigest: p.agentDigest })),
        );
        const { address } = await publish(networkOf(command, p) as DockerNetwork);
        requireProof(
          typeof address === "string" && isIPv4(address),
          "The device's egress proxy has no internal IPv4 address.",
        );
        const network = await s.request("GET", `networks/${names.network}`);
        checkNetwork(network, names.network, p, true);
        requireProof(
          matchesDeviceSubnet(address, network),
          "The proxy needs a usable IPv4 address in the device's internal subnet.",
        );
        fields.network.env = proxyEnv(address);
        return fields;
      }

      /** Whether the instance runs now, without starting it (status, tail and kill never do). */
      async function live(): Promise<boolean> {
        const info = await s.inspect();
        if (!info) throw new SandboxGoneError("The device's instance is gone.");
        return checkContainer(info, op.method === "kill" ? stopProfile(info, p) : p) === "running";
      }
      // The route sends only the pinned images' pulls while either is missing (C3): they come
      // first, whatever the method, except a kill: an owed stop never waits on a registry.
      await s.guard();
      if (!ready && op.method !== "kill") {
        for (const image of [p.image, p.egressImage])
          pulled(
            await s.request("POST", "images/create", { fromImage: image }, undefined, () =>
              route.secret("registryAuth"),
            ),
            image,
          );
        requireProof(ready, "The pinned images are still missing after their pull.");
      }
      switch (op.method) {
        case "createFileSystem": {
          for (const role of VOLUME_ROLES) {
            const created = await s.request("POST", "volumes/create", {}, () => ({
              Name: names.volumes[role],
              Labels: volumeLabels(p, role),
              Driver: p.volumeDriver ?? "local",
              ...(p.volumeDriver !== undefined && {
                DriverOpts: { size: `${p.fileSystem.diskMb ?? p.diskMb}M` },
              }),
            }));
            // Docker answers an existing volume of the name as it is: only ours passes.
            s.verifyVolume(role, created);
          }
          await s.volumes();
          await bind(p.fileSystem.allocationId, names.fileSystem);
          return { value: { name: names.fileSystem } };
        }
        case "destroyFileSystem":
        case "destroyFileSystemByName": {
          for (const role of VOLUME_ROLES) {
            const path = `volumes/${names.volumes[role]}`;
            const value = await s.request("GET", path);
            if (isGone(value)) continue;
            s.verifyVolume(role, value);
            requireProof((await s.request("DELETE", path)) === null);
            requireProof(isGone(await s.request("GET", path)));
          }
          return { value: null };
        }
        case "create": {
          const image = record(await s.request("GET", `images/${p.image}/json`));
          const config = record(image.Config);
          requireProof(
            Array.isArray(image.RepoDigests) &&
              image.RepoDigests.includes(p.image) &&
              empty(config.Entrypoint) &&
              empty(config.Volumes),
          );
          await s.volumes();
          requireProof(!(await s.inspect()), "An instance already exists under this name.");
          // The network first: the instance's first process finds only the call's rules.
          await publish(networkOf(op, p) as DockerNetwork);
          await ensureNetwork(names.network, true);
          const created = exactKeys(
            await s.request("POST", "containers/create", { name: names.container }, () =>
              dockerContainerBody(p),
            ),
            ["Id", "Warnings"],
          );
          const resourceId = created.Id;
          requireProof(typeof resourceId === "string" && DOCKER_ID.test(resourceId));
          requireProof(created.Warnings === null || Array.isArray(created.Warnings));
          await bind(i.allocationId, resourceId);
          p.identity = { ...i, resourceId };
          const info = await s.inspect();
          requireProof(info && checkContainer(info, p) === "created");
          // A volume removed between the check and the create comes back empty and unlabelled.
          await s.volumes();
          requireProof((await s.request("POST", `containers/${names.container}/start`)) === null);
          const started = await s.inspect();
          requireProof(started && checkContainer(started, p) === "running");
          await preparedOrRemoved([]);
          return { value: { resourceId } };
        }
        case "resume": {
          const info = await s.inspect();
          if (!info) return { value: "gone" };
          const state = checkContainer(info, p);
          // A stopped container is only started by the route that created it (C3): replaced.
          if (state === "created" || state === "exited") return { value: "gone" };
          // Before an unpause: a resumed process finds only the call's rules.
          await publish(op);
          if (state === "paused") {
            requireProof(
              (await s.request("POST", `containers/${names.container}/unpause`)) === null,
            );
            const after = await s.inspect();
            requireProof(after && checkContainer(after, p) === "running");
          }
          await preparedOrRemoved(op.live);
          return { value: "resumed" };
        }
        case "suspend": {
          const info = await s.inspect();
          if (!info) return { value: null };
          const existing = stopProfile(info, p);
          if (checkContainer(info, existing) !== "running") return { value: null };
          requireProof((await s.request("POST", `containers/${names.container}/pause`)) === null);
          const after = await s.inspect();
          requireProof(after && checkContainer(after, existing) === "paused");
          return { value: null };
        }
        // The network goes with the instance (its fence's high-water mark too: the kernel's
        // generation fences across a replacement).
        case "destroy":
          await publishedProxy(op.fence);
          await removeContainer(op.fence, i.resourceId);
          await removeNetwork(op.fence);
          return { value: null };
        case "destroyByName":
          await publishedProxy(op.fence);
          await removeContainer(op.fence);
          await removeNetwork(op.fence);
          return { value: null };
        case "exec": {
          const fields = await prepareCommand(op);
          await running();
          return followCommand(op, fields, s.agent, signal);
        }
        case "startBackground": {
          const fields = await prepareCommand(op);
          await running();
          const tag = op.req.tag;
          const started = acceptedValue(await s.agent("background.start", fields, [tag]));
          return { value: { startedAt: started.startedAt } };
        }
        case "backgroundStatus":
          // Not running: nothing runs in it; the outcome is unknown and never rerun (SDK).
          if (!(await live())) return { value: { state: "exited", exitCode: null } };
          return { value: statusValue(await s.agent("status", {}, [op.tag])) };
        case "backgroundTail": {
          if (!(await live()))
            return { value: { stdout: "", stderr: "", nextByte: op.fromByte, truncated: false } };
          const w = tailValue(
            await s.agent("tail", { offset: op.fromByte, maxBytes: op.maxBytes }, [op.tag]),
            op.fromByte,
            op.maxBytes,
          );
          return {
            value: { stdout: w.stdout, stderr: w.stderr, nextByte: w.next, truncated: w.truncated },
          };
        }
        case "kill":
          // A paused or stopped instance runs nothing now: no tag is acknowledged, the kill stays
          // owed (a resume's settle keeps only the live tags).
          if (!(await live())) return { value: { killed: [], stopped: [] } };
          return {
            value: killValue(await s.agent("kill", { tags: [...op.tags] }, op.tags), op.tags),
          };
        default: {
          const network = networkOf(op, p);
          if (network) await publish(network);
          await running();
          const [sub, fields] = fileFrame(op, skillsSync);
          return { value: fileValue(op, await s.agent(sub, fields)) };
        }
      }
    },
  };
}

function stopAttempt(
  host: StopRoute,
  profile: DockerProfile,
  retirement?: RetirementRoute["authorizeRetirement"],
): StopTransport {
  const route = { ...host };
  const p = structuredClone(profile);
  const i = p.identity;
  return {
    async stop(target, parent, track) {
      const linked = linkSignals([parent]);
      const { signal } = linked;
      linked.deadline(10000);
      const deadline = performance.now() + 10000;
      async function run() {
        validate(route, p);
        requireProof(DOCKER_ID.test(i.resourceId));
        const names = dockerNames(i.deviceId, i.generation);
        const t = target.transport;
        requireProof(
          t.kind === "docker" &&
            t.cleanupCredentialRef === route.cleanupCredentialRef &&
            target.instanceId === i.resourceId &&
            t.resourceId === i.resourceId &&
            target.provider === i.provider &&
            target.generation === i.generation &&
            target.orgId === i.orgId &&
            target.deviceId === i.deviceId &&
            t.allocationId === i.allocationId &&
            t.engineId === i.engineId &&
            t.deploymentId === i.deploymentId,
        );
        const expected = {
          role: i.role,
          fence: i.fence,
          orgId: target.orgId,
          provider: target.provider,
          deviceId: target.deviceId,
          generation: target.generation,
          allocationId: t.allocationId,
          resourceId: t.resourceId,
          engineId: t.engineId,
          deploymentId: t.deploymentId,
        };
        // Services are capability_missing until F1: only shutdowns and owed kills are stopped.
        const obligation = target.obligation;
        // A retirement removes the instance: only a shutdown precedes it.
        requireProof(!retirement || obligation.kind === "shutdown");
        requireProof(
          obligation.kind === "shutdown" ||
            (obligation.kind === "kill" &&
              TAG_V7.test(obligation.tag) &&
              !!obligation.operationId &&
              !!obligation.executionId),
        );
        const s = session(
          route,
          p,
          async () => {
            const proof = await route.attest(signal);
            requireProof(
              proof &&
                proof.engineId === route.engineId &&
                proof.deploymentId === route.deploymentId &&
                proof.origin === route.origin,
            );
            if (retirement) requireProof((await retirement(target, signal)) === true);
            await target.check();
            requireProof(performance.now() < deadline);
          },
          signal,
        );
        const path = `containers/${names.container}`;
        /** Running (paused counts), stopped, or gone; the identity must be the recorded one. */
        async function state(): Promise<"running" | "paused" | "stopped" | "gone"> {
          const info = await s.inspect();
          if (!info) return "gone";
          assertDockerStopIdentity(p.identity, expected, {
            engineId: route.engineId,
            deploymentId: route.deploymentId,
            Id: typeof info.Id === "string" ? info.Id : "",
            Config: { Labels: record(record(info.Config).Labels) },
          });
          requireProof(info.Name === `/${names.container}`);
          const st = record(info.State);
          requireProof(typeof st.Running === "boolean" && typeof st.Paused === "boolean");
          return st.Paused ? "paused" : st.Running ? "running" : "stopped";
        }
        let now = await state();
        if (now === "paused") {
          requireProof((await s.request("POST", `${path}/unpause`)) === null);
          now = await state();
        }
        if (obligation.kind === "kill") {
          // The tag's root supervisor stops its whole tree and tombstones the tag; a stopped or
          // gone instance runs nothing. The host's stop proof settles it either way.
          if (now === "running") {
            const killed = killValue(
              await s.agent("kill", { tags: [obligation.tag] }, [obligation.tag]),
              [obligation.tag],
            );
            requireProof(
              killed.stopped.includes(obligation.tag),
              "The sandbox agent did not stop the command.",
            );
          }
          requireProof((await route.verifyStop(target, signal)) === true);
          await s.guard();
          return { target, descendantsExited: true, admissionFenced: true } as const;
        }
        if (now === "running") {
          requireProof(
            (await s.request("POST", `${path}/stop`, { t: String(STOP_SECONDS) })) === null,
          );
          now = await state();
          if (now === "running") {
            requireProof((await s.request("POST", `${path}/kill`)) === null);
            now = await state();
          }
        }
        requireProof(now === "stopped" || now === "gone");
        requireProof((await route.verifyStop(target, signal)) === true);
        await s.guard();
        if (retirement && now === "stopped") {
          requireProof((await s.request("DELETE", path, { v: "false" })) === null);
          requireProof(isGone(await s.request("GET", `${path}/json`)));
        }
        // The device's egress proxy goes with a retirement, before it settles (#2312 C4b):
        // idempotent (a missing one is done), so a retried retirement or a later destroy finds
        // it gone. A newer instance of the device then has no egress until its next publication
        // (fail closed).
        if (retirement) {
          const egress = `containers/${names.egress}`;
          const found = await s.inspect(names.egress);
          if (found) {
            const labels = record(record(found.Config).Labels);
            requireProof(
              found.Name === `/${names.egress}` &&
                labels.owner === "kernel" &&
                labels.device === `cap-device-${i.deviceId}` &&
                labels.role === "egress",
            );
            const removed = await s.request("DELETE", egress, { force: "true", v: "false" });
            requireProof(removed === null || isGone(removed));
            requireProof(isGone(await s.request("GET", `${egress}/json`)));
          }
        }
        return { target, descendantsExited: true, admissionFenced: true } as const;
      }
      try {
        signal.throwIfAborted();
        const timeout = new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("Docker stop interrupted")), {
            once: true,
          }),
        );
        const pending = run();
        track?.(pending);
        return await Promise.race([pending, timeout]);
      } finally {
        linked.dispose();
      }
    },
  };
}

/** The stop transport by the instance's deterministic name. */
export function dockerStopTransport(route: StopRoute, profile: DockerProfile): StopTransport {
  return stopAttempt(route, profile);
}

/** Separate host-only capability. Ordinary stops cannot request retirement. Volumes are kept. */
export function retireDockerInstance(
  route: RetirementRoute,
  profile: DockerProfile,
  target: StopTarget,
  signal: AbortSignal,
) {
  return stopAttempt(route, profile, route.authorizeRetirement).stop(target, signal);
}

/**
 * The capability set the transport enforces (spec §2.1, Must fix 8). The host replaces the child's
 * declarations with it; a revision that claims more is refused at admission.
 */
export const DOCKER_TRANSPORT_DECLARATIONS = {
  owner: false,
  outsideSandbox: false,
  privateHosts: false,
  egressAllowlist: true,
  hostServices: false,
} as const;

export const dockerServiceMethods: ReadonlySet<string> = new Set([
  "ensureService",
  "serviceStatus",
  "stopService",
  "serviceRequest",
  "openStream",
]);
/** Host services and private networking remain unavailable. */
export const DOCKER_TRANSPORT_METHODS: ReadonlySet<string> = new Set([
  "report",
  "lowerCeiling",
  "createFileSystem",
  "destroyFileSystem",
  "destroyFileSystemByName",
  "create",
  "resume",
  "suspend",
  "destroy",
  "destroyByName",
  "exec",
  "startBackground",
  "backgroundStatus",
  "backgroundTail",
  "kill",
  "readFile",
  "writeFile",
  "stat",
  "list",
  "scan",
  ...dockerServiceMethods,
  "syncServiceNetwork",
]);

export function decodeDockerServiceBytes(value: unknown) {
  return base64(value, 64 * 1024);
}

export async function dockerServiceFrame(
  route: DockerRoute,
  p: DockerProfile,
  check: Check,
  signal: AbortSignal,
  incarnation: string,
  verb: string,
  fields: Record<string, unknown>,
  ids: string[],
) {
  requireProof(
    [
      "service.ensure",
      "service.status",
      "service.stop",
      "service.open",
      "service.send",
      "service.poll",
      "service.close",
    ].includes(verb),
  );
  requireProof(ids.length === (verb === "service.status" || verb === "service.stop" ? 0 : 1));
  requireProof(
    incarnation && (fields.incarnation === undefined || fields.incarnation === incarnation),
  );
  const s = checkedSession(route, p, check, signal);
  const info = await s.inspect();
  requireProof(info && checkContainer(info, p) === "running");
  return s.agent(verb, { ...fields, incarnation }, ids);
}

function checkedSession(route: DockerRoute, p: DockerProfile, check: Check, signal: AbortSignal) {
  validate(route, p);
  requireProof(DOCKER_ID.test(p.identity.resourceId));
  return session(
    route,
    p,
    async () => {
      await check();
      const proof = await route.attest(signal);
      requireProof(
        proof.engineId === p.identity.engineId &&
          proof.deploymentId === p.identity.deploymentId &&
          proof.origin === route.origin &&
          proof.runtime === p.runtime &&
          proof.image === p.image,
      );
      await check();
    },
    signal,
  );
}

/** The grant worker owns the debt. This operation cannot start or unpause the instance. */
export async function stopDockerLaunches(
  route: DockerRoute,
  p: DockerProfile,
  tags: readonly string[],
  check: Check,
  signal: AbortSignal,
) {
  requireProof(
    tags.length > 0 &&
      tags.length <= MAX_KILL_TAGS &&
      new Set(tags).size === tags.length &&
      tags.every((t) => TAG_V7.test(t)),
  );
  const s = checkedSession(route, p, check, signal);
  const info = await s.inspect();
  requireProof(info && checkContainer(info, p) === "running");
  const result = killValue(await s.agent("kill", { tags }, tags), tags);
  requireProof(tags.every((tag) => result.stopped.includes(tag)));
}

/** The two kernel transports share the v2 image protocol and operation checks. */
export const deviceAgent = {
  validate,
  requireProof,
  exactStep,
  checkWork,
  egressRules,
  egressEnv,
  rulesDigest,
  proxyEnv,
  sizes,
  requestFrame,
  agentResult,
  exactKeys,
  fileFrame,
  fileValue,
  commandFrame,
  acceptedValue,
  statusValue,
  tailValue,
  killValue,
  pause,
  FILE_SYSTEM_METHODS,
  REPLY_MAX,
  TAG_V7,
  UUID,
};

/** Both transports start detached, then follow the same bounded status and tail protocol. */
export async function followCommand(
  op: Extract<DockerWork, { method: "exec" }>,
  fields: Record<string, unknown>,
  send: ReturnType<typeof session>["agent"],
  signal: AbortSignal,
) {
  const tag = op.req.tag;
  // A refusal on a follow-up stream says nothing about the accepted start.
  const agent: typeof send = async (...args) => {
    try {
      return await send(...args);
    } catch (error) {
      if (isDeviceRequestNotSent(error))
        throw new SandboxOperationOutcomeUnknownError(
          "The accepted command could not be followed.",
        );
      throw error;
    }
  };
  /** The whole retained output of a command that ended, window by window. */
  async function output(tag: string, maxOutputBytes: number) {
    const out = { stdout: "", stderr: "", truncated: false };
    let offset = 0;
    for (;;) {
      const w = tailValue(
        await agent("tail", { offset, maxBytes: DEVICE_BACKGROUND_TAIL_MAX_BYTES }, [tag]),
        offset,
        DEVICE_BACKGROUND_TAIL_MAX_BYTES,
      );
      out.stdout += w.stdout;
      out.stderr += w.stderr;
      out.truncated ||= w.truncated;
      if (w.next === offset) {
        requireProof(w.done, "The command's output is still being written.");
        return out;
      }
      offset = w.next;
      // The agent holds the output to maxOutputBytes; more is never read.
      if (offset >= maxOutputBytes) return { ...out, truncated: out.truncated || !w.done };
    }
  }

  // A repeated tag (a retry after a lost reply) answers the first start: followed alike.
  acceptedValue(await send("exec", fields, [tag]));
  const limit = performance.now() + op.req.timeoutMs + EXEC_SETTLE_MS;
  let status: ExecStatus;
  for (let wait = POLL_FIRST_MS; ; wait = Math.min(2 * wait, POLL_MAX_MS)) {
    status = statusValue(await agent("status", {}, [tag]));
    if (status.state === "exited") break;
    requireProof(status.state === "running", "The command's record is missing.");
    requireProof(performance.now() < limit, "The command did not end within its time limit.");
    await pause(wait, signal);
  }
  const out = await output(tag, op.req.maxOutputBytes);
  return {
    value: {
      exitCode: status.exitCode ?? null,
      timedOut: status.timedOut === true,
      stdout: out.stdout,
      stderr: out.stderr,
      truncated: out.truncated,
    },
  };
}
