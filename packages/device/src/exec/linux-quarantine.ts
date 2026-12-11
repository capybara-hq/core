/**
 * The Linux index and quarantine of git metadata and protected names (device model
 * simplification, phase 1; maintainer's decisions on Task 5). bubblewrap binds paths and takes no
 * patterns, so the device keeps, per write root, an index of what must be held:
 *
 * - every `.git` (file or directory), every `HEAD` outside git's own places and every `commondir`,
 *   at any depth, `node_modules` and the like included; inside a `.git` everything but `objects`;
 * - every code-running internal of a gitdir (`SANDBOX_GIT_DENIED_INTERNALS`, in a directory holding
 *   a `HEAD`);
 * - every path under a name the sandbox protects in any directory (`SANDBOX_MANDATORY_WRITE_DENIES`,
 *   matched on trailing components, in any case), except inside dependency trees (`node_modules`,
 *   `.pnpm-store`, `.cache`).
 *
 * Names are folded on a root whose file system ignores case (WSL2's drvfs, an ext4 casefold
 * directory): there `.GIT` is the repository too.
 *
 * Before a sandboxed command runs, the index must be complete: listing a root runs in the
 * background (asynchronous, a few directories at a time) and a command waits for it at most
 * {@link PROTECT_BUDGET_MS}; a root whose listing does not finish in time refuses the command
 * (fail closed) while the listing goes on, so a later command may run. Everything the index holds
 * that exists is denied literally (`linux-write-denies.ts`), so what is known is never written.
 *
 * The index stays current through inotify (`fs.watch`, one watch per directory, at most a quarter of
 * `fs.inotify.max_user_watches` for the whole process). A root whose every directory is watched is
 * live and needs no new listing; any other root is listed again before each command. While a
 * command runs on a root, a quarantinable path that was not in the index (created during the
 * command, by anyone), or a known one that changes without being denied, is renamed aside to
 * `<name>.capybara-quarantine-<time>`. An asynchronous sweep runs every {@link SWEEP_MS} while a
 * command runs and once after each command (bounded by the same budget; a sweep that does not finish
 * is reported in the exec result as `quarantineIncomplete`): the backstop for an event the watcher
 * lost (Node does not surface the kernel's queue overflow) and for directories past the watch
 * bound. Renames go through the parent directory opened without following a link, checked to be the
 * expected directory inside the root.
 *
 * The remaining window: in a watched directory, the kernel's event delivery to this process plus
 * one `lstat` and one `rename` (milliseconds unless the event loop is busy); for a lost event or an
 * unwatched directory, until the next sweep (at most {@link SWEEP_MS} plus its run time) or the
 * command's end. A program outside the sandbox that opens the path inside that window sees it.
 */

