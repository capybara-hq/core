import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SETUP_SCRIPT = join(REPO_ROOT, "docker/isolation-host/setup.sh");

interface EngineInfoFixture {
  ID?: string | null;
  OSType?: string;
  CgroupVersion?: string;
  CgroupDriver?: string;
  CpuCfsQuota?: boolean;
  CpuCfsPeriod?: boolean;
  MemoryLimit?: boolean;
  SwapLimit?: boolean;
  PidsLimit?: boolean;
  SecurityOptions?: string[];
  DockerRootDir?: string;
}

interface FixtureOptions {
  /** Whether to create a real Unix socket at the precheck socket path. Default: true. */
  createSocket?: boolean;
  /** Numeric UID reported by `stat -c '%u:%g %a'` for the engine socket. Default: "0". */
  socketUid?: string;
  /** Numeric GID reported by `stat -Lc %g` / `stat -c %u:%g %a` for the engine socket. Default: "990". */
  socketGid?: string;
  /** Mode reported for the engine socket (octal, e.g. "660"). Default: "660". */
  socketMode?: string;
  /** Owner and mode reported for the engine socket directory. Default: "0:990 750". */
  socketDirOwnerMode?: string;
  /** Extra file created inside the engine socket directory for this case. */
  extraSocketDirEntry?: string;
  /** Make the socket directory unreadable so `ls -1A` fails. */
  socketDirUnreadable?: boolean;
  /** Replace the precheck socket path with a symlink to the real socket. */
  socketIsSymlink?: boolean;
  /** Default Compose Engine ID reported by `docker info --format {{.ID}}`. Default: "compose-daemon-1". */
  defaultEngineId?: string;
  /** Dedicated Engine `/v1.44/info` payload, or "unreachable" / raw string. */
  engineInfo?: EngineInfoFixture | "unreachable" | string;
  /** Override `findmnt -n -T <path> -o TARGET` for `stage` and `binds`. */
  stageMountTarget?: string;
  bindsMountTarget?: string;
  /** Runtime image OS and declared volumes reported by `docker image inspect`. */
  runtimeImageOs?: string;
  runtimeImageVolumes?: string[];
  /** Override `state_dir/stage` owner/mode reported by `stat -c '%u:%g %a'`. */
  stageOwnerMode?: string;
}

const VALID_ENGINE_INFO: EngineInfoFixture = {
  ID: "dedicated-engine-2",
  OSType: "linux",
  CgroupVersion: "2",
  CgroupDriver: "systemd",
  CpuCfsQuota: true,
  CpuCfsPeriod: true,
  MemoryLimit: true,
  SwapLimit: true,
  PidsLimit: true,
  SecurityOptions: ["name=seccomp,profile=builtin", "name=userns"],
  DockerRootDir: "/var/lib/capybara-isolation/docker/165536.165536",
};

const IMAGE_ID = `sha256:${"a".repeat(64)}`;

let mountDir = "";
let workDir = "";
let binDir = "";
let configDir = "";
let fixturesDir = "";
let stateImage = "";
let socketDir = "";
let socketPath = "";
let symlinkSocketDir = "";
let symlinkSocketPath = "";
let socketServer: Server | undefined;

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, "utf8");
  chmodSync(path, 0o755);
}

function spawnBash(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", args, {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

beforeAll(async () => {
  // Keep mountDir under /tmp with a short path: setup.sh caps --state-mount at 31 chars.
  mountDir = mkdtempSync("/tmp/capy-m-");
  workDir = mkdtempSync(join(tmpdir(), "capybara-precheck-"));
  binDir = join(workDir, "bin");
  configDir = join(workDir, "config");
  fixturesDir = join(workDir, "fixtures");
  const stateDir = join(mountDir, "state");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(fixturesDir, { recursive: true });
  mkdirSync(join(stateDir, "binds"), { recursive: true });
  mkdirSync(join(stateDir, "stage"), { recursive: true });

  stateImage = join(workDir, "state.ext4");
  writeFileSync(stateImage, "");
  writeFileSync(
    join(configDir, "runtime.env"),
    `VERSION=0.1.0\nDIGEST=${"b".repeat(64)}\nIMAGE_ID=${IMAGE_ID}\n`,
  );

  socketDir = join(workDir, "socket");
  mkdirSync(socketDir, { recursive: true });
  socketPath = join(socketDir, "engine.sock");
  socketServer = createServer();
  await new Promise<void>((resolve, reject) => {
    socketServer?.once("error", reject);
    socketServer?.listen(socketPath, () => {
      socketServer?.off("error", reject);
      resolve();
    });
  });
  symlinkSocketDir = join(workDir, "symlink-socket");
  mkdirSync(symlinkSocketDir, { recursive: true });
  symlinkSocketPath = join(symlinkSocketDir, "engine.sock");
  symlinkSync(socketPath, symlinkSocketPath);

  // Create PATH shims once per file so each case only swaps fixture files.
  writeExecutable(
    join(binDir, "docker"),
    `#!/bin/sh
set -eu
fixtures='${fixturesDir}'
host_arg=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --host) host_arg="$2"; shift 2 ;;
    *) break ;;
  esac
done
if [ -n "$host_arg" ] && [ "$host_arg" != "unix:///run/docker.sock" ]; then
  : > "$fixtures/docker-isolated-called"
fi
sub="\${1:-}"
shift || true
if [ "$sub" = "info" ]; then
  fmt=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --format) fmt="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  case "$fmt" in
    "{{.ID}}") cat "$fixtures/default-id"; printf '\\n' ;;
    "{{.CgroupVersion}}") printf '2\\n' ;;
    *"SecurityOptions"*) printf 'name=seccomp,profile=builtin\\n' ;;
    "{{.DockerRootDir}}") printf '/var/lib/docker\\n' ;;
    *"HTTPProxy"*) printf '\\n' ;;
    *"Mirrors"*) printf '\\n' ;;
    *) printf 'Docker 27.0.0, cgroup v2 driver systemd, root /var/lib/docker, storage overlay2, 0 running / 0 containers\\n' ;;
  esac
  exit 0
fi
if [ "$sub" = "ps" ]; then
  exit 0
fi
if [ "$sub" = "image" ] && [ "\${1:-}" = "inspect" ]; then
  shift
  fmt=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --format) fmt="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  case "$fmt" in
    "{{.Os}}") cat "$fixtures/image-os"; printf '\\n' ;;
    *"Config.Volumes"*) cat "$fixtures/image-volumes"; printf '\\n' ;;
    *) printf '[{"Id":"${IMAGE_ID}"}]\\n' ;;
  esac
  exit 0
fi
exit 1
`,
  );

  writeExecutable(
    join(binDir, "curl"),
    `#!/bin/sh
set -eu
fixtures='${fixturesDir}'
: > "$fixtures/curl-called"
if [ -f "$fixtures/curl-fail" ]; then
  exit 7
fi
cat "$fixtures/engine-info.json"
`,
  );

  writeExecutable(
    join(binDir, "stat"),
    `#!/bin/sh
set -eu
fixtures='${fixturesDir}'
case "$1" in
  -Lc)
    cat "$fixtures/socket-gid"
    printf '\\n'
    ;;
  -fc)
    printf 'cgroup2fs\\n'
    ;;
  -c)
    fmt="\${2:-}"
    target="\${3:-}"
    case "$target" in
      */stage) cat "$fixtures/stage-mode"; printf '\\n' ;;
      */socket|*/symlink-socket|*/unreadable-socket) cat "$fixtures/socket-dir-mode"; printf '\\n' ;;
      *.sock)
        if [ "$fmt" = "%g" ]; then
          cat "$fixtures/socket-gid"; printf '\\n'
        else
          uid="$(cat "$fixtures/socket-uid")"
          gid="$(cat "$fixtures/socket-gid")"
          mode="$(cat "$fixtures/socket-mode")"
          printf '%s:%s %s\\n' "$uid" "$gid" "$mode"
        fi
        ;;
      *) printf '10002:10002 755\\n' ;;
    esac
    ;;
  *) exit 1 ;;
esac
`,
  );

  writeExecutable(
    join(binDir, "findmnt"),
    `#!/bin/sh
set -eu
fixtures='${fixturesDir}'
mount_dir='${mountDir}'
mode=""
target=""
output=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --verify) exit 0 ;;
    -M) mode="M"; target="$2"; shift 2 ;;
    -T) mode="T"; target="$2"; shift 2 ;;
    -o) output="$2"; shift 2 ;;
    -n|-rn|--fstab) shift ;;
    *) shift ;;
  esac
done
if [ "$mode" = "M" ] && [ "$target" = "$mount_dir" ]; then
  case "$output" in
    SOURCE) printf '/dev/loop0\\n' ;;
    FSTYPE,SIZE,OPTIONS) printf 'ext4 4G rw,nosuid,nodev\\n' ;;
    *) printf '%s\\n' "$mount_dir" ;;
  esac
  exit 0
fi
if [ "$mode" = "T" ]; then
  case "$output" in
    FSTYPE) printf 'ext4\\n' ;;
    TARGET)
      case "$target" in
        */stage) cat "$fixtures/stage-target"; printf '\\n' ;;
        */binds) cat "$fixtures/binds-target"; printf '\\n' ;;
        *) printf '%s\\n' "$mount_dir" ;;
      esac
      ;;
    *) printf '%s\\n' "$mount_dir" ;;
  esac
  exit 0
fi
exit 0
`,
  );

  writeExecutable(
    join(binDir, "losetup"),
    `#!/bin/sh
printf '%s\\n' '${stateImage}'
`,
  );

  writeExecutable(
    join(binDir, "systemctl"),
    `#!/bin/sh
if [ "\${1:-}" = "is-active" ] && [ "\${2:-}" = "--quiet" ] && [ "\${3:-}" = "capybara-isolation-engine.service" ]; then
  exit 0
fi
exit 1
`,
  );

  writeExecutable(
    join(binDir, "getent"),
    `#!/bin/sh
if [ "\${1:-}" = "group" ] && [ "\${2:-}" = "capybara-isolate-engine" ]; then
  printf 'capybara-isolate-engine:x:990:\\n'
  exit 0
fi
exit 2
`,
  );

  // Avoid slow directory-service lookups on macOS for nonexistent system users and processes.
  writeExecutable(join(binDir, "id"), "#!/bin/sh\nexit 1\n");
  writeExecutable(join(binDir, "pgrep"), "#!/bin/sh\nexit 1\n");

  // macOS assesses a newly written executable on its first exec (about 0.1-0.3 s per shim
  // here). Pay that once in setup so the first case does not absorb it in its own time budget.
  for (const shim of readdirSync(binDir)) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(join(binDir, shim), [], { stdio: "ignore" });
      child.on("error", reject);
      child.on("close", () => resolve());
    });
  }
});

