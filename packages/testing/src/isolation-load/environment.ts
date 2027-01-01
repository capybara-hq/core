import { spawnSync } from "node:child_process";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { getContainerRuntimeClient } from "testcontainers";
import { engineGet } from "../isolation/engine.js";
import { stateDirectoryProblem } from "../isolation/state-directory.js";

export { engineGet };

/**
 * The isolation profile the harness needs, as the deploy guide's "Supervised third-party
 * extensions" describes it: Linux, a dedicated rootful Docker Engine with user namespace remapping
 * (`userns-remap`, root-owned UID 0 socket; rootless Engines are unsupported) on cgroup v2 with
 * the built-in seccomp profile, the `capybara-extension-runtime` image built from this checkout
 * (`docker build --target extension-runtime -f docker/kernel.Dockerfile .`) loaded on that Engine,
 * and a guard state directory with `stage` and `binds` on one filesystem, traversable by the
 * remapped sandbox user.
 */
export interface IsolationProfile {
  /** Unix socket of the dedicated Engine. The guard is the only client that launches on it. */
  engineSocket: string;
  /** Local immutable image ID (`sha256:…`) of the runtime on that Engine. */
  image: string;
  /** Canonical guard state directory. */
  stateDirectory: string;
}

export const ISOLATION_ENV = {
  engineSocket: "CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET",
  image: "CAPYBARA_ISOLATION_LOAD_IMAGE",
  stateDirectory: "CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY",
} as const;

export type ProbeResult = { ok: true; profile: IsolationProfile } | { ok: false; reason: string };

/**
 * Checks for the isolation profile without changing anything. The reason names the first missing
 * piece so a skipped run says why.
 */
export async function probeIsolationProfile(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<ProbeResult> {
  if (platform !== "linux") {
    return { ok: false, reason: `isolated sandboxes need Linux (this host is ${platform})` };
  }
  const engineSocket = env[ISOLATION_ENV.engineSocket];
  const image = env[ISOLATION_ENV.image];
  const stateDirectory = env[ISOLATION_ENV.stateDirectory];
  const missing = Object.entries(ISOLATION_ENV)
    .filter(([key]) => !{ engineSocket, image, stateDirectory }[key as keyof typeof ISOLATION_ENV])
    .map(([, name]) => name);
  if (!engineSocket || !image || !stateDirectory) {
    return {
      ok: false,
      reason: `the isolation profile is not configured (set ${missing.join(", ")})`,
    };
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) {
    return { ok: false, reason: `${ISOLATION_ENV.image} must be a local image ID (sha256:…)` };
  }
  const layout = await stateDirectoryProblem(stateDirectory);
  if (layout !== undefined) {
    return { ok: false, reason: `${ISOLATION_ENV.stateDirectory}: ${layout}` };
  }
  const socket = await lstat(engineSocket).catch(() => undefined);
  if (!socket?.isSocket()) {
    return { ok: false, reason: `${ISOLATION_ENV.engineSocket} is not a Unix socket` };
  }
  // The guard runs as this user: never root, and a member of the socket's non-zero group.
  if (process.getuid?.() === 0) {
    return {
      ok: false,
      reason: "the Engine guard refuses to run as root: run the harness as a user",
    };
  }
  if (socket.uid !== 0) {
    return {
      ok: false,
      reason:
        "the dedicated Engine socket must be owned by root (UID 0); rootless sockets are unsupported",
    };
  }
  if (socket.gid === 0 || !process.getgroups?.().includes(socket.gid)) {
    return {
      ok: false,
      reason: `this user must be in the dedicated Engine socket's non-zero group (gid ${socket.gid})`,
    };
  }
  let info: {
    OSType?: string;
    CgroupVersion?: string;
    CgroupDriver?: string;
    SecurityOptions?: string[];
  };
  try {
    const answer = await engineGet(engineSocket, "/info");
    if (answer.status !== 200) {
      return { ok: false, reason: `the dedicated Engine answered HTTP ${answer.status} to /info` };
    }
    info = JSON.parse(answer.body) as typeof info;
  } catch (error) {
    return { ok: false, reason: `the dedicated Engine is unreachable: ${String(error)}` };
  }
  const security = info.SecurityOptions ?? [];
  const remapped = security.some((option) => option.startsWith("name=userns"));
  if (info.OSType !== "linux" || info.CgroupVersion !== "2") {
    return { ok: false, reason: "the dedicated Engine must run Linux containers on cgroup v2" };
  }
  if (!remapped) {
    return {
      ok: false,
      reason:
        "the dedicated Engine needs a rootful daemon with user namespace remapping (name=userns); rootless Engines are unsupported",
    };
  }
  if (!security.some((option) => option.startsWith("name=seccomp"))) {
    return { ok: false, reason: "the dedicated Engine has no seccomp profile" };
  }
  const inspected = await engineGet(engineSocket, `/images/${image}/json`).catch(() => undefined);
  if (inspected?.status !== 200) {
    return { ok: false, reason: `the runtime image ${image} is not on the dedicated Engine` };
  }
  return { ok: true, profile: { engineSocket, image, stateDirectory } };
}

/** Null when the default Docker daemon (PostgreSQL, Valkey and HAProxy containers) answers. */
export function dockerUnavailable(): string | null {
  const result = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
    stdio: "ignore",
    timeout: 15_000,
  });
  return result.status === 0 ? null : "Docker is not available for the test containers";
}