import {
  closeSync,
  constants,
  type Dirent,
  type FSWatcher,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  watch,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  EXEC_NETWORK_REPORT_MAX,
  SANDBOX_GIT_DENIED_INTERNALS,
  SANDBOX_MANDATORY_WRITE_DENIES,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";

/** The longest a command waits for its roots' index, and a post-command sweep may take. */
export const PROTECT_BUDGET_MS = 3000;
/** How often a root is swept while a command runs on it. */
export const SWEEP_MS = 2000;
/** The suffix of a quarantined name. */
export const QUARANTINE_MARK = ".capybara-quarantine-";
/** Directories read at once by a listing. */
const CONCURRENCY = 16;

/** Dependency trees: their protected names are not indexed (their git names are). */
const SKIP = new Set(["node_modules", ".pnpm-store", ".cache"]);
const GIT_OWN_HEAD =
  /(^|\/)\.git(\/(modules|worktrees)\/.+)?\/(HEAD|logs\/HEAD|refs\/remotes\/[^/]+\/HEAD|logs\/refs\/remotes\/[^/]+\/HEAD)$/;
const GIT_OWN_HEAD_FOLDED = new RegExp(GIT_OWN_HEAD.source, "i");
const PROTECTED = SANDBOX_MANDATORY_WRITE_DENIES.map((entry) => entry.map((n) => n.toLowerCase()));
const INTERNALS = SANDBOX_GIT_DENIED_INTERNALS.map((i) => i.split("/"));

/** The inotify watches this process may hold: a quarter of the per-user limit. */
export function watchCap(maxUserWatches: string | undefined): number {
  const n = Number.parseInt(maxUserWatches ?? "", 10);
  if (!Number.isFinite(n) || n <= 0) return 2048;
  return Math.max(64, Math.floor(n / 4));
}

const readMaxUserWatches = () => {
  try {
    return readFileSync("/proc/sys/fs/inotify/max_user_watches", "utf8").trim();
  } catch {
    return undefined;
  }
};

const isAny = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Whether `path` (inside `root`) is a name the index holds and the quarantine moves aside when it
 * is new: see the module comment. `folded`: the root's file system ignores case. Pure apart from
 * one `lstat` (whether an internal's directory is a gitdir).
 */
export function quarantinable(root: string, path: string, folded = false): boolean {
  const rel = relative(root, path);
  if (!rel || rel.startsWith("..")) return false;
  const parts = rel.split(sep);
  const name = parts[parts.length - 1] as string;
  if (name.includes(QUARANTINE_MARK)) return false;
  const f = (s: string) => (folded ? s.toLowerCase() : s);
  if (f(name) === ".git" || f(name) === "commondir") return true;
  if (f(name) === f("HEAD"))
    return !(folded ? GIT_OWN_HEAD_FOLDED : GIT_OWN_HEAD).test(parts.join("/"));
  const lower = parts.map((p) => p.toLowerCase());
  if (!lower.slice(0, -1).some((p) => SKIP.has(p)))
    for (const entry of PROTECTED) {
      if (entry.length > lower.length) continue;
      if (entry.every((n, i) => lower[lower.length - entry.length + i] === n)) return true;
    }
  for (const segs of INTERNALS) {
    if (segs.length >= parts.length) continue;
    if (!segs.every((n, i) => f(parts[parts.length - segs.length + i] as string) === f(n)))
      continue;
    if (isAny(join(root, ...parts.slice(0, parts.length - segs.length), "HEAD"))) return true;
  }
  return false;
}

/** Whether the directory `dir` is on a file system that ignores case (probed by lstat). */
function caseInsensitive(dir: string): boolean {
  const probe = (p: string) => {
    const name = basename(p);
    const swapped = name.replace(/[a-z]/gi, (c) =>
      c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
    );
    if (swapped === name) return undefined;
    try {
      const a = lstatSync(p);
      const b = lstatSync(join(dirname(p), swapped));
      return a.ino === b.ino && a.dev === b.dev;
    } catch {
      return false;
    }
  };
  const own = probe(dir);
  if (own !== undefined) return own;
  try {
    for (const e of readdirSyncSafe(dir)) {
      const r = probe(join(dir, e));
      if (r !== undefined) return r;
    }
  } catch {}
  return false;
}
function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** One listing of a root: what is quarantinable, and every directory read. */
interface Listing {
  matches: Set<string>;
  dirs: Set<string>;
}

/** Lists `top` (inside `root`) fully, a few directories at a time; `onDir` sees each directory. */
async function list(
  root: string,
  top: string,
  folded: boolean,
  onDir?: (dir: string) => void,
): Promise<Listing> {
  const matches = new Set<string>();
  const dirs = new Set<string>();
  const queue = [top];
  const worker = async () => {
    for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
      dirs.add(dir);
      onDir?.(dir);
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const path = join(dir, e.name);
        if (quarantinable(root, path, folded)) matches.add(path);
        // never into a link; inside a gitdir everything but its object store
        if (!e.isDirectory()) continue;
        const name = folded ? e.name.toLowerCase() : e.name;
        if (name === "objects" && /(^|\/)\.git(\/|$)/i.test(relative(root, dir))) continue;
        queue.push(path);
      }
    }
  };
  // workers pick up directories as the queue grows; run until all are idle with an empty queue
  for (;;) {
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    if (queue.length === 0) break;
  }
  return { matches, dirs };
}

interface RootIndex {
  root: string;
  real: string;
  folded: boolean;
  matches: Set<string>;
  watchers: Map<string, FSWatcher>;
  /** Every directory of the last complete listing is watched, and no watch failed since. */
  live: boolean;
  /** The listing running now, if any. */
  listing?: Promise<void> | undefined;
  /** Directories read by the listing running now. */
  progress: number;
  /** When the index was last complete. */
  completeAt?: number;
  leases: number;
}

interface Lease {
  roots: readonly string[];
  denied: Set<string>;
  exempt: readonly string[];
  quarantined: string[];
  incomplete: boolean;
  onQuarantine?: (path: string, moved: string) => void;
}

/** One command's hold on its roots. */
export interface QuarantineLease {
  /** What was moved aside on its roots while it held them (at most the report bound). */
  readonly quarantined: string[];
  /** Whether a sweep of its roots could not finish within the budget. */
  readonly incomplete: boolean;
  /** Sweeps its roots once more (within the budget), then lets go of them. */
  end(budgetMs?: number): Promise<void>;
}

