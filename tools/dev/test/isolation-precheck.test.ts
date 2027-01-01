import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
while [ "$#" -gt 0 ]; do
  case "$1" in
    --host) shift 2 ;;
    *) break ;;
  esac
done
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
    return { ...result, mountDir, curlCalled: existsSync(join(fixturesDir, "curl-called")) };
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
  });

  it("blocks when the dedicated Engine socket directory cannot be listed (fail closed, skips curl)", async () => {
    const r = await runPrecheckWithFixtures({ socketDirUnreadable: true });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("cannot list ");
    expect(r.curlCalled).toBe(false);
  });

  it("blocks when the dedicated Engine socket directory has the wrong owner or mode and skips curl", async () => {
    const r = await runPrecheckWithFixtures({ socketDirOwnerMode: "0:0 755" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("must be 0:990 mode 0750");
    expect(r.curlCalled).toBe(false);
  });

  it("blocks when the dedicated Engine socket is a symlink and skips curl", async () => {
    const r = await runPrecheckWithFixtures({ socketIsSymlink: true });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("must not be a symlink");
    expect(r.curlCalled).toBe(false);
  });

  it("blocks when the dedicated Engine socket is not owned by root (UID 0) and skips curl", async () => {
    const r = await runPrecheckWithFixtures({ socketUid: "1000" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("socket UID 1000 must be 0 (root)");
    expect(r.curlCalled).toBe(false);
  });

  it("blocks when the dedicated Engine socket is world-writable and skips curl", async () => {
    const r = await runPrecheckWithFixtures({ socketMode: "666" });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("world-writable");
    expect(r.curlCalled).toBe(false);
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

    // Once CAPYBARA_VERSION matches the release checkout and PG args are passed, the upgrade
    // readiness gate emits no STOP.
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
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      },
    );
    expect(ready.stdout).not.toContain(
      "STOP  a real run stops here: switching to /run/capybara-isolation-engine/socket",
    );
  });

  it("refuses rollback-engine --purge when data-root itself is mounted or findmnt fails, deleting nothing", async () => {
    const purgeDir = join(workDir, "capyiso-purge-root");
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
});