/** prod's dedicated Engine socket, as `docker/isolation-host/setup.sh` installs it. */
export const PROD_ENGINE_SOCKET = "/run/capybara-isolation-engine/socket/engine.sock";
/** Pre-#2410 dedicated Engine socket path, still refused so old deployments stay protected. */
const LEGACY_PROD_ENGINE_SOCKET = "/run/capybara-isolation-engine/engine.sock";
/** The deployment's own isolation settings (Compose environment, setup.sh's staged file). */
const PROD_KEYS = {
  engineSocketDir: "CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR",
  engineSocket: "CAPYBARA_EXTENSION_ENGINE_SOCKET",
  stateDirectory: "CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY",
} as const;

/** KEY=VALUE lines of an env file (comments and blank lines skipped, quotes removed). */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match?.[1]) continue;
    values[match[1]] = (match[2] ?? "").replace(/^(['"])(.*)\1$/, "$2");
  }
  return values;
}

async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

/**
 * Why the isolation profile must not be used, or undefined (2.7a review M1): the harness never
 * touches a deployment's own isolation Engine or state directory.
 *
 * - The Engine socket and state directory may not be prod's (`setup.sh`'s socket path, or the
 *   `CAPYBARA_EXTENSION_ENGINE_*` values in the environment or in `prodEnv`).
 * - The Engine may run no container: a deployment's Engine serves its lanes. On a reference host
 *   (`strict`) it may hold no container at all, and `stage` and `binds` must be empty.
 */
function forbiddenProductionSockets(
  opts: { env?: NodeJS.ProcessEnv; prodEnv?: Record<string, string> } = {},
): string[] {
  const env = opts.env ?? process.env;
  const prod = (key: "engineSocket" | "engineSocketDir") =>
    [env[PROD_KEYS[key]], opts.prodEnv?.[PROD_KEYS[key]]].filter(
      (value): value is string => typeof value === "string" && value !== "",
    );
  return [
    PROD_ENGINE_SOCKET,
    LEGACY_PROD_ENGINE_SOCKET,
    ...prod("engineSocket"),
    ...prod("engineSocketDir").map((dir) => join(dir, "engine.sock")),
  ];
}

export async function productionProblem(
  profile: IsolationProfile,
  opts: { env?: NodeJS.ProcessEnv; prodEnv?: Record<string, string>; strict?: boolean } = {},
): Promise<string | undefined> {
  const env = opts.env ?? process.env;
  const prod = (key: keyof typeof PROD_KEYS) =>
    [env[PROD_KEYS[key]], opts.prodEnv?.[PROD_KEYS[key]]].filter(
      (value): value is string => typeof value === "string" && value !== "",
    );
  const socket = await canonical(profile.engineSocket);
  for (const forbidden of forbiddenProductionSockets(opts)) {
    if (socket === (await canonical(forbidden))) {
      return `${ISOLATION_ENV.engineSocket} is the deployment's own isolation Engine (${forbidden}): start a dedicated dockerd for the harness`;
    }
  }
  const state = await canonical(profile.stateDirectory);
  for (const forbidden of prod("stateDirectory")) {
    if (state === (await canonical(forbidden))) {
      return `${ISOLATION_ENV.stateDirectory} is the deployment's guard state directory: use a new one`;
    }
  }
  const listed = await engineGet(
    profile.engineSocket,
    `/containers/json${opts.strict ? "?all=1" : ""}`,
  ).catch(() => undefined);
  if (listed?.status !== 200) return "the dedicated Engine did not list its containers";
  const containers = JSON.parse(listed.body) as unknown[];
  if (containers.length > 0) {
    return `the dedicated Engine already has ${containers.length} ${opts.strict ? "" : "running "}container(s): the harness needs an Engine of its own`;
  }
  if (opts.strict) {
    for (const sub of ["stage", "binds"]) {
      const entries = await readdir(join(profile.stateDirectory, sub)).catch(() => undefined);
      if (entries === undefined || entries.length > 0) {
        return `${ISOLATION_ENV.stateDirectory}/${sub} must exist and be empty on a reference host`;
      }
    }
  }
  return undefined;
}

/** The test-container daemons a reference host may not use (2.7a review, coordinator ruling). */
const DEFAULT_DOCKER_SOCKETS = ["/var/run/docker.sock", "/run/docker.sock"];

/**
 * Why a reference-host run (`--reference-host`) must not start, or undefined: test containers go
 * to a dedicated dockerd named by `DOCKER_HOST` (never the default daemon, the isolation Engine
 * or prod's), and no shared test service (`CAPYBARA_TEST_*_URL`) may be reached.
 */
export async function referenceHostProblem(
  env: NodeJS.ProcessEnv,
  isolationSocket?: string,
  prodEnv?: Record<string, string>,
): Promise<string | undefined> {
  const shared = Object.keys(env).filter((key) => /^CAPYBARA_TEST_.*_URL$/.test(key));
  if (shared.length > 0) {
    return `unset ${shared.join(", ")}: a reference-host run reaches no shared test service`;
  }
  const dockerHost = env.DOCKER_HOST;
  if (!dockerHost?.startsWith("unix://")) {
    return "set DOCKER_HOST=unix://… to the dedicated dockerd for the test containers";
  }
  const path = await canonical(dockerHost.slice("unix://".length));
  const forbidden = [
    ...DEFAULT_DOCKER_SOCKETS,
    ...forbiddenProductionSockets({ env, ...(prodEnv && { prodEnv }) }),
    isolationSocket,
  ].filter((value): value is string => value !== undefined);
  for (const other of forbidden) {
    if (path === (await canonical(other))) {
      return `DOCKER_HOST is ${other}: the test containers need a dedicated dockerd of their own`;
    }
  }
  return undefined;
}

/**
 * The published ports in a `docker ps` line (`NAME PORTS`) bound to anything but 127.0.0.1 or
 * ::1: a wildcard, a LAN address or a missing address (2.7a review L2). `allowed` names exact
 * `ADDRESS:PORT` exceptions (the scale services on host 1's private address); any other port on
 * that address still counts.
 */
export function nonLoopbackBindings(line: string, allowed: readonly string[] = []): string[] {
  const ports = line.trim().split(/\s+/).slice(1).join(" ");
  return ports
    .split(/,\s*/)
    .filter((entry) => entry.includes("->"))
    .filter((entry) => {
      const published = entry.slice(0, entry.indexOf("->"));
      const host = published.slice(0, published.lastIndexOf(":"));
      if (allowed.includes(published)) return false;
      return host !== "127.0.0.1" && host !== "[::1]" && host !== "::1";
    });
}

/**
 * Published ports of the test containers on `DOCKER_HOST` that listen beyond loopback, from
 * `docker ps`. A reference host's test dockerd runs with `--ip 127.0.0.1`; only the exact
 * `allowed` bindings may go beyond it.
 */
export function publishedBeyondLoopback(allowed: readonly string[] = []): string[] {
  const result = spawnSync("docker", ["ps", "--format", "{{.Names}} {{.Ports}}"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  if (result.status !== 0) return ["docker ps failed"];
  return result.stdout
    .split("\n")
    .filter((line) => nonLoopbackBindings(line, allowed).length > 0)
    .map((line) => line.trim());
}

interface DaemonInfo {
  ID?: string;
  Containerd?: { Namespaces?: { Containers?: string; Plugins?: string } };
}

/**
 * Why a dockerd's containerd namespaces are unsafe on a deployment host, or undefined (2.7a review
 * N-M1): a second dockerd on the default `moby` namespace shares the deployment dockerd's
 * containers in the system containerd, and its start-up cleanup may touch them.
 */
export function containerdNamespaceProblem(label: string, info: DaemonInfo): string | undefined {
  const namespaces = info.Containerd?.Namespaces;
  if (!namespaces?.Containers || !namespaces.Plugins) {
    return `${label} does not report its containerd namespaces`;
  }
  for (const namespace of [namespaces.Containers, namespaces.Plugins]) {
    if (namespace === "moby" || namespace === "plugins.moby") {
      return `${label} uses the default containerd namespace ${namespace}: start it with its own --containerd-namespace and --containerd-plugins-namespace`;
    }
  }
  return undefined;
}

/** Running processes and files, for the `/proc` fallback (a seam for tests). */
export interface ProcessSource {
  /** Each process's pid and argv. */
  processes(): Promise<{ pid: number; argv: string[] }[]>;
  /** A file's text; rejects with `code: "ENOENT"` when it does not exist. */
  readFile(path: string): Promise<string>;
}

const procSource: ProcessSource = {
  async processes() {
    const entries = await readdir("/proc");
    const found: { pid: number; argv: string[] }[] = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      // A process may exit between the listing and the read.
      const raw = await readFile(`/proc/${entry}/cmdline`, "utf8").catch(() => "");
      const argv = raw.split("\0").filter((arg) => arg !== "");
      if (argv.length > 0) found.push({ pid: Number(entry), argv });
    }
    return found;
  },
  readFile: (path) => readFile(path, "utf8"),
};

const DEFAULT_DAEMON_CONFIG = "/etc/docker/daemon.json";
const DEFAULT_DOCKER_HOST = "unix:///var/run/docker.sock";

/** The values of a dockerd flag in argv (`--name v`, `--name=v`, and `-s v` / `-s=v` for `short`). */
function flagValues(argv: readonly string[], name: string, short?: string): string[] {
  const values: string[] = [];
  const spellings = [`--${name}`, ...(short ? [`-${short}`] : [])];
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index] as string;
    for (const spelling of spellings) {
      if (arg === spelling && index + 1 < argv.length) values.push(argv[index + 1] as string);
      else if (arg.startsWith(`${spelling}=`)) values.push(arg.slice(spelling.length + 1));
    }
  }
  return values;
}

