import type { ExecResult, ExecStatus, ExecTail, OperationRules } from "@capybara-hq/plugin-sdk";
import type { DockerStopIdentity, InspectionOrigin, StopTarget } from "../contracts.js";
import type { ExecCredentials } from "../credentials.js";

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

export type Method = DockerWork["method"];
export type Step = { step: Method; localIds: readonly string[] };
export type Check = () => Promise<void>;
export type Route = InspectionOrigin & { origin: string };
export type Proof = Route & { image: string; runtime: "runsc" | "runc"; imagesReady: boolean };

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

export interface StopRoute extends Route {
  cleanupCredentialRef: string;
  attest: DockerRoute["attest"];
  send: DockerRoute["send"];
  /** The agent's `kill` of an owed tag (a short attached exec, as for work). */
  attach: DockerRoute["attach"];
  /** Independent durable evidence of admission fencing and descendant exit. */
  verifyStop: (target: StopTarget, signal: AbortSignal) => Promise<boolean>;
}

export interface RetirementRoute extends StopRoute {
  authorizeRetirement: (target: StopTarget, signal: AbortSignal) => Promise<boolean>;
}

export type ContainerState = "created" | "running" | "paused" | "exited";

/** The proxy mode and host list a public network maps to (an empty allowlist refuses all). */
export interface EgressRules {
  mode: "open-public" | "allowlist";
  allow: string[];
}

/** The egress proxy as inspected: the fence it was published under and whether it serves. */
export interface EgressState {
  address: unknown;
  fence: string;
  rules: string;
  env: string[];
  state: ContainerState;
  health: unknown;
}

/** rc.42's values (plugins device-docker): the process cap and the stop grace. */
export const PIDS_LIMIT = 1024;
export const STOP_SECONDS = 5;
export const MIB = 1024 * 1024;
export const API = "/v1.44";
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const DOCKER_ID = /^[0-9a-f]{64}$/;
export const IMAGE_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/;
export const FENCE = /^(0|[1-9]\d*)$/;
/** The shared egress network's name: a `cap-` name the guard admits, lowercase as HAProxy's. */
export const EGRESS_NETWORK = /^cap-[a-z0-9][a-z0-9_.-]{0,62}$/;
export const CIDR = /^(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}\/[0-9]{1,2}|[0-9a-f:]{2,39}\/[0-9]{1,3})$/;
/** Image contract v2. */
export const CONTRACT = 2;
export const FRAME_V = 2;
export const FRAME_MAX = 8_454_144;
/** The agent's largest reply frame: its relay limit. */
export const REPLY_MAX = 2 * FRAME_MAX;
export const MAX_READ = 8 * MIB;
/** A command tag: a lowercase UUIDv7 (the agent's check_tag). */
export const TAG_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

export type DockerNames = ReturnType<typeof dockerNames>;

// Provision, verify and delete each volume once, even when it has multiple mounts.
export const VOLUME_ROLES = ["workspace", "skills", "state"] as const;
export type VolumeRole = (typeof VOLUME_ROLES)[number];
/** Only the root skills.sync verb can traverse the private 0700 parent (§2.6). */
export const MOUNTS: readonly (readonly [VolumeRole, string, boolean])[] = [
  ["workspace", "/workspace", false],
  ["skills", "/skills", true],
  ["skills", "/opt/capybara/skills", false],
  ["state", "/var/lib/capybara", false],
];

/** The egress proxy's ports (rc.42's egress-proxy/proxy.mjs): HTTP CONNECT and SOCKS5. */
export const PROXY_PORT = 3128;
export const SOCKS_PORT = 1080;
/** The guard's request body limit (its MAX_REQUEST_BODY, HAProxy's 32 KiB). */
export const MAX_CREATE_BODY = 32 * 1024;
/** How long a started egress proxy may take to answer its probe (it takes ~200 ms). */
export const EGRESS_READY_MS = 15_000;

export const FILE_SYSTEM_METHODS = new Set<Method>([
  "createFileSystem",
  "destroyFileSystem",
  "destroyFileSystemByName",
]);

/** The most tags one `kill` names (the SDK's and the agent's bound). */
export const MAX_KILL_TAGS = 1000;
/** An environment variable name the agent accepts (its ENV_KEY). */
export const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A background task's label (`bt_` and six base32 characters): never a path. */
export const TASK_ID = /^bt_[a-z2-7]{6}$/;
/** Where a command runs when the call names no directory (the image's HOME). */
export const DEFAULT_CWD = "/workspace";
export const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** A file name's bound (one path segment on Linux). */
export const NAME_MAX = 255;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the C0 and C1 controls are the point
export const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the C0 and C1 controls are the point
export const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;

/** How long past its own time limit a foreground command may take to be reported ended. */
export const EXEC_SETTLE_MS = 30_000;
/** The status poll's first and longest pause. */
export const POLL_FIRST_MS = 50;
export const POLL_MAX_MS = 1000;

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
