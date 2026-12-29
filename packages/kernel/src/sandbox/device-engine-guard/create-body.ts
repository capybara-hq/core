import { refuse } from "./reasons.js";
import { CAP_NAME } from "./routes.js";
import { isSandboxSeccompOpt } from "./seccomp-profile.js";
import { isStrictObject, type StrictObject } from "./strict-json.js";

/**
 * The guard's rules for a container create body (core#2312). The guard is their authority:
 * HAProxy's body regexes deny only on a match, and a regex that hits PCRE's match or JIT limit
 * counts as unmatched, so they stay a second layer. The rules are an allowlist of the keys the
 * transport's profile sends (spec 2026-12-19-docker-production-transport-design.md §2.6), each
 * with the values the profile allows; any other key refuses. Keys are matched case-insensitively,
 * as dockerd's Go decoder matches them; the strict parse already refused case conflicts.
 *
 * The network names and the image are returned for the network and image rules in the guard.
 */
export interface CreatePolicy {
  /** Paired (isolated) placement: runsc only. Device-only: runc or runsc. */
  paired: boolean;
  /** The pinned image references; the create's Image must be exactly one of them. */
  images: readonly string[];
  /** The pinned egress proxy image: its create is held to the egress profile, any other to the
   * sandbox profile. */
  egressImage: string;
  /** The platform's sandbox size maxima: a sandbox create above either refuses. */
  maxima: SandboxMaxima;
  /** The create's `?name=`: `cap-device-<deviceId>-g<generation>` scopes its volume mounts. */
  name: string;
}

const DEVICE_ID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
/** A sandbox container's name (spec §2.5); the device ID is a UUID, so no prefix is ambiguous. */
const DEVICE_CONTAINER = new RegExp(`^cap-device-${DEVICE_ID}-g[A-Za-z0-9_.-]+$`);
/** A device's egress proxy container and its internal network (C4b): one each per device. */
const DEVICE_EGRESS = new RegExp(`^cap-device-${DEVICE_ID}-egress$`);
export const DEVICE_NETWORK = new RegExp(`^cap-device-${DEVICE_ID}-net$`);

/** The device a container name belongs to, and as what; undefined for any other name. */
export function deviceOfContainer(
  name: string,
): { device: string; kind: "instance" | "egress" } | undefined {
  const instance = DEVICE_CONTAINER.exec(name)?.[1];
  if (instance !== undefined) return { device: instance, kind: "instance" };
  const egress = DEVICE_EGRESS.exec(name)?.[1];
  return egress === undefined ? undefined : { device: egress, kind: "egress" };
}

/**
 * The egress proxy's readiness probe (C4b): its own `/healthz`, probed every 100 ms while it
 * starts. The transport waits for `healthy` before a command can use the proxy; the guard admits
 * exactly this value, and only on the egress image.
 */
export const EGRESS_HEALTHCHECK = {
  Test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3128/healthz"],
  Interval: 30_000_000_000,
  Timeout: 2_000_000_000,
  Retries: 3,
  StartPeriod: 30_000_000_000,
  StartInterval: 100_000_000,
} as const;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type Rule = (value: unknown) => boolean;

const isString: Rule = (v) => typeof v === "string";
const stringArray: Rule = (v) => Array.isArray(v) && v.every(isString);
const stringMap: Rule = (v) => isStrictObject(v) && Object.values(v).every(isString);
const oneOf =
  (...allowed: unknown[]): Rule =>
  (v) =>
    allowed.includes(v);
const positiveInteger: Rule = (v) => Number.isSafeInteger(v) && (v as number) > 0;
const ABSOLUTE = /^\/[A-Za-z0-9_./-]*$/;
/** tmpfs options: no exec, suid, dev, uid or gid; a size in bytes, k, m or g; an octal mode. */
const TMPFS_OPTION = /^(?:noexec|nosuid|nodev|size=[1-9][0-9]*[kmg]?|mode=[0-7]{4})$/;
const tmpfsOptions: Rule = (v) =>
  typeof v === "string" && v.split(",").every((option) => TMPFS_OPTION.test(option));

/** A volume mount of a kernel volume; binds, tmpfs, npipe and every option key are refused. */
const MOUNT_KEYS: Readonly<Record<string, Rule>> = {
  type: oneOf("volume"),
  source: (v) => typeof v === "string" && CAP_NAME.test(v),
  target: (v) => typeof v === "string" && ABSOLUTE.test(v),
  readonly: oneOf(true, false),
};

