import {
  FileSystemGoneError,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_SCAN_RESULTS,
  SANDBOX_TAG_RE,
  SandboxGoneError,
  SandboxScopeDeniedError,
  StaleFenceError,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { currentScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import {
  AGENT_CAPABILITIES,
  AGENT_ENTRY,
  hasAgentCapabilities,
} from "../device-engine-guard/create-body.js";
import { SANDBOX_SECCOMP_OPT } from "../device-engine-guard/seccomp-profile.js";
import { isStrictObject, parseStrictJson } from "../device-engine-guard/strict-json.js";
import { assertDockerStopIdentity, type BoundDeviceCall } from "../provider-dispatch.js";
import type {
  DeviceTransport,
  DockerStopIdentity,
  InspectionOrigin,
  StopTarget,
  StopTransport,
} from "./contracts.js";

/**
 * The Docker production transport (spec 2026-12-19-docker-production-transport-design.md, C4a):
 * profile v2 and the lifecycle and file methods, each a closed template of Engine requests whose
 * every answer is validated. The in-container agent (image contract v2, `/opt/cap/supervisor`) is
 * reached only through short attached execs: create the exec, inspect it, start it with a 101
 * upgrade, write one stdin frame, read the framed stdout to its result, close (spec §2.7).
 *
 * Names are deterministic: the device's file system is `cap-device-<deviceId>` (three volumes,
 * `-ws`, `-skills` and `-state`), its instance the container `cap-device-<deviceId>-g<generation>`.
 */
export interface DockerProfile {
  /** The instance; `resourceId` is its bound Docker ID, or "" before `create`. */
  identity: DockerStopIdentity;
  /** The allocation the file system's volumes are labelled with (`createFileSystem`'s). */
  fileSystem: { allocationId: string };
  /** The digest-pinned v2 sandbox image of the reviewed revision. */
  image: string;
  /** The digest-pinned egress image (pulled with the sandbox image; started from C4b). */
  egressImage: string;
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

export type DockerWork =
  | { method: "createFileSystem" | "create" | "suspend" | "destroyFileSystem" }
  /** `live`: the tags whose supervisors `settle` keeps (spec §5: settle on every resume). */
  | { method: "resume"; live: readonly string[] }
  | { method: "destroy"; fence: string | null }
  | { method: "destroyByName"; name: string; fence: string | null }
  | { method: "destroyFileSystemByName"; name: string }
  | { method: "readFile"; path: string; maxBytes: number }
  | {
      method: "writeFile";
      path: string;
      bytes: Uint8Array;
      writeRoots: readonly string[] | "instance";
    }
  | { method: "stat"; path: string }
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
  | { path: string; suggestedName: string }[];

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
/** Image contract v2. */
const CONTRACT = 2;
const FRAME_V = 2;
const FRAME_MAX = 8_454_144;
/** The agent's largest reply frame: its relay limit. */
const REPLY_MAX = 2 * FRAME_MAX;
const MAX_READ = 8 * MIB;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** The deterministic names of a device's file system and of one instance generation. */
export function dockerNames(deviceId: string, generation: string) {
  const fileSystem = `cap-device-${deviceId}`;
  return {
    fileSystem,
    container: `${fileSystem}-g${generation}`,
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

function validate(route: Route, p: DockerProfile) {
  const i = p.identity;
  const scope = currentScope();
  requireProof(
    scope?.kind === "org" &&
      scope.orgId === i.orgId &&
      i.provider === "device-docker" &&
      i.role === "instance" &&
      i.engineId &&
      i.deploymentId &&
      route.engineId === i.engineId &&
      route.deploymentId === i.deploymentId &&
      new URL(route.origin).origin === route.origin &&
      /^https?:/.test(route.origin),
  );
  // The guard scopes mounts by this UUID (create-body.ts), so nothing else may stand in for it.
  requireProof(UUID.test(i.deviceId));
  const ids = [i.allocationId, i.generation, p.fileSystem.allocationId];
  requireProof(new Set(ids).size === ids.length && ids.every((id) => UUID_V4.test(id)));
  requireProof(i.resourceId === "" || DOCKER_ID.test(i.resourceId));
  requireProof(FENCE.test(i.fence) && Number.isSafeInteger(Number(i.fence)));
  requireProof(IMAGE_REF.test(p.image) && IMAGE_REF.test(p.egressImage));
  requireProof(/^[0-9a-f]{64}$/.test(p.agentDigest));
  requireProof(p.runtime === "runsc" || p.runtime === "runc");
  positive(p.nanoCpus);
  positive(p.memory);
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
      // Until C4b's egress: no network at all.
      NetworkMode: "none",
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
  const profiled = record(dockerContainerBody(p).HostConfig);
  for (const [key, value] of Object.entries(host)) {
    if (Object.hasOwn(profiled, key)) continue;
    const rule = HOST_DEFAULTS[key];
    requireProof(rule ? rule(value) : off(value));
  }
  requireProof(
    HOST_DEFAULTS.MaskedPaths?.(host.MaskedPaths) &&
      HOST_DEFAULTS.ReadonlyPaths?.(host.ReadonlyPaths),
  );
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
      host.NetworkMode === "none" &&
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
  requireProof(same(Object.keys(networks), ["none"]));
  const state = record(info.State);
  const status = state.Status;
  if (status === "running" && state.Running === true && state.Paused === false) return "running";
  if (status === "paused" && state.Running === true && state.Paused === true) return "paused";
  if (status === "created" && state.Running === false) return "created";
  if (status === "exited" && state.Running === false) return "exited";
  throw new DockerTransportRefusal();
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

/** One request frame: a 4-byte big-endian length and the canonical JSON. */
function requestFrame(fields: Record<string, unknown>) {
  const body = Buffer.from(canonicalJson(fields));
  requireProof(body.length <= FRAME_MAX, "The request is larger than one agent frame.");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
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

function session(
  route: Pick<DockerRoute, "origin" | "send"> & Partial<Pick<DockerRoute, "attach">>,
  p: DockerProfile,
  check: Check,
  signal: AbortSignal,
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
  async function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    query: Record<string, string> = {},
    body?: () => object,
    auth?: () => string,
  ) {
    await guard();
    const result = await route.send(wire(method, path, query, body?.(), auth?.()), signal);
    await guard();
    return result;
  }
  /** The container by its deterministic name; undefined when the Engine has none. */
  async function inspect(): Promise<Record<string, unknown> | undefined> {
    const value = await request("GET", `containers/${n.container}/json`);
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
          : same(v.Options, { size: `${p.diskMb}M` })),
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
  async function agent(sub: string, fields: Record<string, unknown> = {}) {
    // The identity is read live: a create binds its resource ID before the first agent call.
    const resourceId = p.identity.resourceId;
    requireProof(route.attach && DOCKER_ID.test(resourceId));
    const frame = requestFrame({ ...fields, v: FRAME_V, agentDigest: p.agentDigest });
    const created = exactKeys(
      await request("POST", `containers/${n.container}/exec`, {}, () => ({
        Cmd: [AGENT_ENTRY, sub],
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
          arguments: [sub],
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
  }
  return { n, request, inspect, verifyVolume, volumes, agent, prepare, guard };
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

/** The work's own fields, checked before anything is sent. */
function checkWork(op: DockerWork, p: DockerProfile) {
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
function fileFrame(op: DockerWork): [string, Record<string, unknown>] {
  switch (op.method) {
    case "readFile":
      return ["file.read", { path: op.path, maxBytes: op.maxBytes }];
    case "writeFile":
      return ["file.write", { path: op.path, bytes: Buffer.from(op.bytes).toString("base64") }];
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

/** A pull's last progress line names the exact pinned reference. */
function pulled(value: unknown, image: string) {
  const status = record(value).status;
  requireProof(
    status === `Status: Downloaded newer image for ${image}` ||
      status === `Status: Image is up to date for ${image}`,
  );
}

/** A single host-authorized transition consumes its reference synchronously.
 * All intermediate engine steps are private to the transition. */
export function dockerTransport(
  host: DockerRoute,
  profile: DockerProfile,
  bound: BoundDeviceCall<Method>,
  work: DockerWork,
  localId: string,
): DeviceTransport<Method, Step, { value: DockerValue }> {
  const route = { ...host };
  const p = structuredClone(profile);
  const op = structuredClone(work);
  const i = p.identity;
  let used = false;
  return {
    async dispatch(call, step) {
      requireProof(!used && bound === call && op.method === call.method);
      exactStep(step, op.method, localId);
      used = true;
      validate(route, p);
      checkWork(op, p);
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
      async function check() {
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
        await call.check();
        requireProof(performance.now() < call.parentDeadline);
      }
      const s = session(route, p, check, signal);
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
        try {
          await s.prepare(live);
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
      }
      async function removeContainer(fence: string | null, id?: string) {
        const info = await s.inspect();
        if (!info) return;
        removable(info, fence, id);
        const path = `containers/${names.container}`;
        requireProof((await s.request("DELETE", path, { force: "true", v: "false" })) === null);
        requireProof(isGone(await s.request("GET", `${path}/json`)));
      }

      // The route sends only the pinned images' pulls while either is missing (C3): they come
      // first, whatever the method.
      await s.guard();
      if (!ready) {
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
              ...(p.volumeDriver !== undefined && { DriverOpts: { size: `${p.diskMb}M` } }),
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
          if (checkContainer(info, p) !== "running") return { value: null };
          requireProof((await s.request("POST", `containers/${names.container}/pause`)) === null);
          const after = await s.inspect();
          requireProof(after && checkContainer(after, p) === "paused");
          return { value: null };
        }
        case "destroy":
          await removeContainer(op.fence, i.resourceId);
          return { value: null };
        case "destroyByName":
          await removeContainer(op.fence);
          return { value: null };
        default: {
          await running();
          const [sub, fields] = fileFrame(op);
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
        // Owed kills reach the agent from C4b; services are capability_missing until F1.
        requireProof(target.obligation.kind === "shutdown");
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