type DockerdMatch = { pid: number; argv: string[]; config: Record<string, unknown> };

async function inspectDockerdProcess(
  process: { pid: number; argv: string[] },
  target: string,
  source: ProcessSource,
): Promise<{ match?: DockerdMatch; error?: string }> {
  const flagHosts = flagValues(process.argv, "host", "H");
  const explicit = flagValues(process.argv, "config-file").at(-1);
  let config: Record<string, unknown> | undefined;
  try {
    config = JSON.parse(await source.readFile(explicit ?? DEFAULT_DAEMON_CONFIG)) as Record<
      string,
      unknown
    >;
  } catch (error) {
    // dockerd runs without its default config file; anything else leaves the daemon unknown.
    if (explicit === undefined && (error as { code?: string }).code === "ENOENT") config = {};
  }
  // dockerd refuses hosts in both places, so flag hosts alone decide when there are any.
  const configHosts = Array.isArray(config?.hosts) ? (config.hosts as string[]) : [];
  if (config === undefined && flagHosts.length === 0) {
    return {
      error: `cannot read the configuration of dockerd pid ${process.pid} (${explicit ?? DEFAULT_DAEMON_CONFIG}) to tell which socket it serves`,
    };
  }
  const hosts = flagHosts.length > 0 ? flagHosts : configHosts;
  let serves = false;
  for (const host of hosts.length > 0 ? hosts : [DEFAULT_DOCKER_HOST]) {
    if (host.startsWith("unix://") && (await canonical(host.slice(7))) === target) serves = true;
  }
  if (!serves) return {};
  if (config === undefined) {
    return {
      error: `cannot read the configuration of dockerd pid ${process.pid} (${explicit ?? DEFAULT_DAEMON_CONFIG})`,
    };
  }
  return { match: { ...process, config } };
}

