/**
 * The fixed machine rules of a device with an owner (device model simplification design, §5.2 and
 * §6.1): the deny list (read and write) and the protected write paths, compiled in and applied by
 * capybara-device whatever the kernel sends. The kernel's operation rules only choose write roots
 * inside them.
 */

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import {
  DEVICE_DEFAULT_STATE_PATH,
  DEVICE_DENIED_SECRET_PATHS,
  SANDBOX_HOME_WRITE_DENIES,
  SANDBOX_MANDATORY_WRITE_DENIES,
  SANDBOX_SYSTEM_WRITE_DENIES,
} from "@capybara-hq/plugin-sdk";

/**
 * The fixed rules of one connection, every path absolute and resolved (links followed up to the
 * deepest existing ancestor, see {@link resolveMachinePath}).
 *
 * - `denyRead`: never read nor written: the SDK's secret paths under `home` (and the targets they
 *   link to), this program's state directory and the one earlier releases used
 *   ({@link oldStateDirs}), this connection's directory, and every other connection's state and
 *   working directory.
 * - `protectedWrite`: never written, besides `denyRead` and the path patterns the SDK checks
 *   anywhere (`isSandboxWriteDenied`): the home-anchored write denies,
 *   {@link MACHINE_PROTECTED_HOME_PATHS}, the targets they link to, and the system write denies. Pattern rules that apply under any directory (`.git/hooks`,
 *   `.zshrc` in a project) cannot be listed here; a consumer applies them through the SDK.
 */
export interface FixedRules {
  denyRead: string[];
  protectedWrite: string[];
  home: string;
  stateDir: string;
  /**
   * This connection's own workspace (`~/.capybara/workspace/<deviceId>`), as this program computes
   * it, never as the kernel names it: the one place under `~/.capybara` a write root may be (the
   * free-mode root). Absent: nothing under `~/.capybara` is writable.
   */
  ownFreeRoot?: string;
}

/** What {@link fixedRules} is built from. */
export interface FixedRulesInput {
  home: string;
  /** This program's state directory (the machine directory). */
  stateDir: string;
  /** This connection's state directory. */
  connectionDir: string;
  /**
   * Every other connection's directories: its state directory, device directory, workspace and
   * temporary directory ({@link otherConnectionDirs}).
   */
  otherConnectionDirs: readonly string[];
  /** This connection's workspace ({@link FixedRules.ownFreeRoot}). */
  ownFreeRoot?: string;
  /** Directories of this connection the sandbox neither reads nor writes (its service state). */
  extraDenied?: readonly string[];
}