afterAll(async () => {
  if (socketServer !== undefined) {
    const server = socketServer;
    socketServer = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (mountDir !== "") rmSync(mountDir, { recursive: true, force: true });
  if (workDir !== "") rmSync(workDir, { recursive: true, force: true });
});

async function runPrecheckWithFixtures(options: FixtureOptions = {}): Promise<{
  status: number;
  stdout: string;
  stderr: string;
  mountDir: string;
  curlCalled: boolean;
  dockerIsolatedCalled: boolean;
}> {
  writeFileSync(join(fixturesDir, "default-id"), options.defaultEngineId ?? "compose-daemon-1");
  writeFileSync(join(fixturesDir, "socket-uid"), options.socketUid ?? "0");
  writeFileSync(join(fixturesDir, "socket-gid"), options.socketGid ?? "990");
  writeFileSync(join(fixturesDir, "socket-mode"), options.socketMode ?? "660");
  writeFileSync(join(fixturesDir, "socket-dir-mode"), options.socketDirOwnerMode ?? "0:990 750");
  writeFileSync(join(fixturesDir, "stage-target"), options.stageMountTarget ?? mountDir);
  writeFileSync(join(fixturesDir, "binds-target"), options.bindsMountTarget ?? mountDir);
  writeFileSync(join(fixturesDir, "stage-mode"), options.stageOwnerMode ?? "10002:10001 2770");
  writeFileSync(join(fixturesDir, "image-os"), options.runtimeImageOs ?? "linux");
  writeFileSync(
    join(fixturesDir, "image-volumes"),
    (options.runtimeImageVolumes ?? []).map(() => "volume ").join(""),
  );
  rmSync(join(fixturesDir, "curl-called"), { force: true });
  rmSync(join(fixturesDir, "docker-isolated-called"), { force: true });

  const extraFile = options.extraSocketDirEntry
    ? join(socketDir, options.extraSocketDirEntry)
    : undefined;
  if (extraFile) writeFileSync(extraFile, "extra");

  let unreadableDir: string | undefined;
  if (options.socketDirUnreadable) {
    unreadableDir = join(workDir, "unreadable-socket");
    mkdirSync(unreadableDir, { recursive: true });
    chmodSync(unreadableDir, 0o111);
  }

  const curlFailFile = join(fixturesDir, "curl-fail");
  const engineInfo = options.engineInfo ?? VALID_ENGINE_INFO;
  if (engineInfo === "unreachable") {
    writeFileSync(curlFailFile, "1");
  } else {
    rmSync(curlFailFile, { force: true });
    writeFileSync(
      join(fixturesDir, "engine-info.json"),
      typeof engineInfo === "string" ? engineInfo : JSON.stringify(engineInfo),
    );
  }

  let effectiveSocket = socketPath;
  if (options.createSocket === false) effectiveSocket = join(socketDir, "missing-engine.sock");
  else if (options.socketIsSymlink) effectiveSocket = symlinkSocketPath;
  else if (unreadableDir) effectiveSocket = join(unreadableDir, "engine.sock");

  try {
    const result = await spawnBash(
      [
        SETUP_SCRIPT,
        "precheck",
        "--any-os",
        "--state-mount",
        mountDir,
        "--state-image",
        stateImage,
      ],
      {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        CAPYBARA_ISOLATION_PRECHECK_SOCKET: effectiveSocket,
        CAPYBARA_ISOLATION_PRECHECK_CONFIG_DIR: configDir,
      },
    );
    return {
      ...result,
      mountDir,
      curlCalled: existsSync(join(fixturesDir, "curl-called")),
      dockerIsolatedCalled: existsSync(join(fixturesDir, "docker-isolated-called")),
    };
  } finally {
    if (extraFile) rmSync(extraFile, { force: true });
    if (unreadableDir) {
      chmodSync(unreadableDir, 0o755);
      rmSync(unreadableDir, { recursive: true, force: true });
    }
  }
}

describe("docker/isolation-host/setup.sh precheck runtime checks", () => {
  it("passes Engine runtime, state mount, and runtime image checks with userns-remap", async () => {
    const r = await runPrecheckWithFixtures();
    expect(r.stdout).toContain("ok    socket ");
    expect(r.stdout).toContain("ok    host preflight:");
    expect(r.stdout).toContain(`ok    ${r.mountDir}/state/binds (10002:10002 755)`);
    expect(r.stdout).toContain(`ok    ${r.mountDir}/state/stage (10002:10001 2770)`);
    expect(r.stdout).toContain("is on the dedicated Engine (linux, no declared volumes)");
  });

  it("blocks rootless Docker even with systemd cgroup driver because guard and peer probe require UID 0", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: {
        ...VALID_ENGINE_INFO,
        CgroupDriver: "systemd",
        SecurityOptions: ["name=seccomp,profile=builtin", "name=rootless"],
      },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK dedicated Engine runs rootless Docker (name=rootless)");
  });

  it("blocks when the dedicated Engine socket is missing", async () => {
    const r = await runPrecheckWithFixtures({ createSocket: false });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK ");
    expect(r.stdout).toContain("missing-engine.sock is missing");
  });

  it("blocks when the dedicated Engine socket has GID 0", async () => {
    const r = await runPrecheckWithFixtures({ socketGid: "0" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK socket GID 0 must be the non-zero GID");
  });

  it("blocks when the dedicated Engine socket GID does not match the engine group", async () => {
    const r = await runPrecheckWithFixtures({ socketGid: "777" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK socket GID 777 must be the non-zero GID");
  });

  it("blocks when the dedicated Engine does not answer on its socket", async () => {
    const r = await runPrecheckWithFixtures({ engineInfo: "unreachable" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK the dedicated Engine does not answer on its socket");
  });

  it("blocks when the dedicated Engine returns invalid JSON", async () => {
    const r = await runPrecheckWithFixtures({ engineInfo: "not-json" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK the dedicated Engine returned invalid JSON from /info");
  });

  it("blocks when the dedicated Engine ID matches the default Compose Engine", async () => {
    const r = await runPrecheckWithFixtures({
      defaultEngineId: "same-daemon-id",
      engineInfo: { ...VALID_ENGINE_INFO, ID: "same-daemon-id" },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain(
      "BLOCK dedicated Engine ID matches the default Compose Engine (same-daemon-id)",
    );
  });

  it("blocks when the default Compose Engine ID is unavailable", async () => {
    const r = await runPrecheckWithFixtures({ defaultEngineId: "" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK default Compose Engine ID is unavailable");
  });

  it("blocks when dedicated Engine OSType is not linux", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: { ...VALID_ENGINE_INFO, OSType: "windows" },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK dedicated Engine OSType is windows, expected linux");
  });

  it("blocks when dedicated Engine CgroupVersion is not 2", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: { ...VALID_ENGINE_INFO, CgroupVersion: "1" },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK dedicated Engine CgroupVersion is 1, expected 2");
  });

  it("blocks when CpuCfsQuota is false", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: { ...VALID_ENGINE_INFO, CpuCfsQuota: false },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK dedicated Engine CpuCfsQuota is false, expected true");
  });

  it("blocks when CpuCfsPeriod is false", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: { ...VALID_ENGINE_INFO, CpuCfsPeriod: false },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK dedicated Engine CpuCfsPeriod is false, expected true");
  });

  it("blocks when MemoryLimit is false", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: { ...VALID_ENGINE_INFO, MemoryLimit: false },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK dedicated Engine MemoryLimit is false, expected true");
  });

  it("blocks when SwapLimit is false", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: { ...VALID_ENGINE_INFO, SwapLimit: false },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK dedicated Engine SwapLimit is false, expected true");
  });

  it("blocks when PidsLimit is false", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: { ...VALID_ENGINE_INFO, PidsLimit: false },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK dedicated Engine PidsLimit is false, expected true");
  });

  it("blocks when built-in seccomp profile is missing", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: { ...VALID_ENGINE_INFO, SecurityOptions: ["name=userns"] },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain(
      "BLOCK dedicated Engine lacks the built-in seccomp profile (name=seccomp,profile=builtin)",
    );
  });

  it("blocks when userns-remap is missing", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: {
        ...VALID_ENGINE_INFO,
        SecurityOptions: ["name=seccomp,profile=builtin"],
      },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK dedicated Engine lacks userns-remap (name=userns)");
  });

  it("blocks rootless Docker with cgroupfs consistently as unsupported", async () => {
    const r = await runPrecheckWithFixtures({
      engineInfo: {
        ...VALID_ENGINE_INFO,
        CgroupDriver: "cgroupfs",
        SecurityOptions: ["name=seccomp,profile=builtin", "name=rootless"],
      },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("BLOCK dedicated Engine runs rootless Docker (name=rootless)");
  });

  it("blocks when stage and binds are on different mounts, even if stage permissions differ", async () => {
    const r = await runPrecheckWithFixtures({
      stageMountTarget: "/var/tmp",
      stageOwnerMode: "10002:10001 755",
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain(
      `BLOCK ${r.mountDir}/state/stage is on /var/tmp, expected ${r.mountDir}`,
    );
    expect(r.stdout).toContain(
      `BLOCK ${r.mountDir}/state/stage (/var/tmp) and ${r.mountDir}/state/binds (${r.mountDir}) must share one mount`,
    );
  });

  it("blocks when the runtime image is not linux", async () => {
    const r = await runPrecheckWithFixtures({ runtimeImageOs: "darwin" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("has Os=darwin, expected linux");
  });

  it("blocks when the runtime image declares Volumes", async () => {
    const r = await runPrecheckWithFixtures({ runtimeImageVolumes: ["/data"] });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain(
      "declares Volumes; the isolated runtime requires an image without declared volumes",
    );
  });

  it("blocks when the dedicated Engine socket directory contains extra entries and skips querying the socket", async () => {
    const r = await runPrecheckWithFixtures({ extraSocketDirEntry: "dockerd.pid" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("must contain only engine.sock");
    expect(r.curlCalled).toBe(false);
    expect(r.dockerIsolatedCalled).toBe(false);
  });

  it("blocks when the dedicated Engine socket directory cannot be listed (fail closed, skips curl)", async () => {
    const r = await runPrecheckWithFixtures({ socketDirUnreadable: true });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("cannot list ");
    expect(r.curlCalled).toBe(false);
    expect(r.dockerIsolatedCalled).toBe(false);
  });

  it("blocks when the dedicated Engine socket directory has the wrong owner or mode and skips curl", async () => {
    const r = await runPrecheckWithFixtures({ socketDirOwnerMode: "0:0 755" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("must be 0:990 mode 0750");
    expect(r.curlCalled).toBe(false);
    expect(r.dockerIsolatedCalled).toBe(false);
  });

  it("blocks when the dedicated Engine socket is a symlink and skips curl", async () => {
    const r = await runPrecheckWithFixtures({ socketIsSymlink: true });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("must not be a symlink");
    expect(r.curlCalled).toBe(false);
    expect(r.dockerIsolatedCalled).toBe(false);
  });

  it("blocks when the dedicated Engine socket is not owned by root (UID 0) and skips curl", async () => {
    const r = await runPrecheckWithFixtures({ socketUid: "1000" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("socket UID 1000 must be 0 (root)");
    expect(r.curlCalled).toBe(false);
    expect(r.dockerIsolatedCalled).toBe(false);
  });

  it("blocks when the dedicated Engine socket is world-writable and skips curl", async () => {
    const r = await runPrecheckWithFixtures({ socketMode: "666" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("world-writable");
    expect(r.curlCalled).toBe(false);
    expect(r.dockerIsolatedCalled).toBe(false);
  });

  it("plans RuntimeDirectoryPreserve=yes, the dedicated socket dir, and no ExecStartPost in engine --dry-run", async () => {
    const r = await spawnBash([SETUP_SCRIPT, "engine", "--any-os", "--dry-run"], {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    });
    expect(r.stdout).toContain(
      '"hosts": ["unix:///run/capybara-isolation-engine/socket/engine.sock"]',
    );
    expect(r.stdout).toContain("RuntimeDirectory=capybara-isolation-engine");
    expect(r.stdout).toContain("RuntimeDirectoryPreserve=yes");
    expect(r.stdout).toContain(
      "ExecStartPre=/usr/bin/install -d -m 0750 -o 0 -g capybara-isolate-engine /run/capybara-isolation-engine/socket",
    );
    expect(r.stdout).not.toContain("ExecStartPost=");
  });

  it("stops engine --dry-run before switching a legacy deployment when release version or PG args are missing", async () => {
    const legacyCompose = join(workDir, "legacy-compose");
    mkdirSync(legacyCompose, { recursive: true });
    writeFileSync(join(legacyCompose, "compose.yaml"), "services: {}\n");
    writeFileSync(
      join(legacyCompose, ".env"),
      [
        "CAPYBARA_VERSION=0.0.0-mismatch",
        "# BEGIN capybara-isolation-host",
        "CAPYBARA_EXTENSION_ENGINE_SOCKET=/run/capybara-isolation-engine/engine.sock",
        "# END capybara-isolation-host",
        "",
      ].join("\n"),
    );
    const bad = await spawnBash(
      [SETUP_SCRIPT, "engine", "--any-os", "--dry-run", "--compose-dir", legacyCompose],
      {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      },
    );
    expect(bad.status).toBe(2);
    expect(bad.stdout).toContain(
      "STOP  a real run stops here: switching to /run/capybara-isolation-engine/socket",
    );
    expect(bad.stdout).toContain("update CAPYBARA_VERSION and pre-pull images");
    expect(bad.stdout).toContain("PostgreSQL socket is not configured");

    // Once CAPYBARA_VERSION matches the release checkout AND the bundled postgres container is
    // running and refuses password-less local logins, the upgrade readiness gate emits no STOP.
    const composeYaml = readFileSync(join(REPO_ROOT, "docker/compose.yaml"), "utf8");
    const match = composeYaml.match(/capybara-api:\$\{CAPYBARA_VERSION:-([^}]+)\}/);
    expect(match?.[1]).toBeTruthy();
    writeFileSync(
      join(legacyCompose, ".env"),
      [
        `CAPYBARA_VERSION=${match?.[1]}`,
        "# BEGIN capybara-isolation-host",
        "CAPYBARA_EXTENSION_ENGINE_SOCKET=/run/capybara-isolation-engine/engine.sock",
        "# END capybara-isolation-host",
        "",
      ].join("\n"),
    );
    const readyBin = join(workDir, "ready-pg-bin");
    mkdirSync(readyBin, { recursive: true });
    writeExecutable(
      join(readyBin, "docker"),
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    --host) shift 2 ;;
    *) break ;;
  esac
done
case "\${1:-}" in
  info) printf 'compose-daemon-1\\n'; exit 0 ;;
  ps) exit 0 ;;
  compose)
    shift
    case "\${1:-}" in
      ps) printf 'pg-container-id\\n'; exit 0 ;;
      exec) printf 'psql: error: connection to server failed: fe_sendauth: no password supplied\\n' >&2; exit 2 ;;
    esac
    ;;
esac
exit 0
`,
    );
    const ready = await spawnBash(
      [
        SETUP_SCRIPT,
        "engine",
        "--any-os",
        "--dry-run",
        "--compose-dir",
        legacyCompose,
        "--bundled-postgres",
      ],
      {
        ...process.env,
        PATH: `${readyBin}:${binDir}:${process.env.PATH ?? ""}`,
      },
    );
    expect(ready.stdout).not.toContain(
      "STOP  a real run stops here: switching to /run/capybara-isolation-engine/socket",
    );
    expect(ready.stdout).not.toContain("bundled postgres service is not running");
    expect(ready.stdout).toContain("local socket logins require a password");
  });

  it("refuses rollback-engine --purge when data-root itself is mounted or findmnt fails, deleting nothing", async () => {
    const purgeDir = join(realpathSync(workDir), "capyiso-purge-root");
    mkdirSync(purgeDir, { recursive: true });
    writeFileSync(join(purgeDir, ".capybara-isolation-engine"), "managed\n");
    writeFileSync(join(purgeDir, "precious.txt"), "keep-me\n");

    const runPurgeWithFindmnt = async (findmntScript: string) => {
      const caseBin = join(workDir, `bin-purge-${Math.random().toString(36).slice(2)}`);
      const rmCalledFile = join(caseBin, "rm-called");
      mkdirSync(caseBin, { recursive: true });
      writeExecutable(join(caseBin, "findmnt"), findmntScript);
      writeExecutable(join(caseBin, "systemctl"), "#!/bin/sh\nexit 3\n");
      writeExecutable(join(caseBin, "docker"), "#!/bin/sh\nexit 0\n");
      writeExecutable(join(caseBin, "rm"), `#!/bin/sh\n: > '${rmCalledFile}'\nexit 0\n`);
      writeExecutable(
        join(caseBin, "realpath"),
        `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    -e|-m|--canonicalize-existing|--canonicalize-missing) shift ;;
    --) shift; break ;;
    *) break ;;
  esac
done
[ -e "$1" ] || exit 1
node -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]) + "\\n")' "$1"
`,
      );
      try {
        const res = await spawnBash(
          [
            "-c",
            [
              'wdir="$1"',
              `set -- rollback-engine --purge --data-root "${purgeDir}"`,
              `source <(sed '/^case "\\$command" in/,$d' "${SETUP_SCRIPT}")`,
              "require_root() { :; }",
              "take_lock() { :; }",
              "guard_running() { return 1; }",
              "engine_active() { return 1; }",
              'unit_file="$wdir/nonexistent.service"',
              'slice_file="$wdir/nonexistent.slice"',
              'legacy_slice_file="$wdir/legacy.slice"',
              'daemon_config="$wdir/daemon.json"',
              'runtime_env="$wdir/runtime.env"',
              'sysctl_file="$wdir/sysctl.conf"',
              "weight_slices=''",
              "cleanup_engine_runtime_dir() { :; }",
              "stop_empty_slices() { :; }",
              "forget_host_env() { :; }",
              "cmd_rollback_engine",
            ].join("\n"),
            "_",
            workDir,
          ],
          { ...process.env, PATH: `${caseBin}:${process.env.PATH ?? ""}` },
        );
        return { ...res, rmCalled: existsSync(rmCalledFile) };
      } finally {
        rmSync(caseBin, { recursive: true, force: true });
      }
    };

    // Case 1: data-root itself is a mount point.
    const selfMounted = await runPurgeWithFindmnt(`#!/bin/sh\nprintf '%s\\n' '${purgeDir}'\n`);
    expect(selfMounted.status).not.toBe(0);
    expect(selfMounted.rmCalled).toBe(false);
    expect(selfMounted.stderr).toMatch(/Mount\(s\) remain at or under/);
    expect(existsSync(join(purgeDir, "precious.txt"))).toBe(true);

    // Case 2: child mount under data-root.
    const childMounted = await runPurgeWithFindmnt(
      `#!/bin/sh\nprintf '%s\\n' '${purgeDir}/overlay2/merged'\n`,
    );
    expect(childMounted.status).not.toBe(0);
    expect(childMounted.rmCalled).toBe(false);
    expect(childMounted.stderr).toMatch(/Mount\(s\) remain at or under/);
    expect(existsSync(join(purgeDir, "precious.txt"))).toBe(true);

    // Case 3: findmnt fails with empty stdout.
    const findmntFailed = await runPurgeWithFindmnt("#!/bin/sh\nexit 1\n");
    expect(findmntFailed.status).not.toBe(0);
    expect(findmntFailed.rmCalled).toBe(false);
    expect(findmntFailed.stderr).toMatch(/findmnt failed/);
    expect(existsSync(join(purgeDir, "precious.txt"))).toBe(true);
  });

  it("never deletes any file or socket in cleanup_engine_runtime_dir and fails closed on query errors (M1)", async () => {
    const runCleanupCase = async (opts: {
      createSocketEntry?: boolean;
      findmntScript?: string;
      systemctlScript?: string;
      groupGid?: string;
      socketDirOwner?: string;
      rootOwner?: string;
    }) => {
      const caseDir = join(workDir, `m1-${Math.random().toString(36).slice(2)}`);
      const caseBin = join(caseDir, "bin");
      const rtDir = join(caseDir, "runtime");
      const sDir = join(rtDir, "socket");
      const sFile = join(sDir, "engine.sock");
      mkdirSync(caseBin, { recursive: true });
      mkdirSync(sDir, { recursive: true });
      if (opts.createSocketEntry) writeFileSync(sFile, "placeholder");
      writeExecutable(join(caseBin, "findmnt"), opts.findmntScript ?? "#!/bin/sh\nprintf '/\\n'\n");
      writeExecutable(
        join(caseBin, "systemctl"),
        opts.systemctlScript ??
          "#!/bin/sh\nif [ \"${3:-}\" = \"ActiveState\" ]; then printf 'inactive\\n'; else printf '\\n'; fi\n",
      );
      try {
        const res = await spawnBash(
          [
            "-c",
            [
              'rt="$1"; sdir="$2"; sfile="$3"; test_gid="$4"; som="$5"; rom="$6"',
              "set -- rollback-engine",
              `source <(sed '/^case "\\$command" in/,$d' "${SETUP_SCRIPT}")`,
              'engine_runtime_dir="$rt"',
              'engine_socket_dir="$sdir"',
              'engine_socket="$sfile"',
              'group_gid() { printf "%s" "$test_gid"; }',
              'owner_mode() { if [[ $1 == "$sdir" ]]; then printf "%s" "$som"; else printf "%s" "$rom"; fi; }',
              "cleanup_engine_runtime_dir",
            ].join("\n"),
            "_",
            rtDir,
            sDir,
            sFile,
            opts.groupGid ?? "990",
            opts.socketDirOwner ?? "0:990 750",
            opts.rootOwner ?? "0:0 755",
          ],
          { ...process.env, PATH: `${caseBin}:${process.env.PATH ?? ""}` },
        );
        return {
          ...res,
          socketExists: existsSync(sFile),
          socketDirExists: existsSync(sDir),
          rootExists: existsSync(rtDir),
        };
      } finally {
        rmSync(caseDir, { recursive: true, force: true });
      }
    };

    // Non-empty socket dir (contains engine.sock): must NOT delete engine.sock or rmdir.
    const nonEmpty = await runCleanupCase({ createSocketEntry: true });
    expect(nonEmpty.status).toBe(0);
    expect(nonEmpty.socketExists).toBe(true);
    expect(nonEmpty.socketDirExists).toBe(true);
    expect(nonEmpty.rootExists).toBe(true);
    expect(nonEmpty.stdout).toContain("warn");

    // findmnt query failure: must keep empty dirs untouched.
    const findmntFail = await runCleanupCase({ findmntScript: "#!/bin/sh\nexit 1\n" });
    expect(findmntFail.status).toBe(0);
    expect(findmntFail.socketDirExists).toBe(true);
    expect(findmntFail.rootExists).toBe(true);

    // systemctl query failure: must not treat failure as inactive.
    const systemctlFail = await runCleanupCase({ systemctlScript: "#!/bin/sh\nexit 1\n" });
    expect(systemctlFail.status).toBe(0);
    expect(systemctlFail.socketDirExists).toBe(true);
    expect(systemctlFail.rootExists).toBe(true);

    // Unknown group GID: must not skip ownership check.
    const missingGroup = await runCleanupCase({ groupGid: "" });
    expect(missingGroup.status).toBe(0);
    expect(missingGroup.socketDirExists).toBe(true);
    expect(missingGroup.rootExists).toBe(true);

    // Confirmed stopped, no mounts, verified ownership, empty dirs: rmdir both cleanly.
    const cleanEmpty = await runCleanupCase({});
    expect(cleanEmpty.status).toBe(0);
    expect(cleanEmpty.socketDirExists).toBe(false);
    expect(cleanEmpty.rootExists).toBe(false);
  });

  it("blocks engine upgrade gate on missing PG socket/container, missing bundled file, --version mismatch, or Docker query error (M3)", async () => {
    const composeYaml = readFileSync(join(REPO_ROOT, "docker/compose.yaml"), "utf8");
    const match = composeYaml.match(/capybara-api:\$\{CAPYBARA_VERSION:-([^}]+)\}/);
    const repoVer = match?.[1] ?? "";
    expect(repoVer).toBeTruthy();

    const m3Dir = join(workDir, "m3-compose");
    mkdirSync(m3Dir, { recursive: true });
    writeFileSync(join(m3Dir, "compose.yaml"), "services: {}\n");
    writeFileSync(
      join(m3Dir, ".env"),
      [
        `CAPYBARA_VERSION=${repoVer}`,
        "# BEGIN capybara-isolation-host",
        "CAPYBARA_EXTENSION_ENGINE_SOCKET=/run/capybara-isolation-engine/engine.sock",
        "# END capybara-isolation-host",
        "",
      ].join("\n"),
    );

    // 1. Format-valid but nonexistent external PG socket and container must be rejected.
    const missingPg = await spawnBash(
      [
        SETUP_SCRIPT,
        "engine",
        "--any-os",
        "--dry-run",
        "--compose-dir",
        m3Dir,
        "--pg-socket",
        "/tmp/nonexistent-pg/.s.PGSQL.5432",
        "--pg-container",
        "nonexistent-pg",
      ],
      { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
    );
    expect(missingPg.status).toBe(2);
    expect(missingPg.stdout).toContain("/tmp/nonexistent-pg/.s.PGSQL.5432 is not a socket");

    // 2. --bundled-postgres with a release dir lacking compose.isolation-postgres.yaml must be rejected.
    const incompleteRel = join(workDir, "m3-incomplete-release");
    mkdirSync(join(incompleteRel, "docker/extension-engine-proxy"), { recursive: true });
    mkdirSync(join(incompleteRel, "docker/isolation-host"), { recursive: true });
    writeFileSync(
      join(incompleteRel, "docker/compose.yaml"),
      `services:\n  api:\n    image: ghcr.io/capybara-hq/capybara-api:\${CAPYBARA_VERSION:-${repoVer}}\n`,
    );
    writeFileSync(join(incompleteRel, "docker/compose.extension-isolation.yaml"), "services: {}\n");
    writeFileSync(join(incompleteRel, "docker/extension-engine-proxy/haproxy.cfg"), "\n");
    writeFileSync(
      join(incompleteRel, "docker/isolation-host/compose.isolation-host.yaml"),
      "services: {}\n",
    );
    const missingBundledFile = await spawnBash(
      [
        SETUP_SCRIPT,
        "engine",
        "--any-os",
        "--dry-run",
        "--compose-dir",
        m3Dir,
        "--release-dir",
        incompleteRel,
        "--bundled-postgres",
      ],
      { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
    );
    expect(missingBundledFile.status).toBe(2);
    expect(missingBundledFile.stdout).toContain("compose.isolation-postgres.yaml");

    // 3. --version must not mask a mismatched CAPYBARA_VERSION in .env.
    writeFileSync(
      join(m3Dir, ".env"),
      [
        "CAPYBARA_VERSION=0.0.0-old",
        "# BEGIN capybara-isolation-host",
        "CAPYBARA_EXTENSION_ENGINE_SOCKET=/run/capybara-isolation-engine/engine.sock",
        "# END capybara-isolation-host",
        "",
      ].join("\n"),
    );
    const maskedVersion = await spawnBash(
      [
        SETUP_SCRIPT,
        "engine",
        "--any-os",
        "--dry-run",
        "--compose-dir",
        m3Dir,
        "--version",
        repoVer,
        "--bundled-postgres",
      ],
      { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
    );
    expect(maskedVersion.status).toBe(2);
    expect(maskedVersion.stdout).toContain("0.0.0-old");

    // 4. Docker query failure must not be treated as "no legacy deployment".
    const failDockerBin = join(workDir, "m3-fail-docker-bin");
    mkdirSync(failDockerBin, { recursive: true });
    writeExecutable(
      join(failDockerBin, "docker"),
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "ps" ]; then exit 1; fi
done
exit 0
`,
    );
    const queryFail = await spawnBash(
      [
        "-c",
        [
          "set -- engine --any-os --dry-run",
          `source <(sed '/^case "\\$command" in/,$d' "${SETUP_SCRIPT}")`,
          "default_engine_up() { return 0; }",
          "check_engine_upgrade_ready",
          'printf "stops=%d\\n" "$stops"',
        ].join("\n"),
      ],
      { ...process.env, PATH: `${failDockerBin}:${binDir}:${process.env.PATH ?? ""}` },
    );
    expect(queryFail.stdout).toContain("stops=1");
    expect(queryFail.stdout).toContain("cannot verify whether an active legacy guard");
  });

  it("treats same-second config mtime as already applied, strictly newer mtime as needing restart, and does not restart on transient /info failure (S2)", async () => {
    const cfg = join(workDir, "s2-daemon.json");
    writeFileSync(cfg, "{}\n");
    const mtime = Math.floor(Date.now() / 1000);
    const s2Bin = join(workDir, "s2-bin");
    mkdirSync(s2Bin, { recursive: true });
    writeExecutable(join(s2Bin, "systemctl"), `#!/bin/sh\nprintf '%s\\n' "@${mtime}"\n`);
    writeExecutable(join(s2Bin, "date"), `#!/bin/sh\nprintf '%s\\n' "${mtime}"\n`);
    writeExecutable(join(s2Bin, "stat"), `#!/bin/sh\nprintf '%s\\n' "${mtime}"\n`);

    // Same-second mtime == ActiveEnterTimestamp: treated as already applied (returns 1).
    const sameSec = await spawnBash(
      [
        "-c",
        [
          "set -- engine --any-os --dry-run",
          `source <(sed '/^case "\\$command" in/,$d' "${SETUP_SCRIPT}")`,
          `config_newer_than_unit "${cfg}" capybara-isolation-engine.service`,
        ].join("\n"),
      ],
      { ...process.env, PATH: `${s2Bin}:${process.env.PATH ?? ""}` },
    );
    expect(sameSec.status).toBe(1);

    // Strictly newer mtime > ActiveEnterTimestamp: treated as needing restart (returns 0).
    writeExecutable(join(s2Bin, "stat"), `#!/bin/sh\nprintf '%s\\n' "${mtime + 1}"\n`);
    const newerSec = await spawnBash(
      [
        "-c",
        [
          "set -- engine --any-os --dry-run",
          `source <(sed '/^case "\\$command" in/,$d' "${SETUP_SCRIPT}")`,
          `config_newer_than_unit "${cfg}" capybara-isolation-engine.service`,
        ].join("\n"),
      ],
      { ...process.env, PATH: `${s2Bin}:${process.env.PATH ?? ""}` },
    );
    expect(newerSec.status).toBe(0);

    // Transient /info failure after 3 retries must stop with precondition rather than restarting
    // an active Engine whose config did not change.
    const infoFail = await spawnBash(
      [
        "-c",
        [
          'sock="$1"',
          "set -- engine --any-os --dry-run",
          `source <(sed '/^case "\\$command" in/,$d' "${SETUP_SCRIPT}")`,
          'engine_socket="$sock"',
          "engine_socket_trusted() { return 0; }",
          "engine_api() { return 7; }",
          "restart=false",
          'if ! "$restart"; then',
          "  if [[ ! -S $engine_socket ]]; then restart=true",
          "  elif ! engine_socket_trusted; then precondition 'untrusted'",
          "  else",
          "    probe_ok=false",
          "    for probe_try in 1 2 3; do if engine_api /info >/dev/null 2>&1; then probe_ok=true; break; fi; done",
          "    if ! \"$probe_ok\"; then precondition 'did not answer /info after 3 attempts'; fi",
          "  fi",
          "fi",
          'printf "restart=%s stops=%d\\n" "$restart" "$stops"',
        ].join("\n"),
        "_",
        socketPath,
      ],
      { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
    );
    expect(infoFail.stdout).toContain("restart=false stops=1");
  });

  it("reports zero changes for both engine and load-engine dry-run when config mtime equals unit start second", async () => {
    const ts = 1798782220;
    const caseDir = join(workDir, "same-sec-idempotent");
    const caseBin = join(caseDir, "bin");
    const etcDir = join(caseDir, "etc");
    const unitDir = join(caseDir, "systemd");
    const loadStateRoot = join(caseDir, "load-state");
    const dataRootDir = join(caseDir, "capybara-isolation-docker");
    mkdirSync(caseBin, { recursive: true });
    mkdirSync(etcDir, { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    mkdirSync(dataRootDir, { recursive: true });

    writeExecutable(
      join(caseBin, "systemctl"),
      `#!/bin/sh
case "\${1:-}" in
  is-active|is-enabled) exit 0 ;;
  show)
    case "\${3:-}" in
      NeedDaemonReload) printf 'no\\n' ;;
      RuntimeDirectoryPreserve) printf 'yes\\n' ;;
      ExecStartPost) printf '\\n' ;;
      Slice) printf 'capybara-kernel.slice\\n' ;;
      LoadState) printf 'loaded\\n' ;;
      ControlGroup) printf '/capybara.slice/capybara-kernel.slice/capybara-load-@engine.service\\n' ;;
      ActiveEnterTimestamp) printf '@${ts}\\n' ;;
      *) printf '\\n' ;;
    esac
    exit 0
    ;;
esac
exit 0
`,
    );
    writeExecutable(join(caseBin, "date"), `#!/bin/sh\nprintf '%s\\n' "${ts}"\n`);
    writeExecutable(
      join(caseBin, "stat"),
      `#!/bin/sh
case "\${1:-}" in
  -fc) printf 'cgroup2fs\\n' ;;
  -c)
    case "\${2:-}" in
      %Y) printf '%s\\n' "${ts}" ;;
      %a) printf '644\\n' ;;
      *) printf '0:0 644\\n' ;;
    esac
    ;;
esac
exit 0
`,
    );
    writeExecutable(
      join(caseBin, "realpath"),
      `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    -e|-m|--canonicalize-existing|--canonicalize-missing) shift ;;
    --) shift; break ;;
    *) break ;;
  esac
done
printf '%s\\n' "$1"
`,
    );

    // 1. engine --dry-run with matching daemon.json/unit/slices and same-second mtime == ActiveEnterTimestamp.
    const engRes = await spawnBash(
      [
        "-c",
        [
          'cdir="$1"; edir="$2"; udir="$3"; droot="$4"; sock="$5"',
          'set -- engine --any-os --dry-run --data-root "$droot"',
          `source <(sed '/^case "\\$command" in/,$d' "${SETUP_SCRIPT}")`,
          'config_dir="$edir"',
          'daemon_config="$edir/daemon.json"',
          'unit_file="$udir/capybara-isolation-engine.service"',
          'slice_file="$udir/capybara-lanes.slice"',
          'legacy_slice_file="$udir/capyiso.slice"',
          'host_env="$edir/host.env"',
          'engine_socket="$sock"',
          'engine_socket_dir="$(dirname "$sock")"',
          'mkdir -p "$droot" "$edir" "$udir"',
          'printf "%s\\n" "$(render_daemon_json)" > "$daemon_config"',
          'printf "%s\\n" "$(render_unit)" > "$unit_file"',
          'printf "Data root of %s, managed by docker/isolation-host/setup.sh.\\n" "$engine_service" > "$droot/$data_marker"',
          "require_root() { :; }",
          "take_lock() { :; }",
          "write_host_env() { :; }",
          "write_slices() { slices_changed=false; }",
          "apply_slices() { :; }",
          "engine_socket_trusted() { return 0; }",
          "engine_api() { printf '{}'; return 0; }",
          "restart=false; reload=false",
          'put_file "$daemon_config" 0644 "$(render_daemon_json)"; "$file_changed" && restart=true',
          'put_file "$unit_file" 0644 "$(render_unit)"; "$file_changed" && restart=true',
          'if "$restart" || "$slices_changed"; then reload=true; fi',
          "if [[ -f $unit_file ]]; then",
          '  if [[ $(systemctl show -p NeedDaemonReload --value "$engine_service" 2>/dev/null || true) == yes ]]; then reload=true; restart=true; fi',
          "  if engine_active; then",
          '    loaded_preserve=$(systemctl show -p RuntimeDirectoryPreserve --value "$engine_service" 2>/dev/null || true)',
          '    loaded_post=$(systemctl show -p ExecStartPost --value "$engine_service" 2>/dev/null || true)',
          '    loaded_slice=$(systemctl show -p Slice --value "$engine_service" 2>/dev/null || true)',
          '    if [[ $loaded_preserve != yes || -n $loaded_post || $loaded_slice != "$kernel_slice" ]]; then reload=true; restart=true; fi',
          '    if [[ -f $daemon_config ]] && config_newer_than_unit "$daemon_config" "$engine_service"; then restart=true; fi',
          '    if ! "$restart"; then',
          '      if [[ ! -S $engine_socket ]]; then restart=true; elif ! engine_socket_trusted; then precondition "untrusted"; else engine_api /info >/dev/null 2>&1 || precondition "unreachable"; fi',
          "    fi",
          "  fi",
          "fi",
          'if "$reload"; then run systemctl daemon-reload; fi',
          'if engine_active && "$restart"; then run systemctl restart "$engine_service"; fi',
          "finish_changes",
        ].join("\n"),
        "_",
        caseDir,
        etcDir,
        unitDir,
        dataRootDir,
        socketPath,
      ],
      { ...process.env, PATH: `${caseBin}:${process.env.PATH ?? ""}` },
    );
    expect(engRes.status, engRes.stderr).toBe(0);
    expect(engRes.stdout).toContain("Dry run: 0 change(s)");
    expect(engRes.stdout).not.toContain("systemctl restart");

    // 2. load-engine --dry-run (with --data-engine-*) when docker.json already has cgroup-parent
    // and its mtime equals ActiveEnterTimestamp: must report Dry run: 0 change(s).
    const loadCfg = join(etcDir, "load-engine.json");
    const dataCfg = join(etcDir, "load-docker.json");
    writeFileSync(loadCfg, `${JSON.stringify({ "cgroup-parent": "capybara-lanes.slice" })}\n`);
    writeFileSync(dataCfg, `${JSON.stringify({ "cgroup-parent": "capybara-data.slice" })}\n`);
    const loadStateDir = join(loadStateRoot, "capybara-load-@engine.service");
    const dataStateDir = join(loadStateRoot, "capybara-load-@docker.service");
    mkdirSync(join(loadStateDir, "slices"), { recursive: true });
    mkdirSync(dataStateDir, { recursive: true });
    const dropinDir = join(unitDir, "capybara-load-@engine.service.d");
    mkdirSync(dropinDir, { recursive: true });

    const loadRes = await spawnBash(
      [
        "-c",
        [
          'lcfg="$1"; dcfg="$2"; lstate="$3"; udir="$4"; ddir="$5"',
          'set -- load-engine --dry-run --engine-unit capybara-load-@engine.service --engine-config "$lcfg" --engine-socket /run/capybara-load-engine/socket/engine.sock --data-engine-unit capybara-load-@docker.service --data-engine-config "$dcfg" --data-engine-socket /run/capybara-load-docker/docker.sock',
          `source <(sed '/^case "\\$command" in/,$d' "${SETUP_SCRIPT}")`,
          'load_state_root="$lstate"',
          'unit_file="$udir/nonexistent-prod.service"',
          'load_dropin_dir() { printf "%s" "$ddir"; }',
          'load_dropin() { printf "%s/capybara-slice.conf" "$ddir"; }',
          'printf "%s\\n" "$(render_load_dropin none)" > "$ddir/capybara-slice.conf"',
          "require_root() { :; }",
          "take_lock() { :; }",
          "is_cgroup2() { return 0; }",
          "has_controllers() { return 0; }",
          "check_load_engine() { :; }",
          "check_data_engine() { :; }",
          "require_systemd_driver() { :; }",
          "write_slices() { slices_changed=false; }",
          "apply_slices() { :; }",
          "ensure_dir() { :; }",
          "cmd_load_engine",
        ].join("\n"),
        "_",
        loadCfg,
        dataCfg,
        loadStateRoot,
        unitDir,
        dropinDir,
      ],
      { ...process.env, PATH: `${caseBin}:${process.env.PATH ?? ""}` },
    );
    expect(loadRes.stdout).toContain("Dry run: 0 change(s)");
    expect(loadRes.stdout).not.toContain("systemctl restart");
  });

  it("writes CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR into managed .env before replacing overlays and preserves original backup (M4)", async () => {
    const m4Dir = join(workDir, "m4-compose");
    mkdirSync(m4Dir, { recursive: true });
    const composeYaml = readFileSync(join(REPO_ROOT, "docker/compose.yaml"), "utf8");
    const repoVer = composeYaml.match(/capybara-api:\$\{CAPYBARA_VERSION:-([^}]+)\}/)?.[1] ?? "";
    expect(repoVer).toBeTruthy();

    writeFileSync(
      join(m4Dir, "compose.yaml"),
      "name: m4-proj\nservices:\n  api:\n    image: alpine\n",
    );
    writeFileSync(
      join(m4Dir, "compose.extension-isolation.yaml"),
      "services:\n  extension-engine-guard:\n    volumes:\n      - ${CAPYBARA_EXTENSION_ENGINE_SOCKET:?legacy}:/run/extension-engine/engine.sock\n",
    );
    const originalEnv = [
      `CAPYBARA_VERSION=${repoVer}`,
      "# BEGIN capybara-isolation-host (docker/isolation-host/setup.sh; rollback-compose removes it)",
      "COMPOSE_FILE=compose.yaml:compose.extension-isolation.yaml:compose.isolation-host.yaml",
      "COMPOSE_PROFILES=extension-isolation",
      "CAPYBARA_EXTENSION_ENGINE_SOCKET=/run/capybara-isolation-engine/engine.sock",
      "# END capybara-isolation-host",
      "",
    ].join("\n");
    writeFileSync(join(m4Dir, ".env"), originalEnv);

    // Dry-run of compose --activate on an already-activated legacy .env must plan adding
    // CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR BEFORE copying compose.extension-isolation.yaml,
    // and then rewriting the final managed block without CAPYBARA_EXTENSION_ENGINE_SOCKET.
    const m4Plan = await spawnBash(
      [
        SETUP_SCRIPT,
        "compose",
        "--any-os",
        "--dry-run",
        "--activate",
        "--compose-dir",
        m4Dir,
        "--bundled-postgres",
      ],
      {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        CAPYBARA_ISOLATION_PRECHECK_CONFIG_DIR: configDir,
      },
    );
    const addIdx = m4Plan.stdout.indexOf("Add CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR to");
    const copyIdx = m4Plan.stdout.indexOf("Install the release's isolation overlays");
    const activateIdx = m4Plan.stdout.indexOf("Activate: write the managed block");
    expect(addIdx).toBeGreaterThan(-1);
    expect(copyIdx).toBeGreaterThan(addIdx);
    expect(activateIdx).toBeGreaterThan(copyIdx);
    // The transitional block keeps the legacy variable alongside the new one.
    const transitionalSection = m4Plan.stdout.slice(addIdx, copyIdx);
    expect(transitionalSection).toContain(
      "CAPYBARA_EXTENSION_ENGINE_SOCKET=/run/capybara-isolation-engine/engine.sock",
    );
    expect(transitionalSection).toContain(
      "CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=/run/capybara-isolation-engine/socket",
    );
    // The final activated block keeps only CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR.
    const finalSection = m4Plan.stdout.slice(activateIdx);
    expect(finalSection).toContain(
      "CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=/run/capybara-isolation-engine/socket",
    );
    expect(finalSection).not.toContain("CAPYBARA_EXTENSION_ENGINE_SOCKET=");
  });

  describe("full cmd_compose --activate upgrade and interruption matrix (M4)", () => {
    const composeYaml = readFileSync(join(REPO_ROOT, "docker/compose.yaml"), "utf8");
    const repoVer = composeYaml.match(/capybara-api:\$\{CAPYBARA_VERSION:-([^}]+)\}/)?.[1] ?? "";
    const originalEnv = [
      `CAPYBARA_VERSION=${repoVer}`,
      "# BEGIN capybara-isolation-host (docker/isolation-host/setup.sh; rollback-compose removes it)",
      "COMPOSE_FILE=compose.yaml:compose.extension-isolation.yaml:compose.isolation-host.yaml:compose.isolation-postgres.yaml",
      "COMPOSE_PROFILES=extension-isolation",
      "CAPYBARA_EXTENSION_ENGINE_SOCKET=/run/capybara-isolation-engine/engine.sock",
      "# END capybara-isolation-host",
      "",
    ].join("\n");

    let sharedBin = "";
    const ensureSharedBin = () => {
      if (sharedBin !== "") return sharedBin;
      sharedBin = join(workDir, "m4-shared-bin");
      mkdirSync(sharedBin, { recursive: true });
      writeExecutable(join(sharedBin, "date"), "#!/bin/sh\nprintf '20270101-142500\\n'\n");
      writeExecutable(join(sharedBin, "chmod"), "#!/bin/sh\nexit 0\n");
      writeExecutable(join(sharedBin, "chown"), "#!/bin/sh\nexit 0\n");
      writeExecutable(
        join(sharedBin, "docker"),
        `#!/bin/sh
set -eu
. '${sharedBin}/active.env'
trace="$M4_TRACE_FILE"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --host) shift 2 ;;
    *) break ;;
  esac
done
if [ "\${1:-}" = "ps" ]; then exit 0; fi
if [ "\${1:-}" = "compose" ]; then
  shift
  env_files=""
  sub=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --env-file) env_files="$env_files $2"; shift 2 ;;
      -f|--profile) shift 2 ;;
      version) printf '2.30.0\\n'; exit 0 ;;
      config|ps|exec|up) sub="$1"; shift; break ;;
      *) shift ;;
    esac
  done
  if [ "$sub" = "ps" ]; then
    printf 'pg-1\\n'
    exit 0
  fi
  if [ "$sub" = "exec" ]; then
    printf 'psql: error: connection to server failed: fe_sendauth: no password supplied\\n' >&2
    exit 2
  fi
  if [ "$sub" = "config" ]; then
    [ -n "$env_files" ] || env_files=".env"
    if grep -q 'CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR' compose.extension-isolation.yaml 2>/dev/null; then
      grep -q '^CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=' $env_files || { printf 'missing SOCKET_DIR\\n' >&2; exit 1; }
    elif grep -q 'CAPYBARA_EXTENSION_ENGINE_SOCKET' compose.extension-isolation.yaml 2>/dev/null; then
      grep -q '^CAPYBARA_EXTENSION_ENGINE_SOCKET=' $env_files || { printf 'missing SOCKET\\n' >&2; exit 1; }
    fi
    case "$*" in
      *--format*json*)
        printf '{"services":{"api":{"environment":{"CAPYBARA_EXTENSION_HOST__ISOLATION__SOCKET_DIR":"%s/stage","CAPYBARA_EXTENSION_HOST__ISOLATION__POSTGRES_SOCKET":"%s/socket/.s.PGSQL.5432"},"networks":{"extension-engine":{}}},"worker":{"environment":{"CAPYBARA_EXTENSION_HOST__ISOLATION__SOCKET_DIR":"%s/stage","CAPYBARA_EXTENSION_HOST__ISOLATION__POSTGRES_SOCKET":"%s/socket/.s.PGSQL.5432"},"networks":{"extension-engine":{}}},"gateway":{"environment":{"CAPYBARA_EXTENSION_HOST__ISOLATION__SOCKET_DIR":"%s/stage","CAPYBARA_EXTENSION_HOST__ISOLATION__POSTGRES_SOCKET":"%s/socket/.s.PGSQL.5432"},"networks":{"extension-engine":{}}},"extension-engine-guard":{"volumes":[{"source":"/run/capybara-isolation-engine/socket","target":"/run/extension-engine","read_only":true}]}}}\\n' "$M4_STATE_DIR" "$M4_PG_PARENT" "$M4_STATE_DIR" "$M4_PG_PARENT" "$M4_STATE_DIR" "$M4_PG_PARENT"
        ;;
      *)
        printf 'name: m4-proj\\n'
        ;;
    esac
    exit 0
  fi
  if [ "$sub" = "up" ]; then
    printf 'up %s\\n' "$*" >> "$trace"
    exit 0
  fi
fi
exit 0
`,
      );
      return sharedBin;
    };

    const seedCase = (name: string) => {
      const caseDir = join(workDir, `m4-full-${name}`);
      const depDir = join(caseDir, "dep");
      mkdirSync(depDir, { recursive: true });
      writeFileSync(
        join(depDir, "compose.yaml"),
        "name: m4-proj\nservices:\n  api:\n    image: alpine\n",
      );
      writeFileSync(
        join(depDir, "compose.extension-isolation.yaml"),
        "services:\n  extension-engine-guard:\n    volumes:\n      - ${CAPYBARA_EXTENSION_ENGINE_SOCKET:?legacy}:/run/extension-engine/engine.sock\n",
      );
      writeFileSync(join(depDir, ".env"), originalEnv);
      return caseDir;
    };

    const runFullCompose = async (
      caseDir: string,
      opts: { interruptAt?: number; interruptPhase?: "before" | "after" } = {},
    ) => {
      const bin = ensureSharedBin();
      const depDir = join(caseDir, "dep");
      const cfgDir = join(caseDir, "cfg");
      const pgParentDir = join(caseDir, "pg");
      const stateDir = join(caseDir, "state");
      const traceFile = join(caseDir, "up.trace");
      const stepCounter = join(caseDir, "write.count");
      writeFileSync(stepCounter, "0");
      rmSync(traceFile, { force: true });
      mkdirSync(cfgDir, { recursive: true });
      mkdirSync(join(stateDir, "stage"), { recursive: true });
      writeFileSync(
        join(cfgDir, "runtime.env"),
        `VERSION=${repoVer}\nDIGEST=${"b".repeat(64)}\nIMAGE_ID=${IMAGE_ID}\n`,
      );

      const hookLines =
        opts.interruptAt !== undefined
          ? [
              `INT_AT=${opts.interruptAt}`,
              `INT_PHASE=${opts.interruptPhase}`,
              `STEP_FILE="${stepCounter}"`,
              'eval "orig_write_env() $(declare -f write_env | tail -n +2)"',
              'eval "orig_put_file() $(declare -f put_file | tail -n +2)"',
              'bump_step() { local n; n=$(cat "$STEP_FILE"); n=$((n + 1)); printf \'%d\' "$n" > "$STEP_FILE"; printf \'%d\' "$n"; }',
              'write_env() { local n; n=$(bump_step); if [[ $INT_PHASE == before && $n -eq $INT_AT ]]; then exit 99; fi; orig_write_env "$@"; if [[ $INT_PHASE == after && $n -eq $INT_AT ]]; then exit 99; fi; }',
              'put_file() { local n; n=$(bump_step); if [[ $INT_PHASE == before && $n -eq $INT_AT ]]; then exit 99; fi; orig_put_file "$@"; if [[ $INT_PHASE == after && $n -eq $INT_AT ]]; then exit 99; fi; }',
            ]
          : [];

      writeFileSync(
        join(bin, "active.env"),
        `M4_TRACE_FILE='${traceFile}'\nM4_STATE_DIR='${stateDir}'\nM4_PG_PARENT='${pgParentDir}'\n`,
      );
      const res = await spawnBash(
        [
          "-c",
          [
            'dep="$1"; cfg="$2"; st="$3"; pgp="$4"',
            `set -- compose --any-os --activate --compose-dir "$dep" --release-dir "${REPO_ROOT}" --bundled-postgres`,
            `source <(sed '/^case "\\$command" in/,$d' "${SETUP_SCRIPT}")`,
            'config_dir="$cfg"',
            'runtime_env="$cfg/runtime.env"',
            'compose_env="$cfg/compose.env"',
            'state_dir="$st"',
            'pg_parent="$pgp"',
            'pg_dir="$pgp/socket"',
            'pg_socket="$pg_dir/.s.PGSQL.5432"',
            "require_root() { :; }",
            "take_lock() { :; }",
            'ensure_dir() { mkdir -p "$1"; }',
            'ensure_parent() { mkdir -p "$1"; }',
            "check_db_roles() { :; }",
            "verify_proxy() { printf 'verify_proxy_ok\\n'; }",
            "engine_socket_trusted() { return 0; }",
            "group_gid() { printf '990'; }",
            "owner_mode() { printf '10002:10001 2770'; }",
            ...hookLines,
            "cmd_compose",
          ].join("\n"),
          "_",
          depDir,
          cfgDir,
          stateDir,
          pgParentDir,
        ],
        {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
        },
      );
      const trace = existsSync(traceFile) ? readFileSync(traceFile, "utf8") : "";
      return { ...res, trace, depDir };
    };

    it("completes uninterrupted normal upgrade through both ups with single pre-upgrade backup", async () => {
      expect(repoVer).toBeTruthy();
      const normalCase = seedCase("normal");
      const normal = await runFullCompose(normalCase);
      expect(normal.status, normal.stderr).toBe(0);
      expect(normal.trace).toContain("up -d extension-engine-guard");
      expect(normal.trace).toContain("up -d --no-deps --force-recreate extension-engine-proxy");
      const finalNormalEnv = readFileSync(join(normal.depDir, ".env"), "utf8");
      expect(finalNormalEnv).toContain("CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=");
      expect(finalNormalEnv).not.toContain("CAPYBARA_EXTENSION_ENGINE_SOCKET=");
      const normalBackup = join(normal.depDir, ".env.bak-isolation-20270101-142500");
      expect(existsSync(normalBackup)).toBe(true);
      expect(readFileSync(normalBackup, "utf8")).toBe(originalEnv);
    });

    it.each([1, 2, 3, 4, 5, 6, 7, 8])(
      "recovers when interrupted before and after write point %d in the same second without clobbering original backup",
      async (point) => {
        for (const phase of ["before", "after"] as const) {
          const caseDir = seedCase(`p${point}-${phase}`);
          const interrupted = await runFullCompose(caseDir, {
            interruptAt: point,
            interruptPhase: phase,
          });
          expect(interrupted.status, `point=${point} phase=${phase}`).toBe(99);
          const rerun = await runFullCompose(caseDir);
          expect(rerun.status, `point=${point} phase=${phase} stderr=${rerun.stderr}`).toBe(0);
          expect(rerun.trace).toContain("up -d extension-engine-guard");
          expect(rerun.trace).toContain("up -d --no-deps --force-recreate extension-engine-proxy");
          const envNow = readFileSync(join(rerun.depDir, ".env"), "utf8");
          expect(envNow).toContain("CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=");
          expect(envNow).not.toContain("CAPYBARA_EXTENSION_ENGINE_SOCKET=");
          const origBak = join(rerun.depDir, ".env.bak-isolation-20270101-142500");
          expect(existsSync(origBak)).toBe(true);
          expect(readFileSync(origBak, "utf8")).toBe(originalEnv);
        }
      },
    );
  });

  it("refuses rollback-engine --purge on non-canonical //, /./, symlink-parent, or self-mounted data-root before stopping Engine (M2)", async () => {
    const realWork = realpathSync(workDir);
    const base = join(realWork, "m2-canon");
    const realRoot = join(base, "capyiso/data");
    const aliasParent = join(base, "capyiso-alias");
    mkdirSync(realRoot, { recursive: true });
    symlinkSync(join(base, "capyiso"), aliasParent);
    writeFileSync(join(realRoot, ".capybara-isolation-engine"), "managed\n");
    writeFileSync(join(realRoot, "precious.txt"), "keep-me\n");

    const runCase = async (inputDataRoot: string, findmntOut: string) => {
      const caseDir = join(workDir, `m2-path-${Math.random().toString(36).slice(2)}`);
      const caseBin = join(caseDir, "bin");
      const rmCalledFile = join(caseDir, "rm-called");
      const stopCalledFile = join(caseDir, "engine-stopped");
      const unitFile = join(caseDir, "capybara-isolation-engine.service");
      mkdirSync(caseBin, { recursive: true });
      writeFileSync(unitFile, "[Unit]\n");
      writeExecutable(join(caseBin, "findmnt"), `#!/bin/sh\nprintf '%s\\n' '${findmntOut}'\n`);
      writeExecutable(
        join(caseBin, "systemctl"),
        `#!/bin/sh\nif [ "\${1:-}" = "disable" ]; then : > '${stopCalledFile}'; fi\nexit 0\n`,
      );
      writeExecutable(join(caseBin, "docker"), "#!/bin/sh\nexit 0\n");
      writeExecutable(join(caseBin, "rm"), `#!/bin/sh\n: > '${rmCalledFile}'\nexit 0\n`);
      writeExecutable(
        join(caseBin, "realpath"),
        `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    -e|-m|--canonicalize-existing|--canonicalize-missing) shift ;;
    --) shift; break ;;
    *) break ;;
  esac
done
[ -e "$1" ] || exit 1
node -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]) + "\\n")' "$1"
`,
      );
      try {
        const res = await spawnBash(
          [
            "-c",
            [
              'cdir="$1"; drot="$2"; ufile="$3"',
              'set -- rollback-engine --purge --data-root "$drot"',
              `source <(sed '/^case "\\$command" in/,$d' "${SETUP_SCRIPT}")`,
              "require_root() { :; }",
              "take_lock() { :; }",
              "guard_running() { return 1; }",
              "engine_active() { return 0; }",
              'unit_file="$ufile"',
              'slice_file="$cdir/nonexistent.slice"',
              'legacy_slice_file="$cdir/legacy.slice"',
              'daemon_config="$cdir/daemon.json"',
              'runtime_env="$cdir/runtime.env"',
              'sysctl_file="$cdir/sysctl.conf"',
              "weight_slices=''",
              "cleanup_engine_runtime_dir() { :; }",
              "stop_empty_slices() { :; }",
              "forget_host_env() { :; }",
              "cmd_rollback_engine",
            ].join("\n"),
            "_",
            caseDir,
            inputDataRoot,
            unitFile,
          ],
          { ...process.env, PATH: `${caseBin}:${process.env.PATH ?? ""}` },
        );
        return {
          ...res,
          rmCalled: existsSync(rmCalledFile),
          engineStopped: existsSync(stopCalledFile),
          unitIntact: existsSync(unitFile),
        };
      } finally {
        rmSync(caseDir, { recursive: true, force: true });
      }
    };

    for (const badPath of [
      `${base}/capyiso//data`,
      `${base}/capyiso/./data`,
      `${aliasParent}/data`,
    ]) {
      const r = await runCase(badPath, realRoot);
      expect(r.status, badPath).not.toBe(0);
      expect(r.rmCalled, badPath).toBe(false);
      expect(r.engineStopped, badPath).toBe(false);
      expect(r.unitIntact, badPath).toBe(true);
      expect(r.stderr, badPath).toMatch(/non-canonical data root/);
      expect(existsSync(join(realRoot, "precious.txt"))).toBe(true);
    }

    // Even with the canonical path, a mount on data-root itself must refuse BEFORE stopping Engine.
    const selfMount = await runCase(realRoot, realRoot);
    expect(selfMount.status).not.toBe(0);
    expect(selfMount.rmCalled).toBe(false);
    expect(selfMount.engineStopped).toBe(false);
    expect(selfMount.unitIntact).toBe(true);
    expect(existsSync(join(realRoot, "precious.txt"))).toBe(true);
  });
});
