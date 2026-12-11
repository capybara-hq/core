/**
 * File operations of a device with an owner, in the capybara-device process (device model
 * simplification design, §6.1 "File operations without the helpers"). Every operation applies the
 * fixed machine rules before touching the file system:
 *
 * 1. resolve the path: the `realpath` of its deepest existing ancestor, the rest appended;
 * 2. refuse what the deny list covers, for reads and writes;
 * 3. for a write, require the resolved path to lie under a write root and outside the protected
 *    paths, and refuse a final component that is a link;
 * 4. write `<dir>/.capybara-tmp-<random>` opened with `O_NOFOLLOW`, `fsync` it, rename it into
 *    place;
 * 5. before the rename, check that the parent's `realpath` is still the checked one, else remove
 *    the temporary file and refuse.
 *
 * A remaining rename race only lets a process that can already write inside a write root redirect
 * a write within its reach. The results have the shapes of the former native helper's methods.
 */

import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, normalize } from "node:path";
import {
  DEVICE_SCAN_SKIPPED_BASE_DIRS,
  DEVICE_SCAN_SKIPPED_DIRS,
  isDeviceProjectName,
  MAX_DEVICE_SCAN_DEPTH,
  MAX_DEVICE_SCAN_DIRS,
  MAX_DEVICE_SCAN_RESULTS,
  machineWriteRootRefusal,
  SandboxScopeDeniedError,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { coveredBy, type FixedRules, resolveMachinePath } from "../rules/fixed.js";

/** The prefix of the temporary file a write renames into place. */
export const MACHINE_WRITE_TEMP_PREFIX = ".capybara-tmp-";

/** The largest read or write one operation carries (the former helper's bounded transport). */
const MAX_TRANSFER_BYTES = 16 * 1024 * 1024;

/** Test seams of {@link MachineFiles}. Never set in production. */
export interface MachineFilesOptions {
  /** Runs after the temporary file is written and synced, before the parent check and rename. */
  beforeRename?: (step: { path: string; parent: string; tempPath: string }) => void | Promise<void>;
}

const errnoOf = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const isMissing = (e: unknown) => errnoOf(e) === "ENOENT" || errnoOf(e) === "ENOTDIR";

/** Code-unit order, as the former helper sorted names. */
const byUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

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

/** The fixed rules and write roots of one operation, applied to its file operations. */
export class MachineFiles {
  private readonly roots: readonly string[];

  constructor(
    private readonly f: FixedRules,
    roots: string[],
    private readonly options: MachineFilesOptions = {},
  ) {
    this.roots = roots.map(resolveMachinePath);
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
  private async writeTarget(p: unknown): Promise<string> {
    const path = checkedPath(p);
    let link: Stats | undefined;
    try {
      link = await lstat(path);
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
      reason = machineWriteRootRefusal(resolved, this.f.home);
    } catch {
      reason = "invalid";
    }
    if (reason === null && coveredBy(resolved, this.f.protectedWrite)) reason = "protected";
    if (reason !== null)
      throw denied("write", path, `the path is ${reason} (never writable on this device)`);
    return resolved;
  }

  /** Creates the missing directories of `dir` one by one, each checked to stay where it was made. */
  private async ensureDirectory(dir: string, path: string): Promise<void> {
    const missing: string[] = [];
    let current = dir;
    for (;;) {
      try {
        const s = await lstat(current);
        if (!s.isDirectory()) throw denied("write", path, "a parent is not a directory");
        break;
      } catch (e) {
        if (!isMissing(e)) throw e;
        missing.unshift(basename(current));
        current = dirname(current);
      }
    }
    for (const name of missing) {
      const next = join(current, name);
      try {
        await mkdir(next, 0o755);
      } catch (e) {
        if (errnoOf(e) !== "EEXIST") throw e;
      }
      if ((await realpath(next)) !== next)
        throw denied("write", path, "a parent directory changed while it was created");
      current = next;
    }
  }

  async readFile(
    p: string,
    opts: { maxBytes: number; signal?: AbortSignal },
  ): Promise<{ data: Buffer; truncated: boolean } | null> {
    opts.signal?.throwIfAborted();
    const maxBytes = checkedBound(opts.maxBytes, "byte limit", MAX_TRANSFER_BYTES);
    const target = this.readTarget(p);
    let fh: Awaited<ReturnType<typeof open>>;
    try {
      fh = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (e) {
      if (isMissing(e) || errnoOf(e) === "EISDIR") return null;
      if (errnoOf(e) === "ELOOP") throw denied("read", target, "the path changed to a link");
      throw e;
    }
    try {
      const info = await fh.stat();
      if (info.isDirectory()) return null;
      if (!info.isFile()) throw new Error("Reads require a regular file");
      const want = Math.min(info.size, maxBytes);
      const data = Buffer.alloc(want);
      let read = 0;
      while (read < want) {
        const { bytesRead } = await fh.read(data, read, want - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      return { data: data.subarray(0, read), truncated: info.size > maxBytes };
    } finally {
      await fh.close();
    }
  }

  async writeFile(p: string, data: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (data.byteLength > MAX_TRANSFER_BYTES)
      throw new SandboxScopeDeniedError("Write exceeds the bounded transport");
    const target = await this.writeTarget(p);
    const parent = dirname(target);
    await this.ensureDirectory(parent, target);
    const checkedParent = await realpath(parent);
    if (checkedParent !== parent)
      throw denied("write", target, "the parent directory changed during the check");
    let existing: Stats | undefined;
    try {
      existing = await lstat(target);
    } catch (e) {
      if (!isMissing(e)) throw e;
    }
    if (existing && !existing.isFile())
      throw existing.isSymbolicLink()
        ? denied("write", target, "the path is a symbolic link")
        : new Error("Writes require a regular file");
    const tempPath = join(parent, `${MACHINE_WRITE_TEMP_PREFIX}${randomBytes(8).toString("hex")}`);
    const fh = await open(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      existing ? existing.mode & 0o7777 : 0o666,
    );
    let identity: { dev: number; ino: number } | undefined;
    try {
      try {
        const info = await fh.stat();
        identity = { dev: info.dev, ino: info.ino };
        if (existing) await fh.chmod(existing.mode & 0o7777);
        let written = 0;
        while (written < data.byteLength) {
          const { bytesWritten } = await fh.write(data, written, data.byteLength - written);
          if (bytesWritten === 0) throw new Error("Write made no progress");
          written += bytesWritten;
        }
        await fh.sync();
      } finally {
        await fh.close();
      }
      await this.options.beforeRename?.({ path: target, parent, tempPath });
      signal?.throwIfAborted();
      if ((await realpath(parent)) !== checkedParent)
        throw denied("write", target, "the parent directory changed before the rename");
      await rename(tempPath, target);
    } catch (e) {
      await removeTemp(tempPath, identity);
      throw e;
    }
  }

  async stat(p: string, signal?: AbortSignal): Promise<{ size: number; isDir: boolean } | null> {
    signal?.throwIfAborted();
    const target = this.readTarget(p);
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink()) return null; // a dangling link
      return { size: info.size, isDir: info.isDirectory() };
    } catch (e) {
      if (isMissing(e)) return null;
      throw e;
    }
  }

  /** Names and directory flags in code-unit order, a link reported by what it reaches. */
  private async entries(dir: string): Promise<{ name: string; isDir: boolean; isLink: boolean }[]> {
    const dirents = await readdir(dir, { withFileTypes: true });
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
    let all: Awaited<ReturnType<MachineFiles["entries"]>>;
    try {
      all = await this.entries(target);
    } catch (e) {
      if (errnoOf(e) === "ENOENT") return null;
      throw e;
    }
    const entries: { name: string; isDir: boolean }[] = [];
    for (const { name, isDir, isLink } of all.slice(0, limit)) {
      let dir = isDir;
      if (isLink)
        try {
          const reached = this.readTarget(join(target, name));
          dir = (await stat(reached)).isDirectory();
        } catch {
          dir = false;
        }
      entries.push({ name, isDir: dir });
    }
    return { entries, truncated: all.length > limit };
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
        let entries: Awaited<ReturnType<MachineFiles["entries"]>>;
        try {
          entries = await this.entries(this.readTarget(path));
        } catch (e) {
          if (depth === 0) {
            if (errnoOf(e) === "ENOENT") return [];
            throw e;
          }
          continue;
        }
        if (entries.some((e) => e.name === ".git" || (e.name === "AGENTS.md" && !e.isDir)))
          found.add(path);
        if (depth < MAX_DEVICE_SCAN_DEPTH)
          for (const { name, isDir, isLink } of entries)
            if (
              isDir &&
              !isLink &&
              !name.startsWith(".") &&
              !DEVICE_SCAN_SKIPPED_DIRS.includes(name) &&
              !(depth === 0 && DEVICE_SCAN_SKIPPED_BASE_DIRS.includes(name))
            )
              next.push(join(path, name));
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

/** Removes a temporary file this write made, only while the name still holds that file. */
async function removeTemp(
  tempPath: string,
  identity: { dev: number; ino: number } | undefined,
): Promise<void> {
  try {
    const s = await lstat(tempPath);
    if (identity && s.dev === identity.dev && s.ino === identity.ino) await unlink(tempPath);
  } catch {
    // gone or moved with its swapped parent: nothing to remove here
  }
}
