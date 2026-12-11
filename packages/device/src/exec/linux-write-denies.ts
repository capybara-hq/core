/**
 * The git and protected-name protections of `runtimeConfig` (`gitWriteRules` and the deny globs on
 * macOS) as bubblewrap can hold them. bubblewrap binds paths and takes no patterns:
 * sandbox-runtime drops the `**` write-deny globs on Linux and `writeRegexRules` are Seatbelt
 * only. So what the index (`linux-quarantine.ts`) holds under a command's write roots, at any
 * depth, is named literally:
 *
 * - every `.git` directory, and every gitdir under its `modules/` and `worktrees/`, is bound onto
 *   itself writable (an `allowWrite` entry inside a write root): a mount point cannot be renamed
 *   or removed, so a repository's `.git` is never moved away (to plant a hook and move it back),
 *   while git still writes beneath it;
 * - every existing directory under those that holds git's `HEAD` files (`logs`, `refs`,
 *   `refs/remotes/<remote>`, `sequencer`, `modules`, `worktrees` and the gitdirs under them) is
 *   bound onto itself the same way: never moved out of `.git` by rename(2);
 * - everything else the index holds is denied: a `.git` file (a gitdir pointer), a `HEAD`
 *   outside git's places (a bare lookalike's), a `commondir`, a gitdir's code-running internals,
 *   and every protected name (`.envrc`, `.npmrc`, `.vscode`, … at any depth outside dependency
 *   trees).
 *
 * What is created during the command where nothing existed at its start is not refused but moved
 * aside by the quarantine. No placeholder is made inside a write root ({@link linuxDenyWrite}).
 */

import { type Dirent, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { SANDBOX_GIT_DENIED_INTERNALS } from "@capybara-hq/plugin-sdk";

export interface LinuxGitRules {
  allowWrite: string[];
  denyWrite: string[];
}

const list = (dir: string): Dirent[] => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};
const subdirs = (dir: string) => list(dir).filter((e) => e.isDirectory());
const has = (dir: string, name: string) => list(dir).some((e) => e.name === name);

/**
 * One gitdir (a `.git` directory or a gitdir under its `modules/` or `worktrees/`): itself and
 * every existing directory that holds git's `HEAD` files bound onto themselves, its code-running
 * internals denied; then the gitdirs below it.
 */
function protectGitdir(gitdir: string, allow: Set<string>, deny: Set<string>, depth: number): void {
  allow.add(gitdir);
  denyInternals(gitdir, deny);
  const carriers = ["logs", "logs/refs", "logs/refs/remotes", "refs", "refs/remotes", "sequencer"];
  for (const c of carriers) bindIfDir(gitdir, c, allow);
  for (const base of ["refs/remotes", "logs/refs/remotes"])
    for (const remote of subdirs(join(gitdir, base))) allow.add(join(gitdir, base, remote.name));
  if (depth > 6) return;
  for (const holder of ["modules", "worktrees"]) {
    const dir = join(gitdir, holder);
    if (!bindIfDir(gitdir, holder, allow)) continue;
    const walk = (d: string, level: number) => {
      for (const e of subdirs(d)) {
        const sub = join(d, e.name);
        if (has(sub, "HEAD")) protectGitdir(sub, allow, deny, depth + 1);
        // a submodule at a nested path (modules/a/b): the directories leading to it hold it
        else if (level < 6) {
          allow.add(sub);
          walk(sub, level + 1);
        }
      }
    };
    walk(dir, 0);
  }
}

/** The code-running internals of a gitdir that exist, denied (an absent one is quarantined). */
function denyInternals(gitdir: string, deny: Set<string>): void {
  for (const internal of SANDBOX_GIT_DENIED_INTERNALS)
    if (exists(join(gitdir, internal))) deny.add(join(gitdir, internal));
}

/** Whether `path` names anything, a dangling link included (never followed). */
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function bindIfDir(gitdir: string, rel: string, allow: Set<string>): boolean {
  const parent = join(gitdir, rel, "..");
  const name = rel.split("/").pop() as string;
  if (!subdirs(parent).some((e) => e.name === name)) return false;
  allow.add(join(gitdir, rel));
  return true;
}

