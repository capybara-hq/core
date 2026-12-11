/**
 * The Linux quarantine of new git metadata and protected names (device model simplification,
 * phase 1; maintainer's decision on Task 5). bubblewrap binds paths and takes no patterns, so it
 * cannot refuse a name that did not exist when a command started (Seatbelt's `**` rules can). The
 * device watches every write root of a running sandboxed command instead (inotify through
 * `fs.watch`, one watch per directory, new directories followed) and, as soon as one of these
 * appears where it was not when the watch began, renames it aside to
 * `<name>.capybara-quarantine-<time>`:
 *
 * - a `.git` (file or directory) anywhere;
 * - a `HEAD` outside git's own places (`.git/HEAD`, `logs/HEAD`, `refs/remotes/<r>/HEAD` and its
 *   `logs/` twin, in `.git` and in the gitdirs under `.git/modules` and `.git/worktrees`);
 * - a `commondir` anywhere;
 * - a code-running internal of a gitdir (`SANDBOX_GIT_DENIED_INTERNALS`: `config`, `hooks`, …,
 *   inside a directory holding a `HEAD`) that did not exist;
 * - a path under a name the sandbox protects in any directory (`SANDBOX_MANDATORY_WRITE_DENIES`:
 *   `.envrc`, `.vscode`, `lefthook.yml`, `.bashrc`, …; any case), the set the write-deny globs
 *   cover on macOS.
 *
 * What existed when the watch began is left alone (bubblewrap's literal denies hold it). A sweep
 * of every root runs after each command (before its result is returned) and every
 * {@link SWEEP_MS} while a command runs: the backstop for an event the watcher lost (Node's
 * watcher does not surface the kernel's queue overflow) and for directories past the watch
 * bound. Renames go through the parent directory opened without following a link, checked to be
 * the expected directory inside the root, so a swapped link never moves anything elsewhere.
 *
 * The remaining window: between the creation and the rename, the kernel's event delivery to this
 * process plus one `lstat` and one `rename`, typically a few milliseconds; for a path the watcher
 * missed, until the next sweep (at most {@link SWEEP_MS}, or the command's end). A program outside
 * the sandbox that opens the path inside that window (an editor's git integration reacting to the
 * same file event) sees it.
 */

import {
  closeSync,
  constants,
  type Dirent,
  type FSWatcher,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  watch,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  EXEC_NETWORK_REPORT_MAX,
  SANDBOX_GIT_DENIED_INTERNALS,
  SANDBOX_MANDATORY_WRITE_DENIES,
} from "@capybara-hq/plugin-sdk";
import { GIT_WALK_DEPTH, GIT_WALK_MAX_DIRS } from "./linux-write-denies.js";

/** How often a root is swept while a command runs on it. */
export const SWEEP_MS = 2000;
/** The most directories watched at once (inotify watches are a per-user kernel limit). */
export const MAX_WATCHES = 8000;
/** The suffix of a quarantined name. */
export const QUARANTINE_MARK = ".capybara-quarantine-";

const SKIP = new Set(["node_modules", ".pnpm-store", ".cache"]);
const GIT_OWN_HEAD =
  /(^|\/)\.git(\/(modules|worktrees)\/.+)?\/(HEAD|logs\/HEAD|refs\/remotes\/[^/]+\/HEAD|logs\/refs\/remotes\/[^/]+\/HEAD)$/;
const PROTECTED = SANDBOX_MANDATORY_WRITE_DENIES.map((entry) => entry.map((n) => n.toLowerCase()));