/** What a command's protection needs from the index. */
export interface PreparedRoots {
  /** Every quarantinable path that exists under the roots now. */
  matches: string[];
  /** Whether each root folds names. */
  folded: boolean;
}

/**
 * The process-wide index and quarantine (one process per machine user, like the sandboxed
 * commands, which are its children): {@link prepare} before a command's wrap, {@link begin} once
 * its denies are known, the lease's `end` once it ended.
 */
export class LinuxQuarantine {
  private readonly roots = new Map<string, RootIndex>();
  private readonly leases = new Set<Lease>();
  private watchCount = 0;
  private sweeper: NodeJS.Timeout | undefined;
  private sweeping = false;
  private readonly cap: number;

  constructor(
    private readonly budgetMs = PROTECT_BUDGET_MS,
    cap = watchCap(readMaxUserWatches()),
  ) {
    this.cap = cap;
  }

  /** The directories watched now (a test seam). */
  watched(): number {
    return this.watchCount;
  }

  /**
   * The index of `roots`, complete. A root that is not live is listed again; a listing that does
   * not finish within the budget refuses the command (it goes on in the background).
   */
  async prepare(roots: readonly string[], budgetMs = this.budgetMs): Promise<PreparedRoots> {
    const matches: string[] = [];
    let folded = false;
    for (const root of roots) {
      const ix = this.indexOf(root);
      if (!ix) continue;
      if (!ix.live) {
        ix.listing ??= this.relist(ix);
        const finished = await Promise.race([
          ix.listing.then(() => true),
          new Promise<boolean>((r) => setTimeout(() => r(false), budgetMs).unref()),
        ]);
        if (!finished)
          throw new SandboxScopeDeniedError(
            `This project is too large for the Linux sandbox to protect: listing the git metadata and protected files under ${root} took longer than ${Math.ceil(budgetMs / 1000)} s (${ix.progress} directories so far). The listing continues in the background, so a later command may run; otherwise run the command outside the sandbox or in a smaller directory.`,
          );
      }
      folded ||= ix.folded;
      matches.push(...[...ix.matches].filter(isAny));
    }
    return { matches, folded };
  }

  /** Starts the quarantine of `roots` for one command whose literal denies are `denied`. */
  begin(
    roots: readonly string[],
    denied: readonly string[],
    onQuarantine?: (path: string, moved: string) => void,
    exempt: readonly string[] = [],
  ): QuarantineLease {
    const lease: Lease = {
      roots: roots.filter((r) => this.roots.has(r)),
      denied: new Set(denied.map((d) => d.replace(/\/\*\*$/, ""))),
      exempt: [...exempt],
      quarantined: [],
      incomplete: false,
      ...(onQuarantine ? { onQuarantine } : {}),
    };
    this.leases.add(lease);
    for (const r of lease.roots) (this.roots.get(r) as RootIndex).leases++;
    this.sweeper ??= setInterval(() => void this.sweepAll(), SWEEP_MS);
    this.sweeper.unref();
    let ended = false;
    return {
      quarantined: lease.quarantined,
      get incomplete() {
        return lease.incomplete;
      },
      end: async (budgetMs = this.budgetMs) => {
        if (ended) return;
        ended = true;
        for (const r of lease.roots) {
          const ix = this.roots.get(r);
          if (!ix) continue;
          if (!(await this.sweep(ix, budgetMs))) lease.incomplete = true;
          ix.leases--;
        }
        this.leases.delete(lease);
        if (this.leases.size === 0) {
          clearInterval(this.sweeper);
          this.sweeper = undefined;
        }
      },
    };
  }

  private indexOf(root: string): RootIndex | undefined {
    let ix = this.roots.get(root);
    if (ix) return ix;
    let real: string;
    try {
      real = realpathSync(root);
    } catch {
      return undefined;
    }
    ix = {
      root,
      real,
      folded: caseInsensitive(real),
      matches: new Set(),
      watchers: new Map(),
      live: false,
      progress: 0,
      leases: 0,
    };
    this.roots.set(root, ix);
    return ix;
  }

  /** A full listing of the root, then the index replaced by it and every directory watched. */
  private async relist(ix: RootIndex): Promise<void> {
    try {
      ix.progress = 0;
      const fresh = await list(ix.root, ix.root, ix.folded, () => ix.progress++);
      ix.matches = fresh.matches;
      let all = true;
      for (const dir of fresh.dirs) if (!this.watchDir(ix, dir)) all = false;
      ix.live = all;
      ix.completeAt = Date.now();
    } finally {
      ix.listing = undefined;
    }
  }

