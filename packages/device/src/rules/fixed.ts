/**
 * The fixed machine rules of a device with an owner (device model simplification design, §5.2 and
 * §6.1): the deny list (read and write) and the protected write paths, compiled in and applied by
 * capybara-device whatever the kernel sends. The kernel's operation rules only choose write roots
 * inside them.
 */

import { realpathSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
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
 *   link to), this program's state directory, this connection's directory, and every other
 *   connection's state and working directory.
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
}

/** What {@link fixedRules} is built from. */
export interface FixedRulesInput {
  home: string;
  /** This program's state directory (the machine directory). */
  stateDir: string;
  /** This connection's state directory. */
  connectionDir: string;
  /** Every other connection's state directory and working directory. */
  otherConnectionDirs: readonly string[];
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
]);

const unique = (paths: string[]) => [...new Set(paths)];

/** `entry` and, when it differs, the path it resolves to. */
const withTarget = (entry: string) => [entry, resolveMachinePath(entry)];

/** `~/x` under `home`. */
const underHome = (home: string, entry: string) => join(home, entry.slice(2));

/** The fixed rules of a connection (see {@link FixedRules}). */
export function fixedRules(input: FixedRulesInput): FixedRules {
  const home = resolveMachinePath(input.home);
  const stateDir = resolveMachinePath(input.stateDir);
  const denyRead = unique([
    ...[...DEVICE_DENIED_SECRET_PATHS, DEVICE_DEFAULT_STATE_PATH].flatMap((e) =>
      withTarget(underHome(home, e)),
    ),
    stateDir,
    resolveMachinePath(input.connectionDir),
    ...input.otherConnectionDirs.map(resolveMachinePath),
  ]);
  const protectedWrite = unique([
    ...[...SANDBOX_MANDATORY_WRITE_DENIES, ...SANDBOX_HOME_WRITE_DENIES].flatMap((names) =>
      withTarget(join(home, ...names)),
    ),
    ...MACHINE_PROTECTED_HOME_PATHS.flatMap((e) => withTarget(underHome(home, e))),
    ...SANDBOX_SYSTEM_WRITE_DENIES,
    ...denyRead,
  ]);
  return { denyRead, protectedWrite, home, stateDir };
}