/**
 * The literal rules for what the index (`linux-quarantine.ts`) holds under a command's roots,
 * each path existing: a `.git` directory is bound onto itself with its gitdirs and `HEAD` carriers
 * ({@link protectGitdir}); everything else (a `.git` file, a `HEAD` outside git's places, a
 * `commondir`, a gitdir internal, a protected name at any depth) is denied, so it is never written,
 * moved or removed.
 */
export function linuxIndexRules(matches: readonly string[], folded: boolean): LinuxGitRules {
  const allowWrite = new Set<string>();
  const denyWrite = new Set<string>();
  for (const path of matches) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    let dir = false;
    try {
      const info = lstatSync(path);
      dir = info.isDirectory();
    } catch {
      continue;
    }
    if ((folded ? name.toLowerCase() : name) === ".git" && dir)
      protectGitdir(path, allowWrite, denyWrite, 0);
    else denyWrite.add(path);
  }
  return { allowWrite: [...allowWrite], denyWrite: [...denyWrite] };
}

/**
 * `denyWrite` for bubblewrap: what exists, and the absent paths among `keepAbsent` (the fixed home
 * locations, which a command in free mode must not create). For any other absent path the runtime
 * would make a placeholder inside the write root, an empty file or directory in the person's
 * project for as long as commands run; creating such a name is moved aside by the quarantine
 * instead. Patterns stay (the runtime drops them on Linux), except `<dir>/**`, which it takes as
 * the literal `<dir>`.
 */
export function linuxDenyWrite<T extends string | { path: string }>(
  list: readonly T[],
  keepAbsent: readonly string[],
): T[] {
  const kept = (path: string) => keepAbsent.some((k) => path === k || path.startsWith(`${k}/`));
  return list.filter((entry) => {
    const path = (typeof entry === "string" ? entry : entry.path).replace(/\/\*\*$/, "");
    if (/[*?[]/.test(path)) return true;
    return exists(path) || (kept(path) && !path.endsWith("/commondir"));
  });
}

/**
 * `denyWrite` for a device service on bubblewrap: a deny of a directory that holds one of the
 * service's own write roots (this program's state directory) is dropped when that directory lies
 * in no other writable place. bubblewrap's read-only bind of it would cover the service's writable
 * bind beneath; and outside the service's roots nothing under it is writable anyway.
 */
export function linuxServiceDenyWrite<T extends string | { path: string }>(
  list: readonly T[],
  serviceRoots: readonly string[],
  writable: readonly string[],
): T[] {
  const under = (p: string, d: string) => p.startsWith(`${d}/`);
  return list.filter((entry) => {
    const d = (typeof entry === "string" ? entry : entry.path).replace(/\/\*\*$/, "");
    if (!serviceRoots.some((r) => under(r, d))) return true;
    return writable.some((w) => !serviceRoots.includes(w) && (w === d || under(d, w)));
  });
}

/**
 * The placeholders sandboxed Linux commands of this process made (the runtime makes an empty file
 * or directory for each absent write-denied path, so bubblewrap can bind on it), removed once no
 * sandboxed command runs. Each command runs in a worker process of its own, so the runtime's own
 * cleanup (per process) would remove placeholders another command still has its denies mounted
 * on, lifting them: the worker hands them to this registry instead (the runtime patch's
 * `handOffLinuxMountPoints` / `takeLinuxMountPoints`). Process-wide state is right here: this
 * program is one process per machine user, and every sandboxed command is its child.
 */
export class LinuxPlaceholders {
  private running = 0;
  private readonly paths = new Set<string>();

  /** A sandboxed command is about to be wrapped. */
  begin(): void {
    this.running++;
  }

  /** The placeholders its wrap made. */
  add(paths: readonly unknown[]): void {
    for (const p of paths) if (typeof p === "string" && p.startsWith("/")) this.paths.add(p);
  }

  /** The command and its worker ended; the last one out removes every placeholder. */
  end(): void {
    if (this.running > 0) this.running--;
    if (this.running > 0) return;
    // deepest first: a directory placeholder goes only once empty
    for (const p of [...this.paths].sort((a, b) => b.length - a.length)) {
      try {
        const info = lstatSync(p);
        if (info.isFile() && info.size === 0) unlinkSync(p);
        else if (info.isDirectory() && readdirSync(p).length === 0) rmdirSync(p);
      } catch {
        // gone already, or no longer ours as made: left alone
      }
    }
    this.paths.clear();
  }
}

export const linuxPlaceholders = new LinuxPlaceholders();
