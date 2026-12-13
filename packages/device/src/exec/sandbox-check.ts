import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { probeSocketPathFor } from "../connections.js";
import { linuxAppArmorRestriction } from "./apparmor.js";
import { findInSystemDirs, SYSTEM_PROGRAMS } from "./linux-binaries.js";
import { ConnectionNetns, PASTA_FLAGS } from "./linux-netns.js";
import { OVERLAY_PYTHON } from "./linux-overlay.js";
import { NO_OVERLAY_UPPER_NAMES, overlayUpperProblem } from "./overlay-fs.js";

/**
 * Whether the OS sandbox's dependencies are present here, and why not (`login` says what to
 * install). Loaded on demand: only `login` and `start` ask.
 *
 * On Linux (and WSL2) every sandboxed command runs in bubblewrap inside the connection's one
 * network namespace (`linux-netns.ts`), so besides sandbox-runtime's own needs (`bwrap`, `socat`,
 * `rg`) this checks `pasta` (package `passt`, with the flags the namespace uses), `unshare` /
 * `nsenter` (util-linux), `ip` (iproute2), and that unprivileged user namespaces may bring an
 * interface up. Each command writes an overlay of its write roots (`linux-overlay.ts`): that needs
 * Linux 5.11 or later (overlay mounts in a user namespace) and `/usr/bin/python3` (it mounts the
 * overlay and lists it). Whether all of it works together is {@link linuxSandboxProbe}.
 */
export function sandboxAvailability(
  probe: LinuxProbe = hostProbe,
): { ok: true } | { ok: false; reason: string } {
  if (!SandboxManager.isSupportedPlatform()) {
    return { ok: false, reason: `the OS sandbox does not support ${process.platform}` };
  }
  const deps = SandboxManager.checkDependencies();
  const problems = [...deps.errors];
  if (process.platform === "linux") {
    // the runtime's own lines for the programs checked below, said once, with their package
    const own = new Set([
      "bubblewrap (bwrap) not installed",
      "socat not installed",
      "ripgrep (rg) not found",
    ]);
    problems.splice(0, problems.length, ...problems.filter((p) => !own.has(p)));
    problems.push(...linuxNamespaceProblems(probe));
  }
  if (problems.length > 0) {
    const hint = process.platform === "linux" ? ` ${linuxInstallHint(probe.osRelease())}` : "";
    return {
      ok: false,
      reason: `the OS sandbox is missing dependencies: ${problems.join("; ")}.${hint}`,
    };
  }
  return { ok: true };
}

/** What the Linux check reads from the machine (a test seam). */
export interface LinuxProbe {
  /** The absolute path of `name` on PATH, or undefined. */
  which(name: string): string | undefined;
  /**
   * Whether pasta accepts `flags` (run with `--help` after them: an unknown option fails before
   * the help; `pasta --help` alone cannot be read through a pipe, its output is cut short), and
   * what it said; undefined when it cannot run.
   */
  pastaAccepts(flags: readonly string[]): { ok: boolean; output: string } | undefined;
  /** A `/proc/sys/...` value, trimmed, or undefined when absent. */
  sysctl(path: string): string | undefined;
  /** `/etc/os-release` text, or "". */
  osRelease(): string;
  /** The kernel release (`uname -r`). */
  kernelRelease(): string;
  /** Whether `path` is an executable file. */
  executable(path: string): boolean;
}

