/**
 * Linux: a sandboxed command writes its own overlay, and the device merges into the machine only
 * what it has vetted (device model simplification design, §6.1 "Linux"). Nothing a command writes
 * reaches the machine before that, so a planted `.git`, hook or startup file is never visible to
 * the person's own tools, whatever the command does with modes, names or timing.
 *
 * - **Mounts.** For each write root, one upper, one work and one merged directory of the device's
 *   (under the connection's overlay directory, mode 0700, outside every write root). The device
 *   mounts the overlays itself ({@link OVERLAY_MOUNTER}): in a user and mount namespace of the
 *   command's own, created after the command joined the connection's network namespace and before
 *   bubblewrap runs; bubblewrap only binds each merged directory over its root. So bubblewrap
 *   needs no overlay support (0.9 works; `--overlay` came in 0.11). The mounts live only in that
 *   namespace: never on the host or another command, and gone when the command's last process
 *   ends. The command sees its own writes at once.
 * - **Merge.** When the command ends; for a background command also every
 *   {@link OVERLAY_MERGE_INTERVAL_MS} while it runs (never two merges at once) and once more when
 *   it stops. Only the upper directory is walked: files and links are copied, a whiteout (char
 *   0/0) is a removal, an opaque directory replaces the machine's, a new directory is made. An
 *   entry already merged and unchanged in the upper directory is skipped, so a merge costs what
 *   changed. A new directory gets the command's mode with the owner's rights kept (a later merge
 *   writes beneath it); an existing directory keeps the machine's mode.
 * - **Vetting.** Each operation is decided by the macOS rules ({@link WritePolicy}); a refused one
 *   is dropped (with what lies beneath it) and reported. A link into a `.git` or into the
 *   command's temporary directory or sandbox home is dropped too. A removal of a directory goes
 *   bottom up, entry by entry, as `rm -r` does under Seatbelt; a directory the rules keep stays
 *   (an empty one silently, as on macOS).
 * - **On the machine.** Every write runs in a block pinned to the checked parent directory
 *   (`pinned`, the file operations' primitive): temporary file, `O_NOFOLLOW`, rename. A parent
 *   that is no longer the real directory at its path (a link swapped in) refuses the entry.
 * - **Conflicts.** A path that changed on the machine after the command started (ctime after the
 *   start, or no longer what the last merge wrote) keeps the machine's version; the command's goes
 *   beside it as `<name>.capybara-conflict-<random>` (dropped when that name is protected), and a
 *   removal is not applied.
 * - **Limits.** An upper directory over {@link OVERLAY_MAX_BYTES} or {@link OVERLAY_MAX_ENTRIES}
 *   fails the merge closed: nothing is merged, the overlay is kept, the result says where.
 *
 * Reading the upper directory needs its extended attributes (an opaque directory is marked
 * `user.overlay.opaque`), which Node cannot read: a fixed Python lister walks it by descriptor
 * ({@link OVERLAY_LISTER}). The copies read each file through a pinned upper directory with
 * `O_NOFOLLOW`, so a link the command swaps in meanwhile is never followed.
 */

import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
import {
  type CommandOverlayOptions,
  formatListingError,
  ignoresCase,
  type Listed,
  listUpperDir,
  OVERLAY_MERGE_INTERVAL_MS,
  type OverlayReport,
  overlayParent,
  type RootState,
  removeOverlayDir,
  reportablePaths,
} from "./linux-overlay/fs-helpers.js";
import { applyRootEntries } from "./linux-overlay/merge.js";
import { overlayLauncher } from "./linux-overlay/scripts.js";
import { WritePolicy } from "./write-vetting.js";

export {
  CONFLICT_MARK,
  type CommandOverlayOptions,
  ignoresCase,
  OVERLAY_MAX_BYTES,
  OVERLAY_MAX_ENTRIES,
  OVERLAY_MERGE_INTERVAL_MS,
  OVERLAY_REPORT_MAX,
  type OverlayReport,
  type OverlaySeams,
  reportablePaths,
} from "./linux-overlay/fs-helpers.js";
export {
  OVERLAY_LAUNCHER_MAX_BYTES,
  OVERLAY_LISTER,
  OVERLAY_MOUNTER,
  OVERLAY_PYTHON,
  OVERLAY_REMOVER,
  overlayLauncher,
} from "./linux-overlay/scripts.js";

/** The overlays of one sandboxed command, and their merges into the machine. */
export class CommandOverlay {
  private readonly states: RootState[];
  private readonly dir: string;
  private startedMs = Number.POSITIVE_INFINITY;
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private periodic = false;
  private finished = false;
  private readonly dropped = new Set<string>();
  private readonly conflicts = new Set<string>();
  private mergeError: string | undefined;
  /** How many upper entries the last merge listed. */
  private lastEntries = 0;

  private constructor(
    dir: string,
    states: RootState[],
    private readonly options: CommandOverlayOptions,
  ) {
    this.dir = dir;
    this.states = states;
  }