/** After drop ALL only the sandbox agent may change ownership, signal and drop IDs. */
export const AGENT_CAPABILITIES = ["CHOWN", "KILL", "SETGID", "SETUID"] as const;
export function hasAgentCapabilities(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === AGENT_CAPABILITIES.length &&
    AGENT_CAPABILITIES.every((cap) => value.includes(cap))
  );
}

/**
 * HostConfig keys the profile sends. Absent from this table, and so refused even when empty:
 * Binds, Devices, DeviceRequests, DeviceCgroupRules, VolumesFrom, Capabilities,
 * PortBindings, PublishAllPorts, Sysctls, CgroupParent, Links, ExtraHosts, MaskedPaths,
 * ReadonlyPaths, Annotations, Ulimits and the rest.
 */
const HOST_CONFIG_KEYS: Readonly<Record<string, Rule>> = {
  privileged: oneOf(false),
  capadd: hasAgentCapabilities,
  // Every capability dropped; Docker reads `all` as `ALL`.
  capdrop: (v) => Array.isArray(v) && v.length === 1 && (v[0] === "ALL" || v[0] === "all"),
  // Checked by the guard's network rule (`none` or a kernel network).
  networkmode: isString,
  // The empty string is the private default for each namespace; host and container:* share one.
  pidmode: oneOf(""),
  ipcmode: oneOf("", "private", "none"),
  cgroupnsmode: oneOf("", "private"),
  utsmode: oneOf(""),
  usernsmode: oneOf(""),
  // Exactly no-new-privileges and the kernel's own seccomp profile inline, in either order (spec
  // §2.6): the profile text must hash to the pin, so no path, builtin or unconfined passes.
  securityopt: (v) =>
    Array.isArray(v) &&
    v.length === 2 &&
    v.includes("no-new-privileges") &&
    v.some((opt) => isSandboxSeccompOpt(opt)),
  mounts: (v) =>
    Array.isArray(v) && v.every((m) => fieldsAllowed(m, MOUNT_KEYS, ["type", "source", "target"])),
  readonlyrootfs: oneOf(true),
  tmpfs: (v) =>
    isStrictObject(v) &&
    Object.entries(v).every(([path, options]) => ABSOLUTE.test(path) && tmpfsOptions(options)),
  // Checked by the runtime rule below.
  runtime: isString,
  init: oneOf(true),
  oomkilldisable: oneOf(false),
  nanocpus: positiveInteger,
  memory: positiveInteger,
  memoryswap: positiveInteger,
  pidslimit: positiveInteger,
  shmsize: positiveInteger,
};

/** Endpoints are named only; an endpoint's own settings (addresses, aliases) are refused. */
const NETWORKING_KEYS: Readonly<Record<string, Rule>> = {
  endpointsconfig: (v) =>
    isStrictObject(v) &&
    Object.values(v).every(
      (endpoint) => isStrictObject(endpoint) && Object.keys(endpoint).length === 0,
    ),
};

/** Without these the profile does not hold (runc would keep Docker's default capabilities). */
const HOST_CONFIG_REQUIRED = [
  "networkmode",
  "securityopt",
  "runtime",
  "capdrop",
  "readonlyrootfs",
  "init",
  "pidslimit",
  "memory",
  "memoryswap",
  "nanocpus",
] as const;

/**
 * The sandbox profile's exact values (spec §2.6; the transport's `dockerContainerBody`): a mount
 * uses one of the device's three volumes. The two skills targets must occur together.
 * Memory and CPU are the device's configured size, so the guard holds them to "no swap" only.
 */
export const SANDBOX_PIDS_LIMIT = 1024;
/** The platform's sandbox size maxima, in Docker's units. */
export interface SandboxMaxima {
  memoryBytes: number;
  nanoCpus: number;
}
/** The kernel's defaults for `sandbox.limits.maxMemoryMb` (256 GiB) and `maxCpu` (64 cores). */
export const DEFAULT_SANDBOX_MAXIMA: SandboxMaxima = {
  memoryBytes: 262_144 * 1024 * 1024,
  nanoCpus: 64_000_000_000,
};
const SANDBOX_MOUNTS: Readonly<Record<string, { suffix: string; readOnly: boolean }>> = {
  "/workspace": { suffix: "ws", readOnly: false },
  "/skills": { suffix: "skills", readOnly: true },
  "/opt/capybara/skills": { suffix: "skills", readOnly: false },
  "/var/lib/capybara": { suffix: "state", readOnly: false },
};
const SANDBOX_TMPFS = ["/tmp", "/run/cap"];
/** The egress proxy profile's exact values (C4b; rc.42's): mount-free, its image's user. */
export const EGRESS_PROFILE = {
  user: "1000",
  pidsLimit: 128,
  memory: 128 * 1024 * 1024,
  nanoCpus: 500_000_000,
  shmSize: 64 * 1024 * 1024,
} as const;

