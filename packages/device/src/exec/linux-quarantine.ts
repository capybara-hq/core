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
 * (fail closed; the listing goes on, so a first listing that finishes lets a later command run).
 * Everything the index holds
 * that exists is denied literally (`linux-write-denies.ts`), so what is known is never written.
 *
 * The index stays current through inotify (`fs.watch`, one watch per directory, at most a quarter of
 * `fs.inotify.max_user_watches` for the whole process). A root whose every directory is watched is
 * live: it is listed only once, and a command's end only waits for the watcher's last events. A
 * root that is not live (past the watch bound, or after a watch failed) is listed again before each
 * command, swept every {@link SWEEP_MS} while commands run (never two sweeps at once; a newer one
 * supersedes the older) and once after each command, within the same budget (an unfinished sweep is
 * reported in the exec result as `quarantineIncomplete`).
 *
 * While a command runs on a root (its end waits briefly for events already queued), a
 * quarantinable path that was not in the index (made by anyone) or a known one that is written or
 * replaced without being denied is renamed aside to `<name>.capybara-quarantine-<time>`. The rename
 * reaches the directory from the root one component at a time through descriptors opened without
 * following a link, and gives a directory a command made read-only or unreadable its owner's rights
 * back first. A path that cannot be moved aside never becomes known: the root fails closed, and no
 * sandboxed command runs there until the path is gone. Outside commands a new quarantinable path is
 * the person's (`git init`), indexed with what it holds.
 *
 * The remaining window: in a watched directory, the kernel's event delivery to this process plus
 * one `lstat` and one `rename` (milliseconds unless the event loop is busy); on a root that is not
 * live, until the next sweep (at most {@link SWEEP_MS} plus its run time) or the command's end. A
 * lost event on a live root (the kernel's queue overflowed, which Node does not report) is not
 * recovered. A program outside the sandbox that opens the path inside that window sees it.
 */

import {
  chmodSync,
  closeSync,
  constants,
  type Dirent,
  type FSWatcher,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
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
  shouldStop?: () => boolean,
  /** Gives the owner read and search rights back on an unreadable directory; true when done. */
  restore?: (dir: string) => boolean,
): Promise<Listing> {
  const matches = new Set<string>();
  const dirs = new Set<string>();
  const queue = [top];
  const worker = async () => {
    for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
      if (shouldStop?.()) {
        queue.length = 0;
        return;
      }
      dirs.add(dir);
      // watched before it is read: what appears in between is an event, never missed
      onDir?.(dir);
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EACCES" || !restore?.(dir)) continue;
        // its rights given back: watchable now, then read
        onDir?.(dir);
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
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
  /** A listing found more directories than the watch bound allows: the root cannot be live. */
  capMissed: boolean;
  /** The listing running now, if any. */
  listing?: Promise<void> | undefined;
  /** Directories read by the listing running now. */
  progress: number;
  leases: number;
  /** Directories being indexed now (they appeared): a command waits for them. */
  pending: Set<Promise<void>>;
  /** The newest sweep; an older one stops at its next directory. */
  sweepGen: number;
  sweepRunning?: Promise<boolean> | undefined;
  sweeper?: NodeJS.Timeout | undefined;
  /** A path the quarantine could not move aside: no sandboxed command runs here until it is gone. */
  failed?: { path: string; reason: string } | undefined;
}

interface Lease {
  roots: readonly string[];
  denied: Set<string>;
  exempt: readonly string[];
  quarantined: string[];
  incomplete: boolean;
  onQuarantine?: (path: string, moved: string) => void;
  onFailure?: (text: string) => void;
}

/** One command's hold on its roots. */
export interface QuarantineLease {
  /** What was moved aside on its roots while it held them (at most the report bound). */
  readonly quarantined: string[];
  /** Whether the check of its roots could not finish, or failed closed. */
  readonly incomplete: boolean;
  /** Settles its roots (the watcher's last events; a sweep when a root is not live), then lets go. */
  end(budgetMs?: number): Promise<void>;
}

/** What a command's protection needs from the index. */
export interface PreparedRoots {
  /** Every quarantinable path that exists under the roots now. */
  matches: string[];
  /** Whether each root folds names. */
  folded: boolean;
}

/** How long the end of a command waits for inotify events already queued. */
const SETTLE_MS = 30;

type Outcome = "moved" | "gone" | "exempt" | { failed: string };

/** open(2)'s O_PATH (x86-64 and arm64); `node:fs` does not name it. */
const O_PATH = 0o10000000;

const code = (e: unknown) => (e as NodeJS.ErrnoException).code ?? String(e);

/**
 * The process-wide index and quarantine (one process per machine user, like the sandboxed
 * commands, which are its children): {@link prepare} before a command's wrap, {@link begin} once
 * its denies are known, the lease's `end` once it ended.
 */
export class LinuxQuarantine {
  private readonly roots = new Map<string, RootIndex>();
  private readonly leases = new Set<Lease>();
  private watchCount = 0;
  private readonly cap: number;
  private readonly rename: (from: string, to: string) => void;

  constructor(
    private readonly budgetMs = PROTECT_BUDGET_MS,
    cap = watchCap(readMaxUserWatches()),
    /** A test seam: the rename the quarantine uses. */
    rename: (from: string, to: string) => void = renameSync,
  ) {
    this.cap = cap;
    this.rename = rename;
  }

  /** The directories watched now (a test seam). */
  watched(): number {
    return this.watchCount;
  }

  /** Whether `root` is live (a test seam). */
  isLive(root: string): boolean {
    return this.roots.get(root)?.live === true;
  }

  /**
   * The index of `roots`, complete. A root that is not live is listed again; a listing that does
   * not finish within the budget refuses the command (it goes on in the background). A root that
   * failed closed refuses until the path that could not be moved aside is gone.
   */
  async prepare(roots: readonly string[], budgetMs = this.budgetMs): Promise<PreparedRoots> {
    const matches: string[] = [];
    let folded = false;
    for (const root of roots) {
      const ix = this.indexOf(root);
      if (!ix) continue;
      if (ix.failed) {
        if (isAny(ix.failed.path)) throw new SandboxScopeDeniedError(failedText(ix));
        ix.failed = undefined;
        ix.live = false;
      }
      const ready = (async () => {
        while (ix.pending.size > 0) await Promise.all([...ix.pending]);
        if (!ix.live) {
          ix.listing ??= this.relist(ix);
          await ix.listing;
        }
      })();
      const finished = await Promise.race([
        ready.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), budgetMs).unref()),
      ]);
      if (!finished) throw new SandboxScopeDeniedError(this.slowText(ix, budgetMs));
      folded ||= ix.folded;
      matches.push(...[...ix.matches].filter(isAny));
    }
    return { matches, folded };
  }

  private slowText(ix: RootIndex, budgetMs: number): string {
    const s = Math.ceil(budgetMs / 1000);
    if (ix.capMissed || ix.progress > this.cap - this.watchCount)
      return `This project is too large for the Linux sandbox to protect: ${ix.root} has more directories than the sandbox can watch (${this.cap}), and listing its git metadata and protected files took longer than ${s} s. Open a smaller directory as the project, or approve a narrower directory for the conversation.`;
    return `The Linux sandbox is still listing the git metadata and protected files under ${ix.root} (${ix.progress} directories so far), which it does once for a large project. Run the command again in a moment; if this keeps happening, open a smaller directory as the project or approve a narrower directory for the conversation.`;
  }

  /**
   * Starts the quarantine of `roots` for one command; `denied`: what bubblewrap holds for it (its
   * literal denies and the repositories bound onto themselves), never moved aside when it changes.
   */
  begin(
    roots: readonly string[],
    denied: readonly string[],
    onQuarantine?: (path: string, moved: string) => void,
    exempt: readonly string[] = [],
    onFailure?: (text: string) => void,
  ): QuarantineLease {
    const lease: Lease = {
      roots: roots.filter((r) => this.roots.has(r)),
      denied: new Set(denied.map((d) => d.replace(/\/\*\*$/, ""))),
      exempt: [...exempt],
      quarantined: [],
      incomplete: false,
      ...(onQuarantine ? { onQuarantine } : {}),
      ...(onFailure ? { onFailure } : {}),
    };
    this.leases.add(lease);
    for (const r of lease.roots) {
      const ix = this.roots.get(r) as RootIndex;
      ix.leases++;
      // a root that is not live is swept periodically while commands run on it
      if (!ix.live && !ix.sweeper) {
        ix.sweeper = setInterval(() => {
          if (ix.live || ix.sweepRunning) return;
          ix.sweepRunning = this.sweep(ix, Number.POSITIVE_INFINITY).finally(() => {
            ix.sweepRunning = undefined;
          });
        }, SWEEP_MS);
        ix.sweeper.unref();
      }
    }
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
          // the watcher's events already queued for this command, and the trees being indexed
          // (within the budget: what is left goes on, and the result says so)
          const settled = (async () => {
            await new Promise((res) => setTimeout(res, SETTLE_MS));
            while (ix.pending.size > 0) await Promise.all([...ix.pending]);
          })();
          const inTime = await Promise.race([
            settled.then(() => true),
            new Promise<boolean>((res) => setTimeout(() => res(false), budgetMs).unref()),
          ]);
          if (!inTime) lease.incomplete = true;
          // a live root is complete from its events alone; any other root is listed once more
          else if (!ix.live && !(await this.sweep(ix, budgetMs))) lease.incomplete = true;
          if (ix.failed) lease.incomplete = true;
          if (--ix.leases === 0) {
            clearInterval(ix.sweeper);
            ix.sweeper = undefined;
          }
        }
        this.leases.delete(lease);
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
      capMissed: false,
      progress: 0,
      leases: 0,
      pending: new Set(),
      sweepGen: 0,
    };
    this.roots.set(root, ix);
    return ix;
  }

  private active(ix: RootIndex): boolean {
    return ix.leases > 0;
  }

  /** A full listing of the root, then the index replaced by it and every directory watched. */
  private async relist(ix: RootIndex): Promise<void> {
    try {
      ix.progress = 0;
      const unwatched = new Set<string>();
      let capped = false;
      const fresh = await list(
        ix.root,
        ix.root,
        ix.folded,
        (d) => {
          ix.progress++;
          const w = this.watchDir(ix, d);
          if (w === true) unwatched.delete(d);
          else {
            unwatched.add(d);
            if (w === "cap") capped = true;
          }
        },
        undefined,
        (d) => this.ownerAccess(ix, d),
      );
      ix.matches = fresh.matches;
      ix.live = unwatched.size === 0;
      ix.capMissed = capped;
    } finally {
      ix.listing = undefined;
    }
  }

  /**
   * Lists the root again (a newer sweep supersedes it) and handles what is quarantinable and was
   * not in the index; returns whether it finished within `budgetMs` (an unfinished sweep goes on).
   */
  private async sweep(ix: RootIndex, budgetMs: number): Promise<boolean> {
    const gen = ++ix.sweepGen;
    const run = (async () => {
      const fresh = await list(
        ix.root,
        ix.root,
        ix.folded,
        (d) => this.watchOrMiss(ix, d),
        () => gen !== ix.sweepGen,
        (d) => this.ownerAccess(ix, d),
      );
      if (gen !== ix.sweepGen) return;
      for (const p of fresh.matches) if (!ix.matches.has(p)) this.handleNew(ix, p, false);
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

  /** Watches `dir`; a directory left unwatched makes the root not live (listed again). */
  private watchOrMiss(ix: RootIndex, dir: string) {
    const w = this.watchDir(ix, dir);
    if (w === true) return;
    ix.live = false;
    if (w === "cap") ix.capMissed = true;
  }

  /** Watches `dir`; "cap" at the process's watch bound, "error" when the watch failed. */
  private watchDir(ix: RootIndex, dir: string): true | "cap" | "error" {
    if (ix.watchers.has(dir)) return true;
    if (this.watchCount >= this.cap) return "cap";
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { persistent: false }, (_event, name) => {
        if (typeof name === "string" && name) this.onEvent(ix, join(dir, name));
      });
    } catch {
      return "error";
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

  private onEvent(ix: RootIndex, path: string) {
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
    if (quarantinable(ix.root, path, ix.folded)) {
      if (!known) this.handleNew(ix, path, true);
      // known and written or replaced (a temporary file renamed over it): safe only when every
      // running command has it denied
      else if (this.active(ix) && !this.deniedByAll(ix, path)) this.act(ix, path);
      return;
    }
    if (info.isDirectory() && !info.isSymbolicLink() && !ix.watchers.has(path))
      this.addTree(ix, path);
  }

  /**
   * A quarantinable path that was not in the index: moved aside while a command runs (a failure
   * fails the root closed, and the path never becomes known); otherwise the person's, known from
   * now on, with what it holds when it is a directory (`git init`).
   */
  private handleNew(ix: RootIndex, path: string, indexTree: boolean) {
    if (this.active(ix)) {
      if (this.act(ix, path) !== "exempt") return;
    }
    ix.matches.add(path);
    if (indexTree) {
      try {
        if (lstatSync(path).isDirectory()) this.addTree(ix, path);
      } catch {}
    }
  }

  /** Quarantines `path`; a failure fails the root closed. */
  private act(ix: RootIndex, path: string): Outcome {
    const outcome = this.quarantine(ix, path);
    if (typeof outcome === "object") this.failClosed(ix, path, outcome.failed);
    return outcome;
  }

  private failClosed(ix: RootIndex, path: string, reason: string) {
    ix.failed ??= { path, reason };
    const text = failedText(ix);
    for (const lease of this.leases)
      if (lease.roots.includes(ix.root)) {
        lease.incomplete = true;
        lease.onFailure?.(text);
      }
  }

  /** A directory that appeared: listed and watched, what it holds handled (pending meanwhile). */
  private addTree(ix: RootIndex, top: string) {
    const job = (async () => {
      const fresh = await list(
        ix.root,
        top,
        ix.folded,
        (d) => this.watchOrMiss(ix, d),
        undefined,
        (d) => this.ownerAccess(ix, d),
      );
      for (const p of fresh.matches) if (!ix.matches.has(p)) this.handleNew(ix, p, false);
    })();
    ix.pending.add(job);
    void job.finally(() => ix.pending.delete(job));
  }

  private deniedByAll(ix: RootIndex, path: string): boolean {
    let any = false;
    for (const lease of this.leases)
      if (lease.roots.includes(ix.root)) {
        any = true;
        if (!lease.denied.has(path)) return false;
      }
    return any;
  }

  /**
   * Gives the owner read and search rights (u+rx) back on `dir` inside the root, which a command
   * made unreadable to hide what it holds. The directory is reached from the root one component at
   * a time without following a link, and changed through a descriptor of the entry itself (`O_PATH`
   * without following: a link swapped in is refused, never followed). True when done.
   */
  private ownerAccess(ix: RootIndex, dir: string): boolean {
    const rel = relative(ix.root, dir);
    if (!rel || rel.startsWith("..")) return false;
    const parts = rel.split(sep);
    const name = parts.pop() as string;
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const fds: number[] = [];
    try {
      let fd = openSync(ix.root, flags);
      fds.push(fd);
      if (readlinkSync(`/proc/self/fd/${fd}`) !== ix.real) return false;
      for (const part of parts) {
        const at = `/proc/self/fd/${fd}/${part}`;
        try {
          fd = openSync(at, flags);
        } catch (e) {
          if (code(e) !== "EACCES") throw e;
          fchmodSync(fd, (fstatSync(fd).mode & 0o7777) | 0o500);
          fd = openSync(at, flags);
        }
        fds.push(fd);
      }
      const entry = openSync(`/proc/self/fd/${fd}/${name}`, O_PATH | constants.O_NOFOLLOW);
      fds.push(entry);
      const info = statSync(`/proc/self/fd/${entry}`);
      if (!info.isDirectory()) return false;
      chmodSync(`/proc/self/fd/${entry}`, (info.mode & 0o7777) | 0o500);
      return true;
    } catch {
      return false;
    } finally {
      for (const fd of fds) closeSync(fd);
    }
  }

  /**
   * Renames `path` aside inside its own directory. The directory is reached from the root one
   * component at a time through descriptors opened without following a link (a component swapped
   * for a link is not followed: the path is gone from there); a directory on the way, or the
   * parent, that a command made unreadable or read-only gets its owner's rights back first (this
   * program runs as that owner).
   */
  private quarantine(ix: RootIndex, path: string): Outcome {
    for (const lease of this.leases)
      if (lease.exempt.some((e) => path === e || path.startsWith(`${e}/`))) return "exempt";
    const rel = relative(ix.root, path);
    if (!rel || rel.startsWith("..")) return "gone";
    const parts = rel.split(sep);
    const name = parts.pop() as string;
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const restore = (fd: number) => fchmodSync(fd, (fstatSync(fd).mode & 0o7777) | 0o700);
    let fd: number | undefined;
    try {
      fd = openSync(ix.root, flags);
      if (readlinkSync(`/proc/self/fd/${fd}`) !== ix.real)
        return { failed: `${ix.root} is no longer the directory it was` };
      for (const part of parts) {
        const at = `/proc/self/fd/${fd}/${part}`;
        let next: number;
        try {
          next = openSync(at, flags);
        } catch (e) {
          if (code(e) !== "EACCES") throw e;
          restore(fd);
          next = openSync(at, flags);
        }
        closeSync(fd);
        fd = next;
      }
      const moved = `${name}${QUARANTINE_MARK}${Date.now()}`;
      const from = `/proc/self/fd/${fd}/${name}`;
      const to = `/proc/self/fd/${fd}/${moved}`;
      try {
        this.rename(from, to);
      } catch (e) {
        if (code(e) !== "EACCES" && code(e) !== "EPERM") throw e;
        restore(fd);
        this.rename(from, to);
      }
      ix.matches.delete(path);
      for (const lease of this.leases) {
        if (!lease.roots.some((r) => path === r || path.startsWith(`${r}/`))) continue;
        if (lease.quarantined.length < EXEC_NETWORK_REPORT_MAX) lease.quarantined.push(path);
        lease.onQuarantine?.(path, join(dirname(path), moved));
      }
      return "moved";
    } catch (e) {
      // gone from there (removed, or a directory on the way swapped for a link): its new place,
      // if inside a watched root, is a new path there
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes(code(e))) return "gone";
      return { failed: code(e) };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

function failedText(ix: RootIndex): string {
  const f = ix.failed as { path: string; reason: string };
  return `The Linux sandbox could not move aside ${f.path} (${f.reason}), new git metadata or a protected name a sandboxed command may have made, so no sandboxed command runs under ${ix.root} until it is gone. Check it, then remove or rename it.`;
}

export const linuxQuarantine = new LinuxQuarantine();
