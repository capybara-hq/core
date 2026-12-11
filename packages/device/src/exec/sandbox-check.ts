import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { PASTA_FLAGS } from "./linux-netns.js";

/**
 * Whether the OS sandbox's dependencies are present here, and why not (`login` says what to
 * install). Loaded on demand: only `login` and `start` ask.
 *
 * On Linux (and WSL2) every sandboxed command runs in bubblewrap inside the connection's one
 * network namespace (`linux-netns.ts`), so besides sandbox-runtime's own needs (`bwrap`, `socat`)
 * this checks `pasta` (package `passt`, with the flags the namespace uses), `unshare` / `nsenter`
 * (util-linux), `ip` (iproute2), and that unprivileged user namespaces may bring an interface up.
 */
export function sandboxAvailability(
  probe: LinuxProbe = hostProbe,
): { ok: true } | { ok: false; reason: string } {
  if (!SandboxManager.isSupportedPlatform()) {
    return { ok: false, reason: `the OS sandbox does not support ${process.platform}` };
  }
  const deps = SandboxManager.checkDependencies();
  const problems = [...deps.errors];
  if (process.platform === "linux") problems.push(...linuxNamespaceProblems(probe));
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
};

/** What keeps the connection's network namespace from starting here, as short phrases. */
export function linuxNamespaceProblems(probe: LinuxProbe): string[] {
  const problems: string[] = [];
  for (const [bin, pkg] of [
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
  return problems;
}

/** How to install the Linux dependencies on this distribution (from /etc/os-release). */
export function linuxInstallHint(osRelease: string): string {
  const field = (name: string) =>
    new RegExp(`^${name}=["']?([^"'\\n]*)`, "m").exec(osRelease)?.[1]?.toLowerCase() ?? "";
  const ids = [field("ID"), ...field("ID_LIKE").split(/\s+/)].filter(Boolean);
  const has = (...names: string[]) => ids.some((id) => names.includes(id));
  if (has("debian", "ubuntu"))
    return "Install them with: sudo apt install bubblewrap socat passt iproute2 util-linux";
  if (has("fedora", "rhel", "centos"))
    return "Install them with: sudo dnf install bubblewrap socat passt iproute util-linux";
  if (has("arch"))
    return "Install them with: sudo pacman -S bubblewrap socat passt iproute2 util-linux";
  if (has("opensuse", "suse", "sles", "opensuse-tumbleweed", "opensuse-leap"))
    return "Install them with: sudo zypper install bubblewrap socat passt iproute2 util-linux";
  if (has("alpine"))
    return "Install them with: sudo apk add bubblewrap socat passt iproute2 util-linux";
  return "Install bubblewrap, socat, passt (pasta), iproute2 and util-linux with your package manager.";
}