const isMissing = (e: unknown) => {
  const code = (e as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * `p` (absolute) with links resolved: the `realpath` of its deepest existing ancestor, with the
 * missing rest appended. A final component that is a dangling link stays as named.
 */
export function resolveMachinePath(p: string): string {
  if (!p.startsWith("/")) throw new TypeError(`Path must be absolute: ${p}`);
  let current = normalize(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return rest.length === 0
        ? realpathSync.native(current)
        : join(realpathSync.native(current), ...rest);
    } catch (e) {
      if (!isMissing(e) || current === "/") throw e;
      rest.unshift(basename(current));
      current = dirname(current);
    }
  }
}

/**
 * A name as a case-insensitive file system compares it: NFKC, then lower case. A close
 * approximation of the SDK's full case folding, used only to widen the deny checks.
 */
export const foldPath = (p: string) => p.normalize("NFKC").toLowerCase();

/** Whether `path` equals an entry of `list` or lies beneath one (compared folded). */
export function coveredBy(path: string, list: readonly string[]): boolean {
  const p = foldPath(path);
  return list.some((entry) => {
    const e = foldPath(entry);
    return e === "/" || p === e || p.startsWith(`${e}/`);
  });
}

/**
 * Home locations the machine never writes besides the SDK's tables (`SANDBOX_MANDATORY_WRITE_DENIES`,
 * `SANDBOX_HOME_WRITE_DENIES`, and the secret paths, `~/.ssh` and `~/.gnupg` among them): the whole
 * fish and zsh configuration directories and git's, and the startup files and directories shells,
 * editors and REPLs run from later, outside the sandbox. Each is denied with what lies beneath it
 * and the target of a link it is.
 */
export const MACHINE_PROTECTED_HOME_PATHS: readonly string[] = Object.freeze([
  "~/.config/fish",
  "~/.config/git",
  "~/.config/zsh",
  "~/.oh-my-zsh",
  "~/.cargo/env",
  "~/.vimrc",
  "~/.config/nvim",
  "~/.tmux.conf",
  "~/.inputrc",
  "~/.pythonrc",
  "~/.ipython/profile_default/startup",
  "~/.config/starship.toml",
  "~/.vim",
  "~/.emacs",
  "~/.emacs.d",
  "~/.config/emacs",
  "~/.config/direnv",
  "~/.config/wezterm",
  "~/.config/kitty",
  "~/.config/alacritty",
  "~/.config/zed",
  "~/.condarc",
  "~/.Rprofile",
  "~/.Renviron",
  "~/.digrc",
  "~/.screenrc",
]);

/** The global git configuration files whose includes are protected ({@link gitIncludeTargets}). */
const GIT_GLOBAL_CONFIGS = ["~/.gitconfig", "~/.config/git/config"];

/** The most bytes read of one git configuration file, and the most files followed. */
const GIT_CONFIG_MAX_BYTES = 1024 * 1024;
const GIT_CONFIG_MAX_FILES = 32;

/** The first `max` bytes of a regular file, opened without following a final link; else null. */
function readSmallFile(path: string, max: number): string | null {
  let fd: number;
  try {
    fd = openSync(resolveMachinePath(path), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(max);
    const n = readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** A git configuration value: quotes removed, escapes resolved, a trailing comment dropped. */
function gitConfigValue(raw: string): string {
  let out = "";
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as string;
    if (c === "\\" && i + 1 < raw.length) {
      const n = raw[++i] as string;
      if (n === "n") out += "\n";
      else if (n === "t") out += "\t";
      else out += n;
    } else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === "#" || c === ";")) break;
    else out += c;
  }
  return out.trim();
}

/**
 * The owner's global git configuration files besides `~/.gitconfig` and `~/.config/git/config`
 * (protected anyway), as this program's environment names them: `$GIT_CONFIG_GLOBAL` and
 * `$XDG_CONFIG_HOME/git/config` (absolute paths only).
 */
function gitGlobalConfigsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  const global = env.GIT_CONFIG_GLOBAL;
  if (global && isAbsolute(global)) out.push(normalize(global));
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && isAbsolute(xdg)) out.push(join(xdg, "git", "config"));
  return out;
}

function resolveGitIncludeTarget(value: string, file: string, home: string): string {
  if (value.startsWith("~/")) return join(home, value.slice(2));
  if (isAbsolute(value)) return normalize(value);
  return resolve(dirname(file), value);
}

function extractGitIncludesFromText(text: string, file: string, home: string): string[] {
  const targets: string[] = [];
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\s*([A-Za-z0-9.-]+)(\s+"[^"]*")?\s*\]\s*(.*)$/.exec(line);
    let rest = line;
    if (header) {
      section = (header[1] as string).toLowerCase();
      rest = header[3] as string;
    }
    if (section !== "include" && section !== "includeif") continue;
    const kv = /^\s*path\s*=\s*(.*)$/i.exec(rest);
    if (!kv) continue;
    const value = gitConfigValue(kv[1] as string);
    if (value === "") continue;
    targets.push(resolveGitIncludeTarget(value, file, home));
  }
  return targets;
}

/**
 * The owner's global git configuration files named by the environment
 * ({@link gitGlobalConfigsFromEnv}) and the files the global configuration includes
 * (`include.path`, `includeIf.<cond>.path`), followed through their own includes: `~/` expands to
 * `home`, a relative path is relative to the including file's directory. Git reads them like
 * `~/.gitconfig`, so a sandboxed command that wrote one could set `core.fsmonitor` or
 * `core.hooksPath` for the owner's later git runs. Read when the rules are built (each operation);
 * unreadable files are skipped.
 */
export function gitIncludeTargets(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const fromEnv = gitGlobalConfigsFromEnv(env);
  const out: string[] = [...fromEnv];
  const queue = [...GIT_GLOBAL_CONFIGS.map((e) => underHome(home, e)), ...fromEnv];
  const seen = new Set<string>();
  while (queue.length > 0 && seen.size < GIT_CONFIG_MAX_FILES) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readSmallFile(file, GIT_CONFIG_MAX_BYTES);
    if (text === null) continue;
    for (const target of extractGitIncludesFromText(text, file, home)) {
      out.push(target);
      queue.push(target);
    }
  }
  return unique(out);
}