/**
 * The containerd namespaces of the dockerd serving `socket`, from its command line and its
 * `--config-file` (Docker before 27 does not report them in /info). Fails closed: no matching
 * dockerd, several, or one whose configuration cannot be read is a problem (a string).
 */
export async function namespacesFromProcesses(
  socket: string,
  source: ProcessSource = procSource,
): Promise<{ Containers: string; Plugins: string } | string> {
  const target = await canonical(socket);
  let processes: { pid: number; argv: string[] }[];
  try {
    processes = await source.processes();
  } catch (error) {
    return `cannot list the processes: ${String(error)}`;
  }
  const matches: DockerdMatch[] = [];
  for (const process of processes.filter((p) => basename(p.argv[0] ?? "") === "dockerd")) {
    const inspected = await inspectDockerdProcess(process, target, source);
    if (inspected.error) return inspected.error;
    if (inspected.match) matches.push(inspected.match);
  }
  if (matches.length !== 1) {
    return `${matches.length === 0 ? "no" : matches.length} dockerd process(es) serve ${socket}${matches.length > 1 ? ` (pids ${matches.map((m) => m.pid).join(", ")})` : ""}`;
  }
  const [{ argv, config }] = matches as [DockerdMatch];
  const setting = (name: string, fallback: string) => {
    const flag = flagValues(argv, name).at(-1);
    if (flag !== undefined) return flag;
    return typeof config[name] === "string" ? (config[name] as string) : fallback;
  };
  return {
    Containers: setting("containerd-namespace", "moby"),
    Plugins: setting("containerd-plugins-namespace", "plugins.moby"),
  };
}

