import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLogger,
  type DeviceEngineMeasurement,
  type DeviceEnginePairingState,
  KernelConfigSchema,
  loadConfig,
  OFFICIAL_IMAGE_MARKER,
  openDeviceEngineCli,
  secretValues,
} from "@capybara-hq/kernel";
import type { CliIo } from "../cli.js";

/** Container runtime indicators checked in `/proc/1/cgroup` on Linux. */
const CGROUP_CONTAINER_RE = /[/:_-](docker|containerd|kubepods|lxc|libpod|podman|crio)(?:[/.-]|$)/i;

/** Host checkout path to `docker/isolation-host/setup.sh`, relative to this module (`src/` or `dist/`). */
const CHECKOUT_SETUP_SCRIPT = fileURLToPath(
  new URL("../../../../docker/isolation-host/setup.sh", import.meta.url),
);

/** Package manifest of `@capybara-hq/capybara` (`src/` and `dist/` both sit one level below it). */
const CLI_PACKAGE_JSON = fileURLToPath(new URL("../../package.json", import.meta.url));

/** Read-only host probes used to detect container execution. */
export interface ContainerProbe {
  fileExists: (path: string) => boolean;
  readFile: (path: string) => string | undefined;
  env: NodeJS.ProcessEnv;
}

/** Injectable dependencies for {@link runDoctorIsolation} unit tests. */
export interface DoctorIsolationDeps {
  fileExists: (path: string) => boolean;
  readFile: (path: string) => string | undefined;
  version: string;
  scriptPath: string | undefined;
  runScript: (
    scriptPath: string,
    args: readonly string[],
    io: Pick<CliIo, "stdout" | "stderr" | "env" | "cwd">,
  ) => Promise<number>;
  /** The device Engine pairing record, read inside a kernel container (PostgreSQL only). */
  pairingState: (env: NodeJS.ProcessEnv) => Promise<DeviceEnginePairingState>;
  /** One challenge and attest through sandbox-proxy to the guard socket (inside a kernel container). */
  guardCheck: (env: NodeJS.ProcessEnv) => Promise<DeviceEngineMeasurement>;
  /** The host's Docker socket as the guard sees it (undefined: absent). */
  engineSocket: (path: string) => EngineSocketStat | undefined;
}

export interface EngineSocketStat {
  isSocket: boolean;
  uid: number;
  gid: number;
  mode: number;
}

/** The host Docker socket the device-engine guard mounts (docker/compose.yaml). */
export const DOCKER_SOCKET = "/var/run/docker.sock";

function statEngineSocket(path: string): EngineSocketStat | undefined {
  try {
    const s = statSync(path);
    return { isSocket: s.isSocket(), uid: s.uid, gid: s.gid, mode: s.mode };
  } catch {
    return undefined;
  }
}

async function measureGuard(env: NodeJS.ProcessEnv): Promise<DeviceEngineMeasurement> {
  const log = createLogger("error");
  const config = await loadConfig(env);
  log.addSecrets(secretValues(KernelConfigSchema, config));
  const cli = await openDeviceEngineCli(config, { logger: log });
  try {
    return await cli.measure(AbortSignal.timeout(15_000));
  } finally {
    await cli.close();
  }
}

function engineSocketProblem(s: EngineSocketStat): string | undefined {
  if (!s.isSocket) return "is not a socket";
  if (s.uid !== 0) return "is not owned by root";
  if (s.gid === 0) {
    return "is owned by gid 0: the device-engine guard refuses it (Docker Desktop's root:root). Linux hosts with root:docker are fine";
  }
  if ((s.mode & 0o002) !== 0) return "is writable by others";
  return undefined;
}

/**
 * The guard's own socket rule (spec §2.2, S6): a socket owned by root and a non-zero docker
 * group, not writable by others. Docker Desktop's socket is root:root, which the guard refuses.
 */
export function describeEngineSocket(
  path: string,
  s: EngineSocketStat | undefined,
): { ok: boolean; line: string } {
  if (s === undefined)
    return {
      ok: true,
      line: `Device Engine socket: ${path} not found (Docker devices need it on this host)`,
    };
  const mode = (s.mode & 0o777).toString(8).padStart(4, "0");
  const problem = engineSocketProblem(s);
  return problem === undefined
    ? {
        ok: true,
        line: `Device Engine socket: ${path} is root:${s.gid}, ${mode}; set CAPYBARA_DOCKER_GID=${s.gid} in .env`,
      }
    : { ok: false, line: `Device Engine socket: ${path} ${problem}` };
}