const TOP_KEYS: Readonly<Record<string, Rule>> = {
  // Checked by the image rule below.
  image: () => true,
  workingdir: isString,
  user: isString,
  env: stringArray,
  cmd: stringArray,
  labels: stringMap,
  // Only the egress proxy's own probe, held to the image by checkCreateFields.
  healthcheck: (v) => sameJson(v, EGRESS_HEALTHCHECK),
  hostconfig: (v) => fieldsAllowed(v, HOST_CONFIG_KEYS, HOST_CONFIG_REQUIRED),
  networkingconfig: (v) => fieldsAllowed(v, NETWORKING_KEYS, []),
};

/** Every key of `value` is in `rules` (case-insensitively) and passes it; `required` are present. */
function fieldsAllowed(
  value: unknown,
  rules: Readonly<Record<string, Rule>>,
  required: readonly string[],
): boolean {
  if (!isStrictObject(value)) return false;
  const seen = new Set<string>();
  for (const [key, field] of Object.entries(value)) {
    const fold = key.toLowerCase();
    // Own keys only: the rule tables are plain objects with a prototype.
    if (!Object.hasOwn(rules, fold)) return false;
    const rule = rules[fold];
    if (!rule?.(field)) return false;
    seen.add(fold);
  }
  return required.every((key) => seen.has(key));
}

function strictField(object: StrictObject, name: string): unknown {
  return Object.entries(object).find(([key]) => key.toLowerCase() === name)?.[1];
}

function checkEgressCreate(
  create: StrictObject,
  host: StrictObject,
  policy: CreatePolicy,
  mounts: unknown,
  tmpfs: unknown,
  memory: unknown,
  healthcheck: unknown,
): void {
  // The egress proxy mounts nothing and runs with fixed, small limits, under its device's name.
  if (
    strictField(host, "capadd") !== undefined ||
    deviceOfContainer(policy.name)?.kind !== "egress" ||
    healthcheck === undefined ||
    strictField(host, "shmsize") !== EGRESS_PROFILE.shmSize ||
    strictField(create, "user") !== EGRESS_PROFILE.user ||
    (Array.isArray(mounts) && mounts.length > 0) ||
    (isStrictObject(tmpfs) && Object.keys(tmpfs).length > 0) ||
    strictField(host, "pidslimit") !== EGRESS_PROFILE.pidsLimit ||
    memory !== EGRESS_PROFILE.memory ||
    strictField(host, "nanocpus") !== EGRESS_PROFILE.nanoCpus
  ) {
    refuse("create_refused");
  }
}

function checkSandboxMounts(mounts: unknown, policy: CreatePolicy): void {
  if (!Array.isArray(mounts) || mounts.length === 0) return;
  const device = DEVICE_CONTAINER.exec(policy.name)?.[1];
  if (device === undefined) refuse("create_refused");
  const targets = new Set<string>();
  for (const mount of mounts) {
    const target = strictField(mount as StrictObject, "target");
    // Own keys only: the table is a plain object with a prototype.
    const expected =
      typeof target === "string" && Object.hasOwn(SANDBOX_MOUNTS, target)
        ? SANDBOX_MOUNTS[target]
        : undefined;
    if (
      !expected ||
      targets.has(target as string) ||
      strictField(mount as StrictObject, "source") !== `cap-device-${device}-${expected.suffix}` ||
      (strictField(mount as StrictObject, "readonly") ?? false) !== expected.readOnly
    ) {
      refuse("create_refused");
    }
    targets.add(target as string);
  }
  if (targets.has("/skills") !== targets.has("/opt/capybara/skills")) refuse("create_refused");
}

