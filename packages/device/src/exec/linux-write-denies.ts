/**
 * The git protections of `runtimeConfig` (`gitWriteRules` on macOS) as bubblewrap can hold them.
 * bubblewrap binds paths and takes no patterns: sandbox-runtime drops the `**` write-deny globs on
 * Linux and `writeRegexRules` are Seatbelt only. So before each command the write roots are
 * walked and what exists is named literally:
 *
 * - every `.git` directory, and every gitdir under its `modules/` and `worktrees/`, is bound onto
 *   itself writable (an `allowWrite` entry inside a write root): a mount point cannot be renamed
 *   or removed, so a repository's `.git` is never moved away (to plant a hook and move it back),
 *   while git still writes beneath it; its existing internals that run or redirect code
 *   (`SANDBOX_GIT_DENIED_INTERNALS`) are denied;
 * - every existing directory under those that holds git's `HEAD` files (`logs`, `refs`,
 *   `refs/remotes/<remote>`, `sequencer`, `modules`, `worktrees` and the gitdirs under them) is
 *   bound onto itself the same way: never moved out of `.git` by rename(2);
 * - a `.git` file (a linked worktree's or submodule's `gitdir:` pointer) is denied: never
 *   rewritten or moved;
 * - an existing bare repository (or lookalike) in the walk, a directory with `HEAD`, `objects/`
 *   and `refs/`, gets its `HEAD` and existing internals denied.
 *
 * What is created during the command where nothing existed at its start (a new `.git`, a `HEAD`
 * outside git's places, a `commondir`, an absent internal, a protected name) is not refused but
 * moved aside by the quarantine (`linux-quarantine.ts`). No placeholder is made inside a write
 * root ({@link linuxDenyWrite}).
 */

import { type Dirent, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { SANDBOX_GIT_DENIED_INTERNALS } from "@capybara-hq/plugin-sdk";

/** How deep below a write root `.git` entries are looked for. */
export const GIT_WALK_DEPTH = 6;
/** The most directories one walk reads; past it the rest is unprotected and reported. */
export const GIT_WALK_MAX_DIRS = 20_000;

/** Directories never walked into: dependency trees hold no repository the person works in. */
const SKIP = new Set(["node_modules", ".pnpm-store", ".cache"]);

export interface LinuxGitRules {
  allowWrite: string[];
  denyWrite: string[];
  /** Set when the walk stopped at its directory bound. */
  truncated?: string;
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

/** The literal rules for `roots` (absolute, existing write roots). */
export function linuxGitRules(
  roots: readonly string[],
  depth = GIT_WALK_DEPTH,
  maxDirs = GIT_WALK_MAX_DIRS,
): LinuxGitRules {
  const allowWrite = new Set<string>();
  const denyWrite = new Set<string>();
  let dirs = 0;
  let truncated: string | undefined;
  for (const root of roots) {
    const queue: { dir: string; level: number }[] = [{ dir: root, level: 0 }];
    while (queue.length > 0) {
      const { dir, level } = queue.shift() as { dir: string; level: number };
      if (++dirs > maxDirs) {
        truncated ??= dir;
        break;
      }
      const entries = list(dir);
      const names = new Set(entries.map((e) => e.name));
      if (names.has("HEAD") && names.has("objects") && names.has("refs")) {
        denyWrite.add(join(dir, "HEAD"));
        denyInternals(dir, denyWrite);
      }
      for (const e of entries) {
        const path = join(dir, e.name);
        if (e.name === ".git") {
          if (e.isDirectory()) protectGitdir(path, allowWrite, denyWrite, 0);
          else denyWrite.add(path);
          continue;
        }
        if (e.isDirectory() && !SKIP.has(e.name) && level < depth)
          queue.push({ dir: path, level: level + 1 });
      }
    }
  }
  return {
    allowWrite: [...allowWrite],
    denyWrite: [...denyWrite],
    ...(truncated ? { truncated } : {}),
  };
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
