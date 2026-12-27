import { hasArg, isDeviceIdentifier, nonOptionArgs } from "./cli-args.js";
import {
  INSTALLERS,
  type Invocation,
  NO_VARS,
  type ResolvedFacts,
  SAFE_SERVE_PROGRAMS,
  SERVICE_EDIT_ACTIONS,
} from "./constants.js";
import { expandPath, inside } from "./paths.js";

function isGlobalJsInstall(program: string, args: string[]): boolean {
  const global = args.includes("-g") || args.includes("--global") || args.includes("global");
  if (!global) return false;
  const sub = args.find((a) => !a.startsWith("-"));
  if (program === "yarn" && sub === "global" && args.includes("add")) return true;
  return ["install", "i", "add", "upgrade", "update", "link"].includes(sub ?? "");
}

function isGlobalPythonInstall(program: string, args: string[], venv: boolean): boolean {
  if (program === "pip" || program === "pip3") {
    return ["install", "uninstall", "remove"].includes(args[0] ?? "") && !venv;
  }
  const m = args.indexOf("-m");
  const module = m >= 0 ? args[m + 1] : undefined;
  return (module === "pip" || module === "pip3") && !venv;
}

export function globalInstallOf(program: string, args: string[], venv: boolean): boolean {
  if (program === "npm" || program === "pnpm" || program === "yarn" || program === "bun") {
    return isGlobalJsInstall(program, args);
  }
  if (program === "pip" || program === "pip3" || program === "python" || program === "python3") {
    return isGlobalPythonInstall(program, args, venv);
  }
  if (program === "uv") {
    return args.includes("pip") && args.includes("install") && args.includes("--system");
  }
  if (program === "cargo" || program === "go") return args[0] === "install";
  if (INSTALLERS.has(program)) {
    const sub = args.find((a) => !a.startsWith("-"));
    return ["install", "reinstall", "upgrade", "update", "remove", "uninstall", "add"].includes(
      sub ?? "",
    );
  }
  return false;
}

function hostValue(args: string[], flag: string): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a === flag) return args[i + 1] ?? null;
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
  }
  return null;
}

/** docker/pflag short options that take a value (used to walk a short-option cluster). */
const DOCKER_SHORT_VALUE_LETTERS: ReadonlySet<string> = new Set([
  "a",
  "c",
  "e",
  "h",
  "l",
  "m",
  "p",
  "u",
  "v",
  "w",
]);

/**
 * The value `-X` carries in a docker short-option cluster: the rest of the cluster (`-vHOST`,
 * `-itvHOST`, `-v=HOST`) or `""` when the value is the next word (`-v HOST`). `undefined` when the
 * cluster has no `-X` (its first value-taking letter belongs to another option, e.g. `-eFOO=v`).
 */
function dockerShortValue(arg: string, letter: string): string | undefined {
  const chars = arg.slice(1);
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i] as string;
    if (!DOCKER_SHORT_VALUE_LETTERS.has(c)) continue;
    if (c !== letter) return undefined;
    return chars.slice(i + 1).replace(/^=/, "");
  }
  return undefined;
}

function extractVolumeSpec(args: string[], i: number): { spec: string; isMount: boolean } | null {
  const a = args[i] as string;
  if (a === "-v" || a === "--volume") {
    return args[i + 1] !== undefined ? { spec: args[i + 1] as string, isMount: false } : null;
  }
  if (a.startsWith("--volume=")) {
    return { spec: a.slice("--volume=".length), isMount: false };
  }
  if (a === "--mount") {
    return args[i + 1] !== undefined ? { spec: args[i + 1] as string, isMount: true } : null;
  }
  if (a.startsWith("--mount=")) {
    return { spec: a.slice("--mount=".length), isMount: true };
  }
  if (a.startsWith("-") && !a.startsWith("--")) {
    // `-vHOST`, `-v=HOST` and clusters (`-itvHOST:CTR`); an empty value means the next word.
    const short = dockerShortValue(a, "v");
    if (short === undefined) return null;
    const spec = short.length > 0 ? short : (args[i + 1] ?? null);
    return spec === null ? null : { spec, isMount: false };
  }
  return null;
}

function parseMountSource(spec: string): string | undefined {
  const fields = spec.split(",");
  const type = fields.find((f) => f.startsWith("type="))?.slice(5);
  if (type !== undefined && type !== "bind") return undefined;
  const source = fields.find((f) => f.startsWith("source=") || f.startsWith("src="));
  return source === undefined ? undefined : source.slice(source.indexOf("=") + 1);
}

