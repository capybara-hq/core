/**
 * File operations of a device with an owner, in the capybara-device process (device model
 * simplification design, §6.1 "File operations without the helpers"). Every operation applies the
 * fixed machine rules before touching the file system:
 *
 * 1. resolve the path: the `realpath` of its deepest existing ancestor, the rest appended;
 * 2. refuse what the deny list covers, for reads and writes;
 * 3. for a write, require the resolved path to lie under a write root and outside the protected
 *    paths, refuse what the sandbox's git rules refuse (a new `.git` node, a `HEAD` outside an
 *    existing gitdir: `WritePolicy`, as on macOS and in the Linux merge), and refuse a final
 *    component that is a link;
 * 4. pin the checked directory and work relative to it: a read opens the final name with
 *    `O_NOFOLLOW`; a write creates missing directories one by one, writes
 *    `.capybara-tmp-<random>` (`O_CREAT|O_EXCL|O_NOFOLLOW`), `fsync`s it and renames it onto the
 *    final name;
 * 5. before the rename, check that the pinned directory still is the checked one, else remove the
 *    temporary file and refuse.
 *
 * Why the pin is the working directory: checking a path and then opening it by path again lets a
 * concurrent process swap an intermediate component for a link between the two, and `O_NOFOLLOW`
 * guards only the last component. That would let a sandboxed command read a denied secret or
 * place a write (or a temporary file with its bytes) in a protected directory, outside every root.
 * Node has no `openat` / `mkdirat` / `renameat`, but the working directory is a reference to an
 * inode: after `process.chdir(dir)`, `getcwd` tells where that inode really is, and relative names
 * resolve inside it however the path is swapped afterwards. Each operation therefore runs in ONE
 * synchronous block (no `await`, so no other JavaScript of this process runs meanwhile):
 * `chdir`, refuse unless the real working directory equals the checked one, operate on relative
 * names, `chdir` back in `finally`. The device uses absolute paths everywhere else, and the
 * libuv threadpool work it starts uses absolute paths too, so the brief change of the working
 * directory affects nothing else. The blocks block the event loop for one bounded transfer (at
 * most 16 MiB, one `fsync`), and `process.chdir` needs the main thread.
 *
 * What remains: a process that can move the pinned directory itself can move it only to places it
 * can write, which the sandbox never makes protected or denied. The results have the shapes of the
 * former native helper's methods.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  type Dirent,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { isMainThread } from "node:worker_threads";
import {
  DEVICE_SCAN_SKIPPED_BASE_DIRS,
  DEVICE_SCAN_SKIPPED_DIRS,
  isDeviceProjectName,
  MAX_DEVICE_SCAN_DEPTH,
  MAX_DEVICE_SCAN_DIRS,
  MAX_DEVICE_SCAN_RESULTS,
  SandboxScopeDeniedError,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { WritePolicy } from "../exec/write-vetting.js";
import { coveredBy, type FixedRules, resolveMachinePath } from "../rules/fixed.js";
import { machineRefusal, writeRootRefusal } from "../rules/write-roots.js";

/** The prefix of the temporary file a write renames into place. */
export const MACHINE_WRITE_TEMP_PREFIX = ".capybara-tmp-";

/** The largest read or write one operation carries (the former helper's bounded transport). */
const MAX_TRANSFER_BYTES = 16 * 1024 * 1024;

/** Test seams of {@link MachineFiles}. Never set in production. */
export interface MachineFilesOptions {
  /**
   * This program's own roots under `~/.capybara` writes may use besides the workspace (the
   * preparation roots: the device's skills); trusted construction only, never the kernel's.
   */
  ownRoots?: readonly string[];
  /** Runs after the path checks, right before the checked directory is pinned. */
  beforePin?: (step: { dir: string }) => void;
  /**
   * Runs synchronously inside the pinned block, after the temporary file is written and synced,
   * before the pinned directory is checked again and the rename.
   */
  beforeRename?: (step: { path: string; parent: string; tempName: string }) => void;
}

const errnoOf = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const isMissing = (e: unknown) => errnoOf(e) === "ENOENT" || errnoOf(e) === "ENOTDIR";

/** Code-unit order, as the former helper sorted names. */
function byUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function lstatIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

function ensureMissingDirs(anchor: string, missing: string[], changed: () => Error): void {
  let current = anchor;
  for (const part of missing) {
    try {
      mkdirSync(part, 0o755);
    } catch (e) {
      if (errnoOf(e) !== "EEXIST") throw e;
    }
    current = join(current, part);
    process.chdir(part);
    if (currentDirectory() !== current) throw changed();
  }
}