  /** Makes the upper and work directories of every root (nothing is mounted yet). */
  static async create(options: CommandOverlayOptions): Promise<CommandOverlay> {
    await overlayParent(options.overlayDir, options.roots);
    const dir = join(options.overlayDir, randomBytes(8).toString("hex"));
    await mkdir(dir, { mode: 0o700 });
    const states: RootState[] = [];
    try {
      for (const [i, root] of options.roots.entries()) {
        const base = join(dir, String(i));
        const upper = join(base, "upper");
        const work = join(base, "work");
        const mountPoint = join(base, "merged");
        for (const d of [base, upper, work, mountPoint]) await mkdir(d, { mode: 0o700 });
        const cached = options.caseFolding?.get(root);
        const anyCase = cached ?? ignoresCase(root);
        if (cached === undefined) options.caseFolding?.set(root, anyCase);
        states.push({
          root,
          upper,
          work,
          mountPoint,
          policy: new WritePolicy(options.writable, options.fixed, anyCase),
          anyCase,
          seen: new Map(),
          records: new Map(),
          merged: new Set(),
          conflictCopies: new Map(),
          newDirModes: new Map(),
          droppedDirs: new Set(),
        });
      }
    } catch (e) {
      // fresh, shallow and the device's own
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    return new CommandOverlay(dir, states, options);
  }

  /** The runtime's `filesystem.linuxOverlays`: each root, bound from its mounted overlay. */
  get mounts(): { path: string; merged: string }[] {
    return this.states.map((s) => ({ path: s.root, merged: s.mountPoint }));
  }

  /** The runtime's `filesystem.linuxOverlayLauncher`: mounts every overlay, then runs bwrap. */
  get launcher(): string[] {
    if (!this.options.mounterPath)
      throw new SandboxScopeDeniedError("The command's overlay needs the device's staged mounter");
    return overlayLauncher(
      this.states.map((s) => ({
        lower: s.root,
        upper: s.upper,
        work: s.work,
        merged: s.mountPoint,
      })),
      this.options.mounterPath,
      this.options.pythonPath,
    );
  }

  /** The command is about to start: what changes on the machine from now on is the person's. */
  start(): void {
    this.startedMs = Date.now();
  }

  /** A background command: merge every {@link OVERLAY_MERGE_INTERVAL_MS} until {@link finish}. */
  startPeriodic(intervalMs = OVERLAY_MERGE_INTERVAL_MS): void {
    if (this.periodic || this.finished) return;
    this.periodic = true;
    const tick = () => {
      this.timer = setTimeout(() => {
        void this.merge().finally(() => {
          if (this.periodic) tick();
        });
      }, intervalMs);
    };
    tick();
  }

  /** One merge, after any merge already running. */
  merge(): Promise<void> {
    const next = this.chain.then(() => this.pass());
    this.chain = next.catch(() => {});
    return next.catch((e) => {
      this.mergeError ??= `The device could not merge the command's writes: ${e instanceof Error ? e.message : String(e)}`;
      this.options.onDiagnostic?.(this.mergeError);
    });
  }

  /** The command ended (or was stopped): the last merge, then the report. */
  async finish(): Promise<OverlayReport> {
    if (!this.finished) {
      this.finished = true;
      this.periodic = false;
      clearTimeout(this.timer);
      const t0 = Date.now();
      await this.merge();
      if (!this.mergeError && this.lastEntries > 0)
        this.options.onDiagnostic?.(
          `Merged ${this.lastEntries} entries of the command's writes in ${Date.now() - t0} ms`,
        );
    }
    return this.report();
  }

  report(): OverlayReport {
    return {
      dropped: reportablePaths(this.dropped),
      droppedCount: this.dropped.size,
      conflicts: reportablePaths(this.conflicts),
      conflictCount: this.conflicts.size,
      ...(this.mergeError ? { mergeError: this.mergeError } : {}),
    };
  }

  /** Removes the overlay's directories, unless a merge failed closed (they are kept for the person). */
  async dispose(): Promise<void> {
    this.periodic = false;
    clearTimeout(this.timer);
    if (this.mergeError) return;
    const failure = await removeOverlayDir(this.dir, this.options.pythonPath);
    if (failure) this.options.onDiagnostic?.(`Removing the overlay ${this.dir} failed: ${failure}`);
  }

  private drop(path: string, why: string): void {
    if (this.dropped.has(path)) return;
    this.dropped.add(path);
    this.options.onDiagnostic?.(`Not copied to the machine: ${path} (${why})`);
  }

  private conflict(path: string, copy: string | undefined): void {
    if (!this.conflicts.has(path))
      this.options.onDiagnostic?.(
        copy
          ? `Changed on the machine while the command ran: ${path} was kept, the command's version is ${copy}`
          : `Changed on the machine while the command ran: ${path} was kept, the command's removal was not applied`,
      );
    this.conflicts.add(path);
  }

  private async pass(): Promise<void> {
    if (this.mergeError) return;
    const listings: Listed[][] = [];
    for (const s of this.states) {
      const listing = await listUpperDir(s.upper, this.options.pythonPath);
      if (!listing.ok) {
        this.mergeError = formatListingError(s.root, s.upper, listing);
        this.options.onDiagnostic?.(this.mergeError);
        return;
      }
      listings.push(listing.entries);
    }
    this.lastEntries = listings.reduce((n, l) => n + l.length, 0);
    const ctx = {
      startedMs: this.startedMs,
      unvetted: this.options.unvetted,
      seams: this.options.seams,
      drop: (path: string, why: string) => this.drop(path, why),
      conflict: (path: string, copy: string | undefined) => this.conflict(path, copy),
    };
    for (const [i, s] of this.states.entries())
      await applyRootEntries(ctx, s, listings[i] as Listed[]);
  }

  /** Where the overlay keeps its directories (for messages). */
  get path(): string {
    return this.dir;
  }
}