const hostProbe: LinuxProbe = {
  which(name) {
    // the programs the device runs by absolute path are found where it finds them
    if (SYSTEM_PROGRAMS.has(name)) return findInSystemDirs(name);
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!dir) continue;
      const path = join(dir, name);
      try {
        accessSync(path, constants.X_OK);
        return path;
      } catch {}
    }
    return undefined;
  },
  pastaAccepts(flags) {
    const r = spawnSync("pasta", [...flags, "--help"], { encoding: "utf8", timeout: 5000 });
    if (r.error) return undefined;
    return { ok: r.status === 0, output: r.stderr ?? "" };
  },
  sysctl(path) {
    try {
      return readFileSync(path, "utf8").trim();
    } catch {
      return undefined;
    }
  },
  osRelease() {
    try {
      return readFileSync("/etc/os-release", "utf8");
    } catch {
      return "";
    }
  },
  kernelRelease: () => release(),
  executable(path) {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

/** The oldest kernel that mounts an overlay in a user namespace. */
const OVERLAY_KERNEL = [5, 11] as const;

/** What keeps the connection's network namespace from starting here, as short phrases. */
export function linuxNamespaceProblems(probe: LinuxProbe): string[] {
  const problems: string[] = [];
  for (const [bin, pkg] of [
    ["bwrap", "bubblewrap"],
    ["socat", "socat"],
    ["rg", "ripgrep"],
    ["unshare", "util-linux"],
    ["nsenter", "util-linux"],
    ["ip", "iproute2"],
  ] as const)
    if (!probe.which(bin)) problems.push(`${bin} not installed (${pkg})`);
  if (!probe.which("pasta")) problems.push("pasta not installed (passt)");
  else {
    const r = probe.pastaAccepts(PASTA_FLAGS);
    if (r === undefined) problems.push("pasta cannot run (passt)");
    else if (!r.ok) {
      const said = r.output.split("\n")[0]?.trim();
      problems.push(
        `pasta does not accept the flags it needs (${PASTA_FLAGS.join(" ")})${said ? `: ${said}` : ""}; install a newer passt`,
      );
    }
  }
  const appArmor = linuxAppArmorRestriction((path) => probe.sysctl(path));
  if (appArmor) problems.push(appArmor);
  if (probe.sysctl("/proc/sys/kernel/unprivileged_userns_clone") === "0")
    problems.push(
      "unprivileged user namespaces are off; allow them with `sudo sysctl kernel.unprivileged_userns_clone=1`",
    );
  if (probe.sysctl("/proc/sys/user/max_user_namespaces") === "0")
    problems.push(
      "user namespaces are off; allow them with `sudo sysctl user.max_user_namespaces=15000`",
    );
  const kernel = probe.kernelRelease();
  const [major = 0, minor = 0] = (/^(\d+)\.(\d+)/.exec(kernel) ?? []).slice(1).map(Number);
  if (major < OVERLAY_KERNEL[0] || (major === OVERLAY_KERNEL[0] && minor < OVERLAY_KERNEL[1]))
    problems.push(
      `Linux ${OVERLAY_KERNEL.join(".")} or later is needed (each command writes an overlay the device checks before anything reaches the disk), and this kernel is ${kernel || "unknown"}; upgrade the kernel, or run capybara-device in a newer distribution or WSL2`,
    );
  if (!probe.executable(OVERLAY_PYTHON)) problems.push(`${OVERLAY_PYTHON} not installed (python3)`);
  return problems;
}

/** How to install the Linux dependencies on this distribution (from /etc/os-release). */
export function linuxInstallHint(osRelease: string): string {
  const field = (name: string) =>
    new RegExp(`^${name}=["']?([^"'\\n]*)`, "m").exec(osRelease)?.[1]?.toLowerCase() ?? "";
  const ids = [field("ID"), ...field("ID_LIKE").split(/\s+/)].filter(Boolean);
  const has = (...names: string[]) => ids.some((id) => names.includes(id));
  if (has("debian", "ubuntu"))
    return "Install them with: sudo apt install bubblewrap socat ripgrep passt iproute2 util-linux python3";
  if (has("fedora", "rhel", "centos"))
    return "Install them with: sudo dnf install bubblewrap socat ripgrep passt iproute util-linux python3";
  if (has("arch"))
    return "Install them with: sudo pacman -S bubblewrap socat ripgrep passt iproute2 util-linux python";
  if (has("opensuse", "suse", "sles", "opensuse-tumbleweed", "opensuse-leap"))
    return "Install them with: sudo zypper install bubblewrap socat ripgrep passt iproute2 util-linux python3";
  if (has("alpine"))
    return "Install them with: sudo apk add bubblewrap socat ripgrep passt iproute2 util-linux python3";
  return "Install bubblewrap, socat, ripgrep, passt (pasta), iproute2, util-linux and python3 with your package manager.";
}

/** What {@link linuxSandboxProbe} needs, and its test seams. */
export interface LinuxSandboxProbeOptions {
  /** The machine directory (`~/.capybara/device`): where the overlays and staged runtime live. */
  stateDir: string;
  /** The home directory: the probe's write root goes in `~/.capybara/workspace`, as a device's. */
  home: string;
  pythonPath?: string;
  /**
   * Verifies the installed runtime and stages it in `stageIn` (default: the shipped manifest's
   * verification, as `start` does). A test seam: a source tree has no shipped manifest.
   */
  verify?: (stageIn: string) => Promise<{ runtimeHash: string }>;
  /** A test seam: runs after the runtime is staged, before the command (to break it). */
  afterVerify?: (runtimeHash: string) => Promise<void>;
}

/** Why a probe command that ran failed, from its exit code and what it said. */
export function probeFailure(exitCode: number | null, stderr: string, stateDir: string): string {
  const said = stderr.trim().split("\n").filter(Boolean).pop() ?? "";
  if (exitCode === 125 || said.includes("could not mount the command overlay"))
    return (
      `mounting the command's overlay in a user namespace failed (${said || `exit ${exitCode}`}): ` +
      `it needs Linux 5.11 or later and a file system for ${stateDir} that keeps user extended ` +
      `attributes (ext4, xfs, btrfs; tmpfs from Linux 6.6; not ${NO_OVERLAY_UPPER_NAMES})`
    );
  if (exitCode === 127 || exitCode === 126)
    return (
      `a program every sandboxed command starts through could not run inside the sandbox ` +
      `(${said || `exit ${exitCode}`}); reinstall capybara-device, and check that bubblewrap, ` +
      "socat and the shell are installed"
    );
  if (said.startsWith("bwrap:"))
    return (
      `bubblewrap cannot run a command the way capybara-device runs it (${said}): it needs ` +
      `bubblewrap 0.8 or later and unprivileged user namespaces`
    );
  return `a sandboxed command failed (exit ${exitCode}${said ? `: ${said}` : ""})`;
}

/** Removes a probe tree whose overlay work directory has mode 0. */
async function removeProbeTree(dir: string): Promise<void> {
  const open = async (path: string): Promise<void> => {
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory()) return;
    await chmod(path, 0o700).catch(() => {});
    for (const name of await readdir(path).catch(() => [] as string[]))
      await open(join(path, name));
  };
  await open(dir);
  await rm(dir, { recursive: true, force: true });
}