function volumeHostPaths(args: string[]): Array<string | null> {
  const out: Array<string | null> = [];
  for (let i = 0; i < args.length; i += 1) {
    const extracted = extractVolumeSpec(args, i);
    if (extracted === null) continue;
    if (extracted.isMount) {
      const source = parseMountSource(extracted.spec);
      if (source !== undefined) out.push(source);
      continue;
    }
    const host = extracted.spec.split(":")[0] ?? "";
    // A named volume (`mydata:/data`) has no host path. Absolute, `~`-, `.`- and `$`-rooted
    // sources are host paths; a variable is resolved by the caller (`$HOME/.ssh`, `${HOME}/.ssh`).
    out.push(
      host.startsWith("/") || host.startsWith("~") || host.startsWith(".") || host.startsWith("$")
        ? host
        : null,
    );
  }
  return out;
}

export function dockerPrivileged(
  args: string[],
  facts: ResolvedFacts,
  cwd: string,
  vars: ReadonlyMap<string, string | null> = NO_VARS,
): string | null {
  if (args.some((a) => a === "--privileged" || a.startsWith("--privileged="))) {
    return "runs a container with --privileged";
  }
  if (["--pid", "--ipc", "--userns"].some((flag) => hostValue(args, flag) === "host")) {
    return "runs a container in the host's namespace (--pid/--ipc/--userns host)";
  }
  if (hostValue(args, "--net") === "host" || hostValue(args, "--network") === "host") {
    return "runs a container on the host's network (--net host)";
  }
  if (hasArg(args, "--device")) return "passes a host device into a container (--device)";
  for (const volume of volumeHostPaths(args)) {
    if (volume === null) continue;
    // `$(pwd)` is the run's own directory (a run-time substitution, but a known one); `$PWD` is
    // already in the variable table. Everything else must resolve statically.
    const ownDirectory = /^\$\(\s*pwd\s*\)(?=\/|$)/;
    const normalized = ownDirectory.test(volume) ? volume.replace(ownDirectory, cwd) : volume;
    const resolved = expandPath(normalized, facts, cwd, vars);
    // A host path that cannot be resolved (`-v $SECRET_DIR:/data`) may point outside the
    // workspace, so it is never treated as a harmless mount.
    if (resolved === null) {
      return `mounts a host path that cannot be resolved (${volume})`;
    }
    if (!inside(resolved, facts.workspace)) {
      return `mounts a host path outside the workspace (${volume})`;
    }
  }
  return null;
}

export function isSecurityToolDisable(inv: Invocation): boolean {
  const { program, args } = inv;
  if (program === "pfctl" && hasArg(args, "-d", "-F", "-f", "-e")) return true;
  if (program === "spctl" && hasArg(args, "--master-disable", "--global-disable")) return true;
  if (program === "csrutil" && args.includes("disable")) return true;
  if (
    (program === "iptables" || program === "ip6tables") &&
    hasArg(args, "-F", "--flush", "-X", "--delete-chain")
  ) {
    return true;
  }
  if (program === "nft" && args.join(" ").includes("flush ruleset")) return true;
  if (program === "ufw" && args.includes("disable")) return true;
  if (program === "setenforce" && args.includes("0")) return true;
  return false;
}

export function isDeviceServiceCommand(inv: Invocation): boolean {
  if (!["launchctl", "systemctl", "service", "pkill", "killall", "kill"].includes(inv.program)) {
    return false;
  }
  // Match the device's own program or launch agent, not a substring of an unrelated name.
  if (!inv.args.some((arg) => isDeviceIdentifier(arg))) return false;
  if (["pkill", "killall", "kill"].includes(inv.program)) return true;
  const positional = inv.args.filter((arg) => !arg.startsWith("-"));
  // `service NAME ACTION`: the action is the second operand.
  const action = inv.program === "service" ? positional[1] : positional[0];
  return action !== undefined && SERVICE_EDIT_ACTIONS.has(action);
}

export function isServeInvocation(inv: Invocation): boolean {
  const { program, args } = inv;
  if (program === "python" || program === "python3") {
    return args.includes("-m") && args.some((a) => a === "http.server" || a === "SimpleHTTPServer");
  }
  if (program === "php") return args.includes("-S");
  if (program === "flask") return args[0] === "run";
  if (program === "rails") return args[0] === "server" || args[0] === "s";
  if (SAFE_SERVE_PROGRAMS.has(program)) return true;
  if (["next", "vite", "nuxt", "ng"].includes(program)) {
    const sub = nonOptionArgs(args)[0];
    return sub === undefined || ["dev", "start", "serve", "preview", "watch"].includes(sub);
  }
  if (["npm", "pnpm", "yarn", "bun"].includes(program)) {
    const sub = args.find((a) => !a.startsWith("-"));
    const script = sub === "run" ? args[args.indexOf("run") + 1] : sub;
    return script === "dev" || script === "start" || script === "serve" || script === "preview";
  }
  return false;
}