/**
 * The containerd namespace problem of the dockerd on `socket`: from /info, or on Docker before 27
 * from the serving process (fail closed).
 */
export async function daemonNamespaceProblem(
  label: string,
  socket: string,
  info: DaemonInfo,
  source: ProcessSource = procSource,
): Promise<string | undefined> {
  if (info.Containerd?.Namespaces?.Containers && info.Containerd.Namespaces.Plugins) {
    return containerdNamespaceProblem(label, info);
  }
  const namespaces = await namespacesFromProcesses(socket, source);
  if (typeof namespaces === "string") {
    return `${label} does not report its containerd namespaces and they cannot be read from its process: ${namespaces}`;
  }
  return containerdNamespaceProblem(label, { Containerd: { Namespaces: namespaces } });
}

async function daemonInfo(socket: string): Promise<DaemonInfo> {
  const answer = await engineGet(socket, "/info");
  if (answer.status !== 200) throw new Error(`HTTP ${answer.status} to /info`);
  return JSON.parse(answer.body) as DaemonInfo;
}

/**
 * Why the daemons of a reference-host run are unsafe, or undefined. Both dockerds (test containers
 * on `DOCKER_HOST`, the isolation Engine) have containerd namespaces of their own, and testcontainers
 * talks to the `DOCKER_HOST` daemon, not one chosen by `~/.testcontainers.properties` or a Docker
 * context (2.7a review L3): the daemon IDs must match.
 */
export async function referenceDaemonsProblem(
  env: NodeJS.ProcessEnv,
  isolationSocket?: string,
  runtimeDaemonId: () => Promise<string | undefined> = testcontainersDaemonId,
  source: ProcessSource = procSource,
): Promise<string | undefined> {
  const socket = (env.DOCKER_HOST ?? "").replace(/^unix:\/\//, "");
  let test: DaemonInfo;
  try {
    test = await daemonInfo(socket);
  } catch (error) {
    return `the DOCKER_HOST dockerd is unreachable: ${String(error)}`;
  }
  const testProblem = await daemonNamespaceProblem("the DOCKER_HOST dockerd", socket, test, source);
  if (testProblem) return testProblem;
  if (isolationSocket !== undefined) {
    let engine: DaemonInfo;
    try {
      engine = await daemonInfo(isolationSocket);
    } catch (error) {
      return `the dedicated isolation Engine is unreachable: ${String(error)}`;
    }
    const engineProblem = await daemonNamespaceProblem(
      "the dedicated isolation Engine",
      isolationSocket,
      engine,
      source,
    );
    if (engineProblem) return engineProblem;
  }
  const used = await runtimeDaemonId().catch(() => undefined);
  if (!test.ID || used !== test.ID) {
    return `testcontainers uses another dockerd than DOCKER_HOST (${used ?? "unknown"} vs ${test.ID ?? "unknown"}): remove docker.host / tc.host from ~/.testcontainers.properties and use the default Docker context`;
  }
  return undefined;
}

/** The ID of the dockerd testcontainers actually connects to. */
async function testcontainersDaemonId(): Promise<string | undefined> {
  const client = await getContainerRuntimeClient();
  return ((await client.container.dockerode.info()) as DaemonInfo).ID;
}