  private sweepAll() {
    if (this.sweeping) return;
    this.sweeping = true;
    const busy = [...this.roots.values()].filter((ix) => ix.leases > 0);
    void Promise.all(busy.map((ix) => this.sweep(ix, Number.POSITIVE_INFINITY))).finally(() => {
      this.sweeping = false;
    });
  }

  /**
   * Lists the root again and moves aside what is quarantinable and was not in the index; returns
   * whether it finished within `budgetMs` (an unfinished sweep goes on and still acts).
   */
  private async sweep(ix: RootIndex, budgetMs: number): Promise<boolean> {
    const run = (async () => {
      const fresh = await list(ix.root, ix.root, ix.folded, (d) => this.watchDir(ix, d));
      for (const p of fresh.matches)
        if (!ix.matches.has(p) && !this.quarantine(ix, p)) ix.matches.add(p);
      // what is gone is no longer known (a name made there later is new)
      for (const p of ix.matches) if (!fresh.matches.has(p) && !isAny(p)) ix.matches.delete(p);
    })();
    if (!Number.isFinite(budgetMs)) {
      await run;
      return true;
    }
    return Promise.race([
      run.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), budgetMs).unref()),
    ]);
  }

  /** Watches `dir`; false when the process's watch bound is reached or the watch failed. */
  private watchDir(ix: RootIndex, dir: string): boolean {
    if (ix.watchers.has(dir)) return true;
    if (this.watchCount >= this.cap) return false;
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { persistent: false }, (event, name) => {
        if (typeof name === "string" && name) this.onEvent(ix, join(dir, name), event);
      });
    } catch {
      return false;
    }
    watcher.on("error", () => {
      watcher.close();
      if (ix.watchers.delete(dir)) this.watchCount--;
      ix.live = false;
    });
    ix.watchers.set(dir, watcher);
    this.watchCount++;
    return true;
  }

  private onEvent(ix: RootIndex, path: string, event: string) {
    const known = ix.matches.has(path);
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(path);
    } catch {
      ix.matches.delete(path);
      const watcher = ix.watchers.get(path);
      if (watcher) {
        watcher.close();
        ix.watchers.delete(path);
        this.watchCount--;
      }
      return;
    }
    const active = ix.leases > 0;
    if (quarantinable(ix.root, path, ix.folded)) {
      if (!known) {
        // new: moved aside while a command runs, otherwise known from now on
        if (!active || !this.quarantine(ix, path)) ix.matches.add(path);
        return;
      }
      // known and changed: safe only when every running command has it denied
      if (active && event === "change" && !this.deniedByAll(ix, path)) this.quarantine(ix, path);
      return;
    }
    if (info.isDirectory() && !info.isSymbolicLink() && !ix.watchers.has(path))
      void this.addTree(ix, path);
  }

  /** A directory that appeared: listed and watched, what it already holds checked. */
  private async addTree(ix: RootIndex, top: string) {
    const fresh = await list(ix.root, top, ix.folded, (d) => {
      if (!this.watchDir(ix, d)) ix.live = false;
    });
    const active = ix.leases > 0;
    for (const p of fresh.matches)
      if (!ix.matches.has(p) && !(active && this.quarantine(ix, p))) ix.matches.add(p);
  }

  private deniedByAll(ix: RootIndex, path: string): boolean {
    for (const lease of this.leases)
      if (lease.roots.includes(ix.root) && !lease.denied.has(path)) return false;
    return true;
  }

  /**
   * Renames `path` aside inside its own directory, reached through a descriptor opened without
   * following a link and checked to be that directory inside the root. True when moved.
   */
  private quarantine(ix: RootIndex, path: string): boolean {
    for (const lease of this.leases)
      if (lease.exempt.some((e) => path === e || path.startsWith(`${e}/`))) return false;
    const parent = dirname(path);
    const name = basename(path);
    let fd: number | undefined;
    try {
      fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const real = readlinkSync(`/proc/self/fd/${fd}`);
      if (real !== join(ix.real, relative(ix.root, parent))) return false;
      const moved = `${name}${QUARANTINE_MARK}${Date.now()}`;
      renameSync(`/proc/self/fd/${fd}/${name}`, `/proc/self/fd/${fd}/${moved}`);
      ix.matches.delete(path);
      for (const lease of this.leases) {
        if (!lease.roots.some((r) => path === r || path.startsWith(`${r}/`))) continue;
        if (lease.quarantined.length < EXEC_NETWORK_REPORT_MAX) lease.quarantined.push(path);
        lease.onQuarantine?.(path, join(parent, moved));
      }
      return true;
    } catch {
      // gone meanwhile, or no longer where it was: the next event or sweep looks again
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

export const linuxQuarantine = new LinuxQuarantine();