/**
 * Applies the field allowlist, then the runtime and image rules. Refuses `create_refused`,
 * `runtime_refused` or `image_refused`; the network names are checked by the caller.
 */
export function checkCreateFields(create: unknown, policy: CreatePolicy): void {
  if (!isStrictObject(create)) refuse("body_invalid");
  const host = strictField(create, "hostconfig");
  if (!isStrictObject(host)) refuse("create_refused");
  const runtime = strictField(host, "runtime");
  if (policy.paired ? runtime !== "runsc" : runtime !== "runc" && runtime !== "runsc")
    refuse("runtime_refused");
  const image = strictField(create, "image");
  if (typeof image !== "string" || !policy.images.includes(image)) refuse("image_refused");
  if (!fieldsAllowed(create, TOP_KEYS, ["image", "hostconfig", "user"])) refuse("create_refused");
  const mounts = strictField(host, "mounts");
  const tmpfs = strictField(host, "tmpfs");
  const memory = strictField(host, "memory");
  if (strictField(host, "memoryswap") !== memory) refuse("create_refused");
  const healthcheck = strictField(create, "healthcheck");
  if (image === policy.egressImage) {
    checkEgressCreate(create, host, policy, mounts, tmpfs, memory, healthcheck);
    return;
  }
  if (
    strictField(host, "capadd") === undefined ||
    healthcheck !== undefined ||
    strictField(create, "user") !== "0" ||
    strictField(host, "pidslimit") !== SANDBOX_PIDS_LIMIT ||
    (memory as number) > policy.maxima.memoryBytes ||
    (strictField(host, "nanocpus") as number) > policy.maxima.nanoCpus
  ) {
    refuse("create_refused");
  }
  if (isStrictObject(tmpfs) && Object.keys(tmpfs).some((path) => !SANDBOX_TMPFS.includes(path))) {
    refuse("create_refused");
  }
  // A device mounts only its own volumes, each at its own target. A create whose name is not a
  // device's mounts nothing.
  checkSandboxMounts(mounts, policy);
}

/**
 * An exec create: the transport's keys only, never privileged, and always the agent's one entry
 * point started as root (spec §2.4: `/opt/cap/supervisor <subcommand> [ids]`, `User: "0"`). The
 * command, its user and its environment travel in the request frame on stdin, so the exec itself
 * carries no environment.
 */
const EXEC_KEYS: Readonly<Record<string, Rule>> = {
  cmd: (v) => stringArray(v) && (v as unknown[]).length > 1 && (v as unknown[])[0] === AGENT_ENTRY,
  user: oneOf("0"),
  workingdir: (v) => typeof v === "string" && ABSOLUTE.test(v),
  env: (v) => Array.isArray(v) && v.length === 0,
  attachstdin: oneOf(true, false),
  attachstdout: oneOf(true, false),
  attachstderr: oneOf(true, false),
  tty: oneOf(true, false),
  privileged: oneOf(false),
};

/** The in-container agent's only entry point (image contract v2). */
export const AGENT_ENTRY = "/opt/cap/supervisor";

export function checkExecCreate(body: unknown): void {
  if (!fieldsAllowed(body, EXEC_KEYS, ["cmd", "user"])) refuse("create_refused");
}

/**
 * A volume create: a `cap-` name, string labels, and either the local driver with no options
 * (its device, o and type options would make a bind mount) or exactly the configured driver
 * with only `size` (spec §2.3).
 */
export function checkVolumeCreate(body: unknown, volumeDriver: string | undefined): void {
  if (!isStrictObject(body)) refuse("body_invalid");
  const field = (name: string) =>
    Object.entries(body).find(([key]) => key.toLowerCase() === name)?.[1];
  const driver = field("driver") ?? "local";
  const configured = volumeDriver !== undefined && driver === volumeDriver;
  const rules: Readonly<Record<string, Rule>> = {
    name: (v) => typeof v === "string" && CAP_NAME.test(v),
    labels: stringMap,
    driver: (v) => v === "local" || configured,
    driveropts: (v) =>
      isStrictObject(v) &&
      (Object.keys(v).length === 0 ||
        (configured &&
          fieldsAllowed(v, { size: (s) => typeof s === "string" && SIZE.test(s) }, []))),
  };
  if (!fieldsAllowed(body, rules, ["name"])) refuse("body_invalid");
}
const SIZE = /^[1-9][0-9]*[A-Za-z]{0,3}$/;