/**
 * Linux: runs one sandboxed command exactly as every sandboxed command runs (login, once): the
 * runtime verified and staged in a private directory of `stateDir` that the command is denied,
 * the connection's network namespace (unshare, pasta, the egress check, the forwarder bridge on
 * a short socket in `run/`), and the operation worker's own wrap: the device's overlay mount,
 * bubblewrap with the runtime's options, the proxy relays (socat) and the seccomp helper from
 * its staged path. The command writes a file in a write root under `~/.capybara/workspace`; it
 * must exit 0 and its write must reach the machine through the vetted merge. Each failure names
 * its cause and the fix. Nothing it makes is left behind.
 */
export async function linuxSandboxProbe(
  o: LinuxSandboxProbeOptions,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  // a machine under load can be slow to start the first command: a timeout is tried once more
  const first = await probeOnce(o);
  if (first.ok || !first.timedOut) return strip(first);
  return strip(await probeOnce(o));
}

type ProbeResult = { ok: true } | { ok: false; reason: string; timedOut?: true };
const strip = (r: ProbeResult): { ok: true } | { ok: false; reason: string } =>
  r.ok ? r : { ok: false, reason: r.reason };
const isTimeout = (e: unknown) =>
  (e as Error)?.name === "TimeoutError" ||
  /did not start within/.test(String((e as Error)?.message));