function guardErrorDetail(error: unknown): string {
  const e = error as { message?: unknown; details?: { reason?: unknown }[] };
  const reason = e?.details?.[0]?.reason;
  if (typeof reason === "string") return reason;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** What one attest through sandbox-proxy says about the guard: never a tag or an ID. */
export function describeGuardCheck(
  result: { measured: DeviceEngineMeasurement } | { error: unknown },
): string {
  if ("error" in result) {
    return `Device Engine guard: not reachable or refused (${guardErrorDetail(result.error)})`;
  }
  const m = result.measured;
  return m.allowMissingSourceForTests
    ? `Device Engine guard: runs with ${ALLOW_MISSING_SOURCE}: every kernel route refuses it (test_source_flag). Remove it and restart the guard.`
    : `Device Engine guard: attested through sandbox-proxy (mode ${m.mode}); the source header is required`;
}

/** The guard's test-only switch (#2304): it accepts requests without the proxy's source header. */
export const ALLOW_MISSING_SOURCE = "DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS";

async function readPairingState(env: NodeJS.ProcessEnv): Promise<DeviceEnginePairingState> {
  const log = createLogger("error");
  const config = await loadConfig(env);
  log.addSecrets(secretValues(KernelConfigSchema, config));
  const cli = await openDeviceEngineCli(config, { logger: log });
  try {
    return await cli.state();
  } finally {
    await cli.close();
  }
}

/** The pairing record as the operator reads it: never a tag, an Engine ID or an engine_id. */
export function describePairing(state: DeviceEnginePairingState): string[] {
  const devices = `${state.devices} Docker device(s) in ${state.orgs} org(s)`;
  if (!state.enrolled) {
    return [
      state.devices === 0
        ? `Device Engine pairing: not enrolled: the first successful attest enrolls it automatically (${devices})`
        : `Device Engine pairing: not enrolled, and Docker devices exist: run capybara device-engine enroll inside a kernel container (${devices})`,
    ];
  }
  return [
    `Device Engine pairing: enrolled, mode ${state.mode}, generation ${state.generation}, by ${state.enrolledBy} at ${state.enrolledAt}; ${devices}`,
    ...(state.deploymentMatches === false
      ? [
          "  WARNING: the record belongs to another deployment than CAPYBARA_DEPLOYMENT_ID: every Docker device fails closed until a human re-enrolls",
        ]
      : []),
  ];
}

/**
 * The fail-closed AppArmor rule (#2304 refuses every attest whose Engine reports no AppArmor) and
 * what it means on an SELinux host, with the fix. `selinux`: whether this host has SELinux active
 * (undefined: not known here, inside a container).
 */
export function appArmorNote(selinux: boolean | undefined): string[] {
  return [
    selinux === true
      ? "Device Engine: SELinux is active on this host. The device-engine guard refuses every attest without AppArmor, so Docker devices here are refused: the attest fails closed (device.unavailable)."
      : "Device Engine: the device-engine guard refuses every attest without AppArmor; on an SELinux host (Fedora, RHEL and derivatives) Docker reports no AppArmor, so Docker devices fail closed (device.unavailable).",
    "  Fix: run the device Engine on a host with AppArmor enabled (Debian or Ubuntu: the apparmor service on, Docker restarted) and check that `docker info --format '{{.SecurityOptions}}'` lists name=apparmor and name=seccomp,profile=builtin.",
  ];
}

function envFileValue(text: string | undefined, name: string): string | undefined {
  if (text === undefined) return undefined;
  let value: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m?.[1] === name) value = (m[2] ?? "").replace(/^(["'])(.*)\1$/, "$2");
  }
  return value;
}

function composeDir(precheckArgs: readonly string[]): string {
  const at = precheckArgs.indexOf("--compose-dir");
  return at >= 0 && precheckArgs[at + 1] ? (precheckArgs[at + 1] as string) : "/opt/capybara";
}

/**
 * Returns the first indicator showing this process runs inside a container, or undefined on a host.
 * Never shells out or probes Docker: a container cannot reliably inspect host isolation state.
 */
export function detectContainer(probe: ContainerProbe): string | undefined {
  for (const marker of [OFFICIAL_IMAGE_MARKER, "/.dockerenv", "/run/.containerenv"]) {
    if (probe.fileExists(marker)) return marker;
  }
  if (probe.env.container !== undefined && probe.env.container.trim() !== "") {
    return "env:container";
  }
  if (
    probe.env.KUBERNETES_SERVICE_HOST !== undefined &&
    probe.env.KUBERNETES_SERVICE_HOST.trim() !== ""
  ) {
    return "env:KUBERNETES_SERVICE_HOST";
  }
  const cgroup = probe.readFile("/proc/1/cgroup");
  if (cgroup !== undefined && CGROUP_CONTAINER_RE.test(cgroup)) {
    return "/proc/1/cgroup";
  }
  return undefined;
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * Builds the standalone host precheck command pinned to `version`, matching the exact format shown
 * by the platform admin console's isolation status card (`apps/web/src/lib/admin-isolation.ts`).
 */
export function hostIsolationPrecheckCommand(
  version: string,
  precheckArgs: readonly string[] = [],
): string {
  // Encode shell metacharacters as well as URL delimiters before inserting the release tag.
  const release = encodeURIComponent(version).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const hasComposeDir = precheckArgs.includes("--compose-dir");
  const args = hasComposeDir
    ? [...precheckArgs]
    : ["--compose-dir", "/opt/capybara", ...precheckArgs];
  const renderedArgs = args.map(shellQuote).join(" ");
  return `curl -fsSL https://raw.githubusercontent.com/capybara-hq/core/v${release}/docker/isolation-host/setup.sh -o capybara-isolation-setup.sh && sudo bash capybara-isolation-setup.sh precheck ${renderedArgs}`;
}

function readOptionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Reads the current `@capybara-hq/capybara` package version. */
export function cliPackageVersion(): string {
  const raw = readOptionalFile(CLI_PACKAGE_JSON);
  if (raw === undefined) return "0.1.0";
  const parsed = JSON.parse(raw) as { version?: unknown };
  return typeof parsed.version === "string" && parsed.version.trim() !== ""
    ? parsed.version.trim()
    : "0.1.0";
}

function resolveSetupScript(
  cwd: string,
  fileExists: (path: string) => boolean,
): string | undefined {
  if (fileExists(CHECKOUT_SETUP_SCRIPT)) return CHECKOUT_SETUP_SCRIPT;
  const fromCwd = join(cwd, "docker/isolation-host/setup.sh");
  if (fileExists(fromCwd)) return fromCwd;
  return undefined;
}

function spawnPrecheck(
  scriptPath: string,
  args: readonly string[],
  io: Pick<CliIo, "stdout" | "stderr" | "env" | "cwd">,
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("bash", [scriptPath, "precheck", ...args], {
      cwd: io.cwd,
      env: io.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk: Buffer | string) => {
      io.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      io.stderr.write(chunk);
    });
    child.on("error", (err) => {
      io.stderr.write(
        `capybara doctor isolation: failed to run bash ${scriptPath}: ${err.message}\n`,
      );
      resolve(1);
    });
    child.on("close", (code) => {
      resolve(code ?? 1);
    });
  });
}

async function runDoctorInContainer(
  options: { precheckArgs: readonly string[] },
  io: Pick<CliIo, "stdout" | "stderr" | "env">,
  deps: Pick<DoctorIsolationDeps, "version" | "pairingState" | "guardCheck">,
): Promise<number> {
  // Inside a kernel container: the pairing record (PostgreSQL) is readable, the host is not.
  try {
    for (const line of describePairing(await deps.pairingState(io.env)))
      io.stdout.write(`${line}\n`);
  } catch (e) {
    io.stdout.write(
      `Device Engine pairing: unavailable here (${e instanceof Error ? e.message : String(e)})\n`,
    );
  }
  // The guard socket end to end: sandbox-proxy, then the guard's challenge and attest.
  const check = await deps.guardCheck(io.env).then(
    (measured) => ({ measured }),
    (error: unknown) => ({ error }),
  );
  io.stdout.write(`${describeGuardCheck(check)}\n`);
  for (const line of appArmorNote(undefined)) io.stdout.write(`${line}\n`);
  const command = hostIsolationPrecheckCommand(deps.version, options.precheckArgs);
  io.stderr.write(
    "capybara doctor isolation must run on the Docker host, not inside a container.\n" +
      "A container shares the kernel but cannot inspect the host's cgroup view, Docker contexts, " +
      "dedicated Engine socket, or state directory mount.\n\n" +
      "Run the read-only host precheck on the Docker host instead:\n" +
      `  ${command}\n\n` +
      "See https://github.com/capybara-hq/core/blob/main/docs/deploy/README.md#host-preflight\n",
  );
  return 1;
}

function checkHostGuardAndSocket(
  precheckArgs: readonly string[],
  io: Pick<CliIo, "stdout" | "stderr" | "env">,
  readFile: (path: string) => string | undefined,
  engineSocket: (path: string) => EngineSocketStat | undefined,
): boolean {
  // On the host: the AppArmor rule against this host's SELinux state, and the guard's test switch
  // in the compose directory's .env (the guard's environment comes from it; C2b wires the guard).
  const enforce = readFile("/sys/fs/selinux/enforce");
  for (const line of appArmorNote(enforce !== undefined && enforce.trim() === "1")) {
    io.stdout.write(`${line}\n`);
  }
  const dir = composeDir(precheckArgs);
  const envPath = join(dir, ".env");
  const allowMissing =
    envFileValue(readFile(envPath), ALLOW_MISSING_SOURCE) ?? io.env[ALLOW_MISSING_SOURCE];
  let flagged = false;
  if (allowMissing?.trim().toLowerCase() === "true") {
    flagged = true;
    io.stderr.write(
      `Device Engine guard: ${ALLOW_MISSING_SOURCE}=true (${envPath}). The guard then accepts requests without sandbox-proxy's source header, which only tests may do. Remove it and restart the guard.\n`,
    );
  } else {
    io.stdout.write(
      `Device Engine guard: ${ALLOW_MISSING_SOURCE}: not set in ${envPath} (the guard requires the source header)\n`,
    );
  }
  const socket = describeEngineSocket(DOCKER_SOCKET, engineSocket(DOCKER_SOCKET));
  (socket.ok ? io.stdout : io.stderr).write(`${socket.line}\n`);
  if (!socket.ok) flagged = true;
  return flagged;
}

/**
 * Runs the host isolation precheck (`docker/isolation-host/setup.sh precheck`) from a host
 * checkout. Inside a container it refuses to guess host capabilities and prints the standalone
 * host command instead.
 */
export async function runDoctorIsolation(
  options: { precheckArgs: readonly string[] },
  io: Pick<CliIo, "stdout" | "stderr" | "env" | "cwd">,
  overrides: Partial<DoctorIsolationDeps> = {},
): Promise<number> {
  const fileExists = overrides.fileExists ?? existsSync;
  const readFile = overrides.readFile ?? readOptionalFile;
  const version = overrides.version ?? cliPackageVersion();
  const runScript = overrides.runScript ?? spawnPrecheck;
  const pairingState = overrides.pairingState ?? readPairingState;
  const guardCheck = overrides.guardCheck ?? measureGuard;
  const engineSocket = overrides.engineSocket ?? statEngineSocket;

  const container = detectContainer({ fileExists, readFile, env: io.env });
  if (container !== undefined) {
    return runDoctorInContainer(options, io, { version, pairingState, guardCheck });
  }

  const scriptPath =
    "scriptPath" in overrides ? overrides.scriptPath : resolveSetupScript(io.cwd, fileExists);
  if (scriptPath === undefined) {
    const command = hostIsolationPrecheckCommand(version, options.precheckArgs);
    io.stderr.write(
      "capybara doctor isolation could not find docker/isolation-host/setup.sh in this directory.\n" +
        "Run the read-only host precheck directly on the Docker host:\n" +
        `  ${command}\n`,
    );
    return 1;
  }

  const flagged = checkHostGuardAndSocket(options.precheckArgs, io, readFile, engineSocket);
  const code = await runScript(scriptPath, options.precheckArgs, io);
  return flagged && code === 0 ? 1 : code;
}