const unique = (paths: string[]) => [...new Set(paths)];

/** `entry` and, when it differs, the path it resolves to. */
const withTarget = (entry: string) => [entry, resolveMachinePath(entry)];

/** `~/x` under `home`. */
const underHome = (home: string, entry: string) => join(home, entry.slice(2));

/**
 * Where earlier releases kept this program's state (`~/.config/capybara-device`, or under an
 * absolute `$XDG_CONFIG_HOME`): such a directory may still hold deployment credentials of devices
 * not yet revoked, so it stays on the deny list whether or not it exists. `login` removes it.
 */
export function oldStateDirs(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const out = [join(home, ".config", "capybara-device")];
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && isAbsolute(xdg)) out.push(join(normalize(xdg), "capybara-device"));
  return unique(out);
}

/** The fixed rules of a connection (see {@link FixedRules}). */
export function fixedRules(input: FixedRulesInput): FixedRules {
  const home = resolveMachinePath(input.home);
  const stateDir = resolveMachinePath(input.stateDir);
  const denyRead = unique([
    ...[...DEVICE_DENIED_SECRET_PATHS, DEVICE_DEFAULT_STATE_PATH].flatMap((e) =>
      withTarget(underHome(home, e)),
    ),
    stateDir,
    // the state directory of earlier releases: its credentials stay secret
    ...oldStateDirs(home).flatMap((d) => withTarget(d)),
    resolveMachinePath(input.connectionDir),
    ...input.otherConnectionDirs.map(resolveMachinePath),
    ...(input.extraDenied ?? []).map(resolveMachinePath),
  ]);
  const protectedWrite = unique([
    ...[...SANDBOX_MANDATORY_WRITE_DENIES, ...SANDBOX_HOME_WRITE_DENIES].flatMap((names) =>
      withTarget(join(home, ...names)),
    ),
    ...MACHINE_PROTECTED_HOME_PATHS.flatMap((e) => withTarget(underHome(home, e))),
    ...gitIncludeTargets(home).flatMap((t) => {
      try {
        return withTarget(t);
      } catch {
        return [t];
      }
    }),
    ...SANDBOX_SYSTEM_WRITE_DENIES,
    ...denyRead,
  ]);
  return {
    denyRead,
    protectedWrite,
    home,
    stateDir,
    ...(input.ownFreeRoot !== undefined && {
      ownFreeRoot: resolveMachinePath(input.ownFreeRoot),
    }),
  };
}

/** What {@link otherConnectionDirs} lists from. */
export interface OtherConnectionsInput {
  /** The machine directory (`~/.capybara/device`). */
  machineDir: string;
  deviceId: string;
  /** The user's temporary directory holding each connection's `capybara-op-<deviceId>`. */
  tempBase?: string;
  /** The device directories the credentials of the other connections name. */
  workDirs?: readonly string[];
}

/** The entries of `dir` (names only); none when it cannot be read. */
function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Every other connection's directories on this machine, for the deny list: its state directory
 * (`~/.capybara/device/connections/<id>`), its device directory (`~/.capybara/devices/<id>`, and
 * the one its credential names), its workspace (`~/.capybara/workspace/<id>`) and its temporary
 * directory (`<temp>/capybara-op-<id>`). Read from the directories themselves, so a connection that
 * was logged out but left files stays denied too. The install cache (`devices/.install-cache`) is
 * not a connection's.
 */
export function otherConnectionDirs(input: OtherConnectionsInput): string[] {
  const root = dirname(input.machineDir);
  const out: string[] = [...(input.workDirs ?? [])];
  const others = (dir: string, skip: (name: string) => boolean = () => false) =>
    entries(dir)
      .filter((name) => name !== input.deviceId && !skip(name))
      .map((name) => join(dir, name));
  out.push(...others(join(input.machineDir, "connections")));
  out.push(...others(join(root, "devices"), (name) => name.startsWith(".")));
  out.push(...others(join(root, "workspace")));
  if (input.tempBase !== undefined)
    out.push(
      ...entries(input.tempBase)
        .filter(
          (name) => name.startsWith("capybara-op-") && name !== `capybara-op-${input.deviceId}`,
        )
        .map((name) => join(input.tempBase as string, name)),
    );
  return unique(out);
}
