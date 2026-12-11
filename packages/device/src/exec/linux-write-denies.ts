/**
 * The git protections of `runtimeConfig` (`gitWriteRules` on macOS) as bubblewrap can hold them.
 * bubblewrap binds paths and takes no patterns: sandbox-runtime drops the `**` write-deny globs on
 * Linux and `writeRegexRules` are Seatbelt only. So before each command the write roots are
 * walked and what exists is named literally:
 *
 * - every `.git` directory, and every gitdir under its `modules/` and `worktrees/`, is bound onto
 *   itself writable (an `allowWrite` entry inside a write root): a mount point cannot be renamed
 *   or removed, so a repository's `.git` is never moved away (to plant a hook and move it back),
 *   while git still writes beneath it; its internals that run or redirect code
 *   (`SANDBOX_GIT_DENIED_INTERNALS`) are denied (an absent `commondir` excepted, below);
 * - every existing directory under those that holds git's `HEAD` files (`logs`, `refs`,
 *   `refs/remotes/<remote>`, `sequencer`, `modules`, `worktrees` and the gitdirs under them) is
 *   bound onto itself the same way: never moved out of `.git` to make a lookalike repository;
 * - a `.git` file (a linked worktree's or submodule's `gitdir:` pointer) is denied: never
 *   rewritten or moved;
 * - a write root without a `.git`, and inside no repository, gets its `.git` denied: no repository
 *   is made there, no prepared directory moved in under the name (the runtime holds the place
 *   with an empty file, which inside a parent repository would break git there);
 * - an existing bare repository (or lookalike) in the walk, a directory with `HEAD`, `objects/`
 *   and `refs/`, gets its `HEAD` and internals denied.
 *
 * What bubblewrap cannot express (Seatbelt's patterns can): a name created during the command
 * where nothing existed at its start: a `.git` below the write root's top level (a fresh
 * `sub/.git` directory or gitdir file) or at a top level inside a parent repository, a new `HEAD`
 * beside new `objects/` and `refs/`, a new `HEAD` inside `.git`, an absent `.git/commondir` (git
 * fails on the placeholder's empty file); and anything below the walk's depth or past its
 * directory bound (reported). The proposed closing mechanism is the trusted process's check after each command
 * (see the Task 5 report).
 */

import { type Dirent, existsSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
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

/**
 * The code-running internals of a gitdir, denied; an absent one gets the runtime's placeholder
 * (an empty read-only file for as long as the command runs), which git reads like the absent
 * file. Except an absent `commondir`: git fails on an empty one, so it is left out (a residual).
 */
function denyInternals(gitdir: string, deny: Set<string>): void {
  for (const internal of SANDBOX_GIT_DENIED_INTERNALS)
    if (internal !== "commondir" || existsSync(join(gitdir, internal)))
      deny.add(join(gitdir, internal));
}

/** Whether a directory above `root` holds a `.git` (git run in `root` would find that one). */
function insideRepository(root: string): boolean {
  for (let dir = dirname(root); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
    if (dir === dirname(dir)) return false;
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
    let hasGit = false;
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
          if (dir === root) hasGit = true;
          if (e.isDirectory()) protectGitdir(path, allowWrite, denyWrite, 0);
          else denyWrite.add(path);
          continue;
        }
        if (e.isDirectory() && !SKIP.has(e.name) && level < depth)
          queue.push({ dir: path, level: level + 1 });
      }
    }
    if (!hasGit && !insideRepository(root)) denyWrite.add(join(root, ".git"));
  }
  return {
    allowWrite: [...allowWrite],
    denyWrite: [...denyWrite],
    ...(truncated ? { truncated } : {}),
  };
}

/**
 * `denyWrite` for bubblewrap: an absent `commondir` left out, whoever listed it (`runtimeConfig`
 * names `<root>/.git/commondir` and `<root>/.git/commondir/**` for every write root): the runtime would hold its place with an
 * empty file, and git fails on an empty `commondir`, so git would fail in every repository that
 * is a write root.
 */
export function linuxDenyWrite<T extends string | { path: string }>(list: readonly T[]): T[] {
  return list.filter((entry) => {
    // `<dir>/**` is taken as the literal `<dir>` by the runtime
    const path = (typeof entry === "string" ? entry : entry.path).replace(/\/\*\*$/, "");
    return !(path.endsWith("/commondir") && !/[*?[]/.test(path) && !existsSync(path));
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
