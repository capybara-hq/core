import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OFFICIAL_IMAGE_MARKER } from "@capybara-hq/kernel";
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

  const container = detectContainer({ fileExists, readFile, env: io.env });
  if (container !== undefined) {
    const command = hostIsolationPrecheckCommand(version, options.precheckArgs);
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

  return runScript(scriptPath, options.precheckArgs, io);
}
