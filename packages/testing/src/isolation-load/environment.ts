import { spawnSync } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { engineGet } from "../isolation/engine.js";
import { stateDirectoryProblem } from "../isolation/state-directory.js";

export { engineGet };

/**
 * The isolation profile the harness needs, as the deploy guide's "Supervised third-party
 * extensions" describes it: Linux, a dedicated Docker Engine with user namespace remapping (or
 * rootless with the systemd cgroup driver) on cgroup v2 with the built-in seccomp profile, the
 * `capybara-extension-runtime` image built from this checkout (`docker build --target
 * extension-runtime -f docker/kernel.Dockerfile .`) loaded on that Engine, and a guard state
 * directory with `stage` and `binds` on one filesystem, traversable by the remapped sandbox user.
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
  const remapped =
    security.some((option) => option.startsWith("name=userns")) ||
    (security.some((option) => option.startsWith("name=rootless")) &&
      info.CgroupDriver === "systemd");
  if (info.OSType !== "linux" || info.CgroupVersion !== "2") {
    return { ok: false, reason: "the dedicated Engine must run Linux containers on cgroup v2" };
  }
  if (!remapped) {
    return {
      ok: false,
      reason:
        "the dedicated Engine needs user namespace remapping or rootless with systemd cgroups",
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
export const PROD_ENGINE_SOCKET = "/run/capybara-isolation-engine/engine.sock";
/** The deployment's own isolation settings (Compose environment, setup.sh's staged file). */
const PROD_KEYS = {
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
  for (const forbidden of [PROD_ENGINE_SOCKET, ...prod("engineSocket")]) {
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
  const forbidden = [...DEFAULT_DOCKER_SOCKETS, PROD_ENGINE_SOCKET, isolationSocket].filter(
    (value): value is string => value !== undefined,
  );
  for (const other of forbidden) {
    if (path === (await canonical(other))) {
      return `DOCKER_HOST is ${other}: the test containers need a dedicated dockerd of their own`;
    }
  }
  return undefined;
}

/**
 * Published ports of the test containers that listen beyond loopback, e.g. `0.0.0.0:32768`, from
 * `docker ps` on `DOCKER_HOST`. A reference host's test dockerd runs with `--ip 127.0.0.1`.
 */
export function publishedBeyondLoopback(): string[] {
  const result = spawnSync("docker", ["ps", "--format", "{{.Names}} {{.Ports}}"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  if (result.status !== 0) return ["docker ps failed"];
  return result.stdout
    .split("\n")
    .filter((line) => /(?:^|[\s,])(?:0\.0\.0\.0|\[?::\]?):\d+->/.test(line))
    .map((line) => line.trim());
}