async function probeOnce(o: LinuxSandboxProbeOptions): Promise<ProbeResult> {
  const pythonPath = o.pythonPath ?? OVERLAY_PYTHON;
  await mkdir(o.stateDir, { recursive: true, mode: 0o700 });
  const fsProblem = overlayUpperProblem(o.stateDir);
  if (fsProblem) return { ok: false, reason: fsProblem };
  const workspaces = join(o.home, ".capybara", "workspace");
  await mkdir(workspaces, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(o.stateDir, ".sandbox-probe-"));
  const project = await mkdtemp(join(workspaces, ".sandbox-probe-"));
  const tempDir = await mkdtemp(join(tmpdir(), "capybara-probe-"));
  const netns = new ConnectionNetns({
    runDir: join(dir, "netns"),
    bridgeSocket: () => probeSocketPathFor(o.stateDir, randomBytes(4).toString("hex")),
  });
  try {
    let runtimeHash: string;
    try {
      runtimeHash = (
        await (
          o.verify ??
          (async (stageIn: string) => {
            const { verifyInstalledRuntime } = await import("./runtime-manifest.js");
            return verifyInstalledRuntime(
              {
                place: "host",
                pythonPath,
                roots: { workspace: project, skills: dir, tmp: tempDir },
              },
              undefined,
              { stageIn },
            );
          })
        )(dir)
      ).runtimeHash;
    } catch (e) {
      return {
        ok: false,
        reason: `the installed sandbox runtime cannot be verified: ${(e as Error).message}`,
      };
    }
    await o.afterVerify?.(runtimeHash);
    try {
      await netns.start();
    } catch (e) {
      return {
        ok: false,
        reason: `the connection's network namespace cannot start here: ${(e as Error).message}`,
        ...(isTimeout(e) ? { timedOut: true as const } : {}),
      };
    }
    const { startMacOperationWorker } = await import("./operation-worker.js");
    const { fixedRules } = await import("../rules/fixed.js");
    let result: Awaited<Awaited<ReturnType<typeof startMacOperationWorker>>["completion"]>;
    try {
      const worker = await startMacOperationWorker(
        {
          kind: "exec",
          tag: "probe",
          deviceId: "sandbox-probe",
          admitBeforeMs: Date.now() + 60_000,
          rules: { writeRoots: [project], privateHosts: [], publicNetwork: "open" },
          fixed: fixedRules({
            home: o.home,
            stateDir: o.stateDir,
            connectionDir: dir,
            otherConnectionDirs: [],
            // the probe's workspace, as a connection's own free-mode root under ~/.capybara
            ownFreeRoot: project,
          }),
          args: {
            command: "echo ok > probe",
            cwd: project,
            timeoutMs: 30_000,
            maxOutputBytes: 1 << 16,
          },
          stateDir: dir,
          runtimeHash,
          tempDir,
          pythonPath,
          linuxNetnsPid: netns.pid,
          overlayDir: join(dir, "overlay"),
          beforeLaunch: async () => {},
          onLaunch: async () => {},
          // no spare worker: it would start in the probe's directory as that is removed
          spareWorker: () => false,
        },
        AbortSignal.timeout(60_000),
      );
      result = await worker.completion;
    } catch (e) {
      return {
        ok: false,
        reason: `a sandboxed command cannot start here: ${(e as Error).message}`,
        ...(isTimeout(e) ? { timedOut: true as const } : {}),
      };
    }
    if (result.timedOut)
      return {
        ok: false,
        reason: "a sandboxed command did not finish within 30 s",
        timedOut: true,
      };
    if (result.exitCode !== 0)
      return {
        ok: false,
        reason: probeFailure(result.exitCode ?? null, result.stderr ?? "", o.stateDir),
      };
    const landed = await readFile(join(project, "probe"), "utf8").catch(() => "");
    if (landed !== "ok\n" || result.mergeError)
      return {
        ok: false,
        reason: `a sandboxed command's write did not reach the machine through its overlay${result.mergeError ? ` (${result.mergeError})` : ""}`,
      };
    return { ok: true };
  } finally {
    await netns.stop().catch(() => {});
    for (const d of [dir, project, tempDir]) await removeProbeTree(d).catch(() => {});
  }
}
