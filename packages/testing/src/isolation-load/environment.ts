import { spawnSync } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { request } from "node:http";
import { isAbsolute, join } from "node:path";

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

/** GET a path of the Engine API over its Unix socket. */
export function engineGet(
  socket: string,
  path: string,
  timeoutMs = 5_000,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: socket, path: `/v1.44${path}`, method: "GET", timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("The Engine did not answer in time")));
    req.on("error", reject);
    req.end();
  });
}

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
  if (
    !isAbsolute(stateDirectory) ||
    (await realpath(stateDirectory).catch(() => "")) !== stateDirectory
  ) {
    return {
      ok: false,
      reason: `${ISOLATION_ENV.stateDirectory} must be an existing canonical path`,
    };
  }
  for (const sub of ["stage", "binds"]) {
    const info = await stat(join(stateDirectory, sub)).catch(() => undefined);
    if (!info?.isDirectory()) {
      return { ok: false, reason: `the guard state directory has no ${sub} directory` };
    }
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