function writeAndSyncTemp(fd: number, data: Uint8Array, mode: number, preserveMode: boolean): void {
  try {
    if (preserveMode) fchmodSync(fd, mode);
    let written = 0;
    while (written < data.byteLength) {
      const n = writeSync(fd, data, written, data.byteLength - written);
      if (n === 0) throw new Error("Write made no progress");
      written += n;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function shouldDescendScanDir(
  entry: { name: string; isDir: boolean; isLink: boolean },
  depth: number,
): boolean {
  if (!entry.isDir || entry.isLink || entry.name.startsWith(".")) return false;
  if (DEVICE_SCAN_SKIPPED_DIRS.includes(entry.name)) return false;
  return !(depth === 0 && DEVICE_SCAN_SKIPPED_BASE_DIRS.includes(entry.name));
}

const within = (root: string, path: string) =>
  root === "/" ? path !== "/" : path.startsWith(`${root}/`);

function denied(what: string, path: string, reason: string): SandboxScopeDeniedError {
  return new SandboxScopeDeniedError(`Cannot ${what} ${path}: ${reason}`);
}

/** A valid absolute path, normalized without a trailing slash; else a scope refusal. */
function checkedPath(p: unknown): string {
  if (typeof p !== "string") throw new SandboxScopeDeniedError("Supply an absolute path");
  const problems = validateSandboxPathShape(p);
  if (problems.length > 0)
    throw new SandboxScopeDeniedError(`Invalid path ${JSON.stringify(p)}: ${problems.join("; ")}`);
  const n = normalize(p);
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
}

function checkedBound(v: unknown, what: string, max: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > max)
    throw new SandboxScopeDeniedError(`Supply a nonnegative integer ${what} up to ${max}`);
  return v;
}

/**
 * Where the working directory's inode is now. `process.cwd()` caches its answer until the next
 * `process.chdir`, so `chdir(".")` (which stays on the same inode) drops the cache first.
 */
export function currentDirectory(): string {
  process.chdir(".");
  return process.cwd();
}

/**
 * Runs `fn` with the working directory pinned to `dir`, refused (`changed`) unless the pinned inode
 * really is at `dir`. Synchronous by design (see the file header); `fn` must not await. Shared with
 * the Linux overlay merge (`exec/linux-overlay.ts`).
 */
export function pinned<T>(
  dir: string,
  changed: () => Error,
  fn: () => T,
  beforePin?: MachineFilesOptions["beforePin"],
): T {
  let saved: string;
  try {
    saved = process.cwd();
  } catch {
    saved = "/";
  }
  try {
    beforePin?.({ dir });
    process.chdir(dir);
    if (currentDirectory() !== dir) throw changed();
    return fn();
  } finally {
    try {
      process.chdir(saved);
    } catch {
      process.chdir("/");
    }
  }
}

/** The directory and name an operation on the resolved path `p` pins and uses. */
const split = (p: string) =>
  p === "/" ? { dir: "/", name: "." } : { dir: dirname(p), name: basename(p) };

/**
 * Refuses to build file operations off the main thread: they pin directories with
 * `process.chdir`, which a worker thread cannot call (it would throw mid-operation).
 */
export function assertMainThread(main: boolean = isMainThread): void {
  if (!main)
    throw new Error(
      "Device file operations run only on the main thread (they change the working directory)",
    );
}

/** The fixed rules and write roots of one operation, applied to its file operations. */
export class MachineFiles {
  private readonly roots: readonly string[];
  private policy: WritePolicy | undefined;

  /**
   * `roots` are the operation's effective write roots; each is resolved and checked again
   * ({@link writeRootRefusal}), and a refused one is dropped.
   */
  constructor(
    private readonly f: FixedRules,
    roots: string[],
    private readonly options: MachineFilesOptions = {},
  ) {
    assertMainThread();
    const kept: string[] = [];
    for (const root of roots) {
      try {
        const resolved = resolveMachinePath(root);
        if (resolved === root && writeRootRefusal(resolved, f, this.ownRoots()) === null)
          kept.push(resolved);
      } catch {
        // an invalid or unresolvable root is no root
      }
    }
    this.roots = kept;
  }

  private ownRoots(): string[] {
    return (this.options.ownRoots ?? []).flatMap((r) => {
      try {
        return resolveMachinePath(r) === r ? [r] : [];
      } catch {
        return [];
      }
    });
  }

  /**
   * Refuses what a sandboxed command could not write either: the git rules Seatbelt applies on
   * macOS and the Linux merge vets with (`WritePolicy`): no new `.git` node (file or directory), no
   * `HEAD` outside an existing gitdir, no gitdir's trusted files. Names in any case (fail closed).
   */
  private vet(path: string, op: "create" | "write", kind: "file" | "directory"): void {
    this.policy ??= new WritePolicy(this.roots, this.f, true);
    if (!this.policy.allows(path, op, kind))
      throw denied(
        "write",
        path,
        "the path is protected (never writable on this device: a new .git, a HEAD outside a repository or git's own configuration)",
      );
  }

  private pin<T>(dir: string, changed: () => Error, fn: () => T): T {
    return pinned(dir, changed, fn, this.options.beforePin);
  }

  /** The resolved path of a read, refused when the deny list covers it. */
  private readTarget(p: unknown): string {
    const path = checkedPath(p);
    const resolved = resolveMachinePath(path);
    if (coveredBy(path, this.f.denyRead) || coveredBy(resolved, this.f.denyRead))
      throw denied("read", path, "the path is on the device's deny list");
    return resolved;
  }

  /** The resolved path of a write, refused unless the rules admit it. */
  private writeTarget(p: unknown): string {
    const path = checkedPath(p);
    let link: Stats | undefined;
    try {
      link = lstatSync(path);
    } catch (e) {
      if (!isMissing(e)) throw e;
    }
    if (link?.isSymbolicLink()) throw denied("write", path, "the path is a symbolic link");
    const resolved = resolveMachinePath(path);
    if (coveredBy(path, this.f.denyRead) || coveredBy(resolved, this.f.denyRead))
      throw denied("write", path, "the path is on the device's deny list");
    if (!this.roots.some((root) => within(root, resolved)))
      throw denied("write", path, "the path is outside the operation's write roots");
    let reason: string | null;
    try {
      reason = machineRefusal(resolved, this.f, this.ownRoots());
    } catch {
      reason = "invalid";
    }
    if (reason === null && coveredBy(resolved, this.f.protectedWrite)) reason = "protected";
    if (reason !== null)
      throw denied("write", path, `the path is ${reason} (never writable on this device)`);
    return resolved;
  }

  async readFile(
    p: string,
    opts: { maxBytes: number; signal?: AbortSignal },
  ): Promise<{ data: Buffer; truncated: boolean } | null> {
    opts.signal?.throwIfAborted();
    const maxBytes = checkedBound(opts.maxBytes, "byte limit", MAX_TRANSFER_BYTES);
    const target = this.readTarget(p);
    const { dir, name } = split(target);
    const changed = () => denied("read", target, "a directory on the path changed");
    try {
      return this.pin(dir, changed, () => {
        let fd: number;
        try {
          fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        } catch (e) {
          if (isMissing(e) || errnoOf(e) === "EISDIR") return null;
          if (errnoOf(e) === "ELOOP") throw denied("read", target, "the path changed to a link");
          throw e;
        }
        try {
          const info = fstatSync(fd);
          if (info.isDirectory()) return null;
          if (!info.isFile()) throw new Error("Reads require a regular file");
          const want = Math.min(info.size, maxBytes);
          const data = Buffer.alloc(want);
          let read = 0;
          while (read < want) {
            const n = readSync(fd, data, read, want - read, read);
            if (n === 0) break;
            read += n;
          }
          return { data: data.subarray(0, read), truncated: info.size > maxBytes };
        } finally {
          closeSync(fd);
        }
      });
    } catch (e) {
      if (isMissing(e)) return null;
      throw e;
    }
  }

  async writeFile(p: string, data: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (data.byteLength > MAX_TRANSFER_BYTES)
      throw new SandboxScopeDeniedError("Write exceeds the bounded transport");
    const target = this.writeTarget(p);
    const parent = dirname(target);
    const name = basename(target);
    // the deepest existing ancestor of the parent: the resolved path is its realpath plus the rest
    const missing: string[] = [];
    let anchor = parent;
    for (;;) {
      try {
        lstatSync(anchor);
        break;
      } catch (e) {
        if (!isMissing(e)) throw e;
        missing.unshift(basename(anchor));
        anchor = dirname(anchor);
      }
    }
    for (let i = 0; i < missing.length; i++)
      this.vet(join(anchor, ...missing.slice(0, i + 1)), "create", "directory");
    const changed = () => denied("write", target, "a parent directory changed during the write");
    this.pin(anchor, changed, () => {
      ensureMissingDirs(anchor, missing, changed);
      const existing = lstatIfPresent(name);
      if (existing && !existing.isFile()) {
        throw existing.isSymbolicLink()
          ? denied("write", target, "the path is a symbolic link")
          : new Error("Writes require a regular file");
      }
      this.vet(target, existing ? "write" : "create", "file");
      const mode = existing ? existing.mode & 0o777 : 0o666;
      const tempName = `${MACHINE_WRITE_TEMP_PREFIX}${randomBytes(8).toString("hex")}`;
      const fd = openSync(
        tempName,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        mode,
      );
      try {
        writeAndSyncTemp(fd, data, mode, existing !== undefined);
        this.options.beforeRename?.({ path: target, parent, tempName });
        signal?.throwIfAborted();
        if (currentDirectory() !== parent) {
          throw denied("write", target, "the parent directory changed before the rename");
        }
        const now = lstatIfPresent(name);
        if (now && !now.isFile()) {
          throw denied("write", target, "the path changed before the rename");
        }
        renameSync(tempName, name);
      } catch (e) {
        try {
          unlinkSync(tempName); // relative: inside the pinned directory, wherever it moved
        } catch {
          // already gone
        }
        throw e;
      }
    });
  }

  async stat(p: string, signal?: AbortSignal): Promise<{ size: number; isDir: boolean } | null> {
    signal?.throwIfAborted();
    const target = this.readTarget(p);
    return this.statResolved(target);
  }

  /** `lstat` of a resolved, checked path through its pinned directory; null when missing. */
  private statResolved(target: string): { size: number; isDir: boolean } | null {
    const { dir, name } = split(target);
    try {
      return this.pin(
        dir,
        () => denied("read", target, "a directory on the path changed"),
        () => {
          const info = lstatSync(name);
          if (info.isSymbolicLink()) return null; // a dangling or swapped link
          return { size: info.size, isDir: info.isDirectory() };
        },
      );
    } catch (e) {
      if (isMissing(e)) return null;
      throw e;
    }
  }

  /** Names and directory flags of a resolved, checked directory, in code-unit order. */
  private entries(dir: string): { name: string; isDir: boolean; isLink: boolean }[] {
    const dirents: Dirent[] = this.pin(
      dir,
      () => denied("read", dir, "a directory on the path changed"),
      () => readdirSync(".", { withFileTypes: true }),
    );
    return dirents
      .map((d) => ({ name: d.name, isDir: d.isDirectory(), isLink: d.isSymbolicLink() }))
      .sort((a, b) => byUnits(a.name, b.name));
  }

  async list(
    p: string,
    opts: { limit: number; signal?: AbortSignal },
  ): Promise<{ entries: { name: string; isDir: boolean }[]; truncated: boolean } | null> {
    opts.signal?.throwIfAborted();
    const limit = checkedBound(opts.limit, "entry limit", Number.MAX_SAFE_INTEGER);
    const target = this.readTarget(p);
    let all: { name: string; isDir: boolean; isLink: boolean }[];
    try {
      all = this.entries(target);
    } catch (e) {
      if (errnoOf(e) === "ENOENT") return null;
      throw e;
    }
    const entries: { name: string; isDir: boolean }[] = [];
    for (const { name, isDir, isLink } of all.slice(0, limit)) {
      let dir = isDir;
      if (isLink)
        try {
          dir = this.statResolved(this.readTarget(join(target, name)))?.isDir ?? false;
        } catch {
          dir = false;
        }
      entries.push({ name, isDir: dir });
    }
    return { entries, truncated: all.length > limit };
  }

  private visitScanDirectory(
    path: string,
    depth: number,
    found: Set<string>,
    next: string[],
  ): "ok" | "missing-base" {
    let entries: { name: string; isDir: boolean; isLink: boolean }[];
    try {
      entries = this.entries(this.readTarget(path));
    } catch (e) {
      if (depth === 0) {
        if (errnoOf(e) === "ENOENT") return "missing-base";
        throw e;
      }
      return "ok";
    }
    if (entries.some((e) => e.name === ".git" || (e.name === "AGENTS.md" && !e.isDir))) {
      found.add(path);
    }
    if (depth < MAX_DEVICE_SCAN_DEPTH) {
      for (const entry of entries) {
        if (shouldDescendScanDir(entry, depth)) next.push(join(path, entry.name));
      }
    }
    return "ok";
  }

  /**
   * Project candidates below `base`: breadth-first, each level in code-unit order of path, at most
   * {@link MAX_DEVICE_SCAN_DIRS} directories read and {@link MAX_DEVICE_SCAN_DEPTH} levels below
   * the base; a directory holding `.git` or an `AGENTS.md` file is a candidate. Hidden, skipped
   * and linked directories are not entered; a denied one below the base is skipped.
   */
  async scan(
    base: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ path: string; suggestedName: string }[]> {
    const start = checkedPath(base);
    let level = [start];
    const found = new Set<string>();
    let visits = 0;
    let depth = 0;
    while (level.length > 0 && visits < MAX_DEVICE_SCAN_DIRS) {
      const next: string[] = [];
      for (const path of [...level].sort(byUnits)) {
        opts.signal?.throwIfAborted();
        if (visits >= MAX_DEVICE_SCAN_DIRS) break;
        visits++;
        if (this.visitScanDirectory(path, depth, found, next) === "missing-base") return [];
      }
      level = next;
      depth++;
    }
    return [...found]
      .sort(byUnits)
      .filter((p) => isDeviceProjectName(basename(p)) && validateSandboxPathShape(p).length === 0)
      .slice(0, MAX_DEVICE_SCAN_RESULTS)
      .map((path) => ({ path, suggestedName: basename(path) }));
  }
}
