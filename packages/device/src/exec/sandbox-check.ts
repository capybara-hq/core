import { execFile, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { release } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { ConnectionNetns, PASTA_FLAGS } from "./linux-netns.js";
import { OVERLAY_PYTHON, overlayLauncher } from "./linux-overlay.js";
import { overlayUpperProblem } from "./overlay-fs.js";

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
  if (probe.sysctl("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1")
    problems.push(
      "AppArmor restricts unprivileged user namespaces (Ubuntu 24.04 and later); allow them with " +
        "`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0` (and the same line in " +
        "/etc/sysctl.d/60-capybara-device.conf to keep it)",
    );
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

const run = promisify(execFile);

/** What {@link linuxSandboxProbe} needs (test seams for the programs and the probe's network). */
export interface LinuxSandboxProbeOptions {
  /** The machine directory (`~/.capybara/device`): where the overlays will live. */
  stateDir: string;
  pythonPath?: string;
  bwrap?: string;
  /** The AppArmor switch (default: read from /proc). */
  sysctl?: (path: string) => string | undefined;
}

/** The bubblewrap arguments of the probe: the options every sandboxed command uses. */
function probeBwrapArgs(lower: string, merged: string): string[] {
  return [
    "--new-session",
    "--die-with-parent",
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--ro-bind",
    "/",
    "/",
    "--bind",
    merged,
    lower,
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--",
    "/bin/sh",
    "-c",
    'echo ok > "$1/probe"',
    "sh",
    lower,
  ];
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
 * Linux: runs one command the way every sandboxed command runs (login, once): the connection's
 * network namespace (unshare, pasta, the egress check, the forwarder bridge), the device's own
 * overlay mount in a user namespace (`userxattr`) on the file system of `stateDir`, and bubblewrap
 * binding the mounted overlay with the options the runtime uses (`--unshare-user`,
 * `--disable-userns`, `--unshare-pid`, `--proc`). The command writes a file through the overlay:
 * the file must be in the upper directory and not on the machine. Each failure names its cause
 * and the fix. Nothing it makes is left behind.
 */
export async function linuxSandboxProbe(
  o: LinuxSandboxProbeOptions,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const fsProblem = overlayUpperProblem(o.stateDir);
  if (fsProblem) return { ok: false, reason: fsProblem };
  const sysctl = o.sysctl ?? hostProbe.sysctl;
  const appArmor =
    sysctl("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1"
      ? "; AppArmor restricts unprivileged user namespaces here: allow them with " +
        "`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`"
      : "";
  await mkdir(o.stateDir, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(o.stateDir, ".sandbox-probe-"));
  const [lower, upper, work, merged] = ["lower", "upper", "work", "merged"].map((n) =>
    join(dir, n),
  ) as [string, string, string, string];
  const netns = new ConnectionNetns({ runDir: join(dir, "netns") });
  try {
    for (const d of [lower, upper, work, merged]) await mkdir(d, { mode: 0o700 });
    try {
      await netns.start();
    } catch (e) {
      return {
        ok: false,
        reason: `the connection's network namespace cannot start here: ${(e as Error).message}`,
      };
    }
    const argv = netns.wrap([
      ...overlayLauncher([{ lower, upper, work, merged }], o.pythonPath ?? OVERLAY_PYTHON),
      o.bwrap ?? "bwrap",
      ...probeBwrapArgs(lower, merged),
    ]);
    let said = "";
    try {
      await run(argv[0] as string, argv.slice(1), { timeout: 15_000 });
    } catch (e) {
      const err = e as { stderr?: string; message: string };
      said = (err.stderr || err.message).trim().split("\n").filter(Boolean).pop() ?? "";
    }
    if (said.includes("could not mount the command overlay"))
      return {
        ok: false,
        reason:
          `mounting an overlay in a user namespace failed (${said}): it needs Linux 5.11 or later ` +
          `and a file system for ${o.stateDir} that keeps user extended attributes (ext4, xfs, ` +
          `btrfs; tmpfs from Linux 6.6)${appArmor}`,
      };
    if (said)
      return {
        ok: false,
        reason:
          `bubblewrap cannot run a command the way capybara-device runs it (${said}): it needs ` +
          `bubblewrap 0.8 or later and unprivileged user namespaces${appArmor}`,
      };
    if (!existsSync(join(upper, "probe")) || existsSync(join(lower, "probe")))
      return {
        ok: false,
        reason:
          "a command's write did not go into its overlay; sandboxed commands cannot run safely here",
      };
    return { ok: true };
  } finally {
    await netns.stop().catch(() => {});
    await removeProbeTree(dir).catch(() => {});
  }
}