const isFileOrDir = (path: string) => {
  try {
    const info = lstatSync(path);
    return info.isFile() || info.isDirectory() || info.isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Whether `path` (inside `root`) is a name the quarantine moves aside when it is new: see the module
 * comment. Pure apart from one `lstat` (whether an internal's directory is a gitdir).
 */
export function quarantinable(root: string, path: string): boolean {
  const rel = relative(root, path);
  if (!rel || rel.startsWith("..")) return false;
  const parts = rel.split(sep);
  const name = parts[parts.length - 1] as string;
  if (name.includes(QUARANTINE_MARK)) return false;
  if (name === ".git" || name === "commondir") return true;
  if (name === "HEAD") return !GIT_OWN_HEAD.test(parts.join("/"));
  const lower = parts.map((p) => p.toLowerCase());
  for (const entry of PROTECTED) {
    if (entry.length > lower.length) continue;
    if (entry.every((n, i) => lower[lower.length - entry.length + i] === n)) return true;
  }
  for (const internal of SANDBOX_GIT_DENIED_INTERNALS) {
    const segs = internal.split("/");
    if (segs.length >= parts.length) continue;
    if (!segs.every((n, i) => parts[parts.length - segs.length + i] === n)) continue;
    const gitdir = join(root, ...parts.slice(0, parts.length - segs.length));
    if (isFileOrDir(join(gitdir, "HEAD"))) return true;
  }
  return false;
}

interface RootWatch {
  root: string;
  real: string;
  leases: number;
  /** Quarantinable paths that existed when the watch began. */
  known: Set<string>;
  watchers: Map<string, FSWatcher>;
}

/** One command's hold on the watch of its write roots. */
export interface QuarantineLease {
  /** What was moved aside on its roots while it held them (at most the report bound). */
  readonly quarantined: string[];
  /** Sweeps its roots once more, then lets go of them. */
  end(): void;
}

/**
 * The process-wide watch of the write roots of running sandboxed commands (one per machine user
 * and process, like the commands themselves): {@link begin} when a command is about to be wrapped,
 * the lease's `end` once it ended.
 */
export class LinuxQuarantine {
  private readonly roots = new Map<string, RootWatch>();
  private readonly leases = new Set<{
    roots: readonly string[];
    exempt: readonly string[];
    quarantined: string[];
    onQuarantine?: (path: string, moved: string) => void;
  }>();
  private watchCount = 0;
  private sweeper: NodeJS.Timeout | undefined;

  /**
   * Starts watching `roots` (absolute, existing) for one command. `exempt`: paths denied through
   * the runtime's placeholders (the fixed home locations in free mode), never moved aside: the
   * placeholder itself appears as a new file when the command starts.
   */
  begin(
    roots: readonly string[],
    onQuarantine?: (path: string, moved: string) => void,
    exempt: readonly string[] = [],
  ): QuarantineLease {
    const lease = {
      roots: [...roots],
      exempt: [...exempt],
      quarantined: [] as string[],
      ...(onQuarantine ? { onQuarantine } : {}),
    };
    this.leases.add(lease);
    for (const root of lease.roots) {
      let w = this.roots.get(root);
      if (!w) {
        let real: string;
        try {
          real = realpathSync(root);
        } catch {
          continue;
        }
        w = { root, real, leases: 0, known: new Set(), watchers: new Map() };
        this.roots.set(root, w);
        this.walk(w, true);
      }
      w.leases++;
    }
    this.sweeper ??= setInterval(() => {
      for (const w of this.roots.values()) this.walk(w, false);
    }, SWEEP_MS);
    this.sweeper.unref();
    let ended = false;
    return {
      quarantined: lease.quarantined,
      end: () => {
        if (ended) return;
        ended = true;
        for (const root of lease.roots) {
          const w = this.roots.get(root);
          if (!w) continue;
          this.walk(w, false);
          if (--w.leases === 0) this.drop(w);
        }
        this.leases.delete(lease);
        if (this.roots.size === 0) {
          clearInterval(this.sweeper);
          this.sweeper = undefined;
        }
      },
    };
  }

  /** The directories watched now (a test seam). */
  watched(): number {
    return this.watchCount;
  }

  private drop(w: RootWatch) {
    for (const watcher of w.watchers.values()) watcher.close();
    this.watchCount -= w.watchers.size;
    w.watchers.clear();
    this.roots.delete(w.root);
  }

  /**
   * Walks the root (bounded): the first walk records what exists as known; later walks move aside
   * what is quarantinable and unknown. Every directory walked is watched (up to the bound).
   */
  private walk(w: RootWatch, first: boolean) {
    let dirs = 0;
    const queue: { dir: string; level: number }[] = [{ dir: w.root, level: 0 }];
    while (queue.length > 0) {
      const { dir, level } = queue.shift() as { dir: string; level: number };
      if (++dirs > GIT_WALK_MAX_DIRS) break;
      this.watchDir(w, dir);
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const path = join(dir, e.name);
        if (quarantinable(w.root, path)) {
          if (first) w.known.add(path);
          else if (!w.known.has(path)) {
            this.quarantine(w, path);
            continue;
          }
        }
        if (e.isDirectory() && !SKIP.has(e.name) && level < GIT_WALK_DEPTH)
          queue.push({ dir: path, level: level + 1 });
      }
    }
  }

  private watchDir(w: RootWatch, dir: string) {
    if (w.watchers.has(dir) || this.watchCount >= MAX_WATCHES) return;
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { persistent: false }, (_event, name) => {
        if (typeof name === "string" && name) this.onEvent(w, join(dir, name));
      });
    } catch {
      return;
    }
    watcher.on("error", () => {
      watcher.close();
      if (w.watchers.delete(dir)) this.watchCount--;
    });
    w.watchers.set(dir, watcher);
    this.watchCount++;
  }

  private onEvent(w: RootWatch, path: string) {
    if (!this.roots.has(w.root)) return;
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(path);
    } catch {
      const watcher = w.watchers.get(path);
      if (watcher) {
        watcher.close();
        w.watchers.delete(path);
        this.watchCount--;
      }
      return;
    }
    if (quarantinable(w.root, path) && !w.known.has(path)) {
      this.quarantine(w, path);
      return;
    }
    // a new directory: watched, and what it already holds checked (it may have been filled before
    // the watch began, or moved in whole)
    if (info.isDirectory() && !w.watchers.has(path) && !SKIP.has(basename(path))) {
      const depth = relative(w.root, path).split(sep).length;
      if (depth <= GIT_WALK_DEPTH) this.walkFrom(w, path, depth);
    }
  }

  private walkFrom(w: RootWatch, top: string, depth: number) {
    const queue: { dir: string; level: number }[] = [{ dir: top, level: depth }];
    let dirs = 0;
    while (queue.length > 0) {
      const { dir, level } = queue.shift() as { dir: string; level: number };
      if (++dirs > GIT_WALK_MAX_DIRS) break;
      this.watchDir(w, dir);
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const path = join(dir, e.name);
        if (quarantinable(w.root, path) && !w.known.has(path)) {
          this.quarantine(w, path);
          continue;
        }
        if (e.isDirectory() && !SKIP.has(e.name) && level < GIT_WALK_DEPTH)
          queue.push({ dir: path, level: level + 1 });
      }
    }
  }

  /**
   * Renames `path` aside inside its own directory, reached through a descriptor opened without
   * following a link and checked to be that directory inside the root.
   */
  private quarantine(w: RootWatch, path: string) {
    for (const lease of this.leases)
      if (lease.exempt.some((e) => path === e || path.startsWith(`${e}/`))) return;
    const parent = dirname(path);
    const name = basename(path);
    let fd: number | undefined;
    try {
      fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const real = readlinkSync(`/proc/self/fd/${fd}`);
      const expected = join(w.real, relative(w.root, parent));
      if (real !== expected) return;
      const moved = `${name}${QUARANTINE_MARK}${Date.now()}`;
      renameSync(`/proc/self/fd/${fd}/${name}`, `/proc/self/fd/${fd}/${moved}`);
      for (const lease of this.leases) {
        if (!lease.roots.some((r) => path === r || path.startsWith(`${r}/`))) continue;
        if (lease.quarantined.length < EXEC_NETWORK_REPORT_MAX) lease.quarantined.push(path);
        lease.onQuarantine?.(path, join(parent, moved));
      }
    } catch {
      // gone meanwhile, or no longer where it was: the next event or sweep looks again
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

export const linuxQuarantine = new LinuxQuarantine();
