import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  read,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { SandboxScopeDeniedError, validateSandboxPathShape } from "@capybara-hq/plugin-sdk";
import { coveredBy, type FixedRules } from "../../rules/fixed.js";
import type { WriteKind, WritePolicy } from "../write-vetting.js";
import { OVERLAY_LISTER, OVERLAY_PYTHON, OVERLAY_REMOVER } from "./scripts.js";

/** How often a background command's overlay is merged while it runs. */
export const OVERLAY_MERGE_INTERVAL_MS = 2000;
/** The largest upper directory merged: bytes of regular files. */
export const OVERLAY_MAX_BYTES = 2 * 1024 ** 3;
/** The largest upper directory merged: entries. */
export const OVERLAY_MAX_ENTRIES = 200_000;
/** The mark of a command's version kept beside a path the person changed meanwhile. */
export const CONFLICT_MARK = ".capybara-conflict-";
/** How many dropped paths and conflicts a result lists (the counts are complete). */
export const OVERLAY_REPORT_MAX = 20;

export interface Listed {
  p: string;
  t: "d" | "f" | "l" | "w" | "o" | "u" | "x";
  o?: number;
  m?: number;
  i?: number;
  mt?: number;
  ct?: number;
  s?: number;
  l?: string;
}

export type Listing =
  | { ok: true; entries: Listed[] }
  | { ok: false; limit?: string; unsupported?: string; error?: string; count?: number };

/** Where a link the command swapped in, or a path removed meanwhile, made a pinned step fail. */
export class MergeRace extends Error {}

/** What the last merge left at a path on the machine. */
export type HostRecord = { absent: true } | { ino: bigint; mtimeNs: bigint; size: bigint };

/** One write root of a command's overlay. */
export interface RootState {
  root: string;
  upper: string;
  work: string;
  /** Where the overlay is mounted (its merged directory), in the command's namespace only. */
  mountPoint: string;
  policy: WritePolicy;
  anyCase: boolean;
  /** The upper entries handled, by signature: unchanged ones are skipped. */
  seen: Map<string, string>;
  /** What the last merge left on the machine, by relative path. */
  records: Map<string, HostRecord>;
  /** Paths the merges put on the machine (for removals the command made later). */
  merged: Set<string>;
  /** The conflict copy of a path, once made. */
  conflictCopies: Map<string, string>;
  /** New directories made by the merge, with the mode the command gave them. */
  newDirModes: Map<string, number>;
  /** Directories dropped with what lies beneath them, until the command changes them. */
  droppedDirs: Set<string>;
}

/** What the merges of one command report. */
export interface OverlayReport {
  dropped: string[];
  droppedCount: number;
  conflicts: string[];
  conflictCount: number;
  mergeError?: string;
}

/** Test seams of {@link CommandOverlay}. Never set in production. */
export interface OverlaySeams {
  /** Runs right before a merged file or link is renamed into place (host path). */
  beforeRename?: (path: string) => void;
}

/** Trusted construction of a {@link CommandOverlay}. */
export interface CommandOverlayOptions {
  /** The connection's overlay directory (device-owned, outside every write root). */
  overlayDir: string;
  /** The command's effective write roots (resolved), each mounted as an overlay. */
  roots: readonly string[];
  fixed: FixedRules;
  /** Every place the command writes (as `runtimeConfig` lists them), for the rules. */
  writable: readonly string[];
  /** Places the command writes directly (its temporary directory, sandbox home). */
  unvetted: readonly string[];
  /** The staged {@link OVERLAY_MOUNTER} (a private file of the device): what mounts the overlays. */
  mounterPath?: string;
  pythonPath?: string;
  onDiagnostic?: (text: string) => void;
  seams?: OverlaySeams;
  /**
   * The connection's answers of {@link ignoresCase} per root: probed once per root and kept, so a
   * command does not create a probe file in the project on every run. Absent: probed each time.
   */
  caseFolding?: Map<string, boolean>;
}

export const errnoOf = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
export const isMissing = (e: unknown) => errnoOf(e) === "ENOENT" || errnoOf(e) === "ENOTDIR";

export function lstatOrUndefined(name: string): BigIntStats | undefined {
  try {
    return lstatSync(name, { bigint: true });
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

export function kindOf(s: BigIntStats): WriteKind {
  if (s.isDirectory()) return "directory";
  if (s.isSymbolicLink()) return "symlink";
  return "file";
}

export const recordOf = (s: BigIntStats | undefined): HostRecord =>
  s ? { ino: s.ino, mtimeNs: s.mtimeNs, size: s.size } : { absent: true };

export const sameAs = (s: BigIntStats | undefined, r: HostRecord) =>
  "absent" in r ? s === undefined : s !== undefined && s.ino === r.ino && s.mtimeNs === r.mtimeNs;

/**
 * Whether a root ignores case: a probe file with letters in its name, made in the root, is found
 * again under the name in upper case (the same inode), then removed. A root where no probe can be
 * made counts as ignoring case (the git names are then matched in any case, the stricter reading).
 */
export function ignoresCase(root: string): boolean {
  const name = `.capybara-case-probe-${randomBytes(6).toString("hex")}`;
  const probe = join(root, name);
  let fd: number;
  try {
    fd = openSync(
      probe,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch {
    return true;
  }
  try {
    const ours = fstatSync(fd, { bigint: true });
    const twin = lstatOrUndefined(join(root, name.toUpperCase()));
    return twin !== undefined && twin.ino === ours.ino && twin.dev === ours.dev;
  } finally {
    closeSync(fd);
    try {
      unlinkSync(probe);
    } catch {}
  }
}

/**
 * The paths a report lists: only the well-formed ones the protocol carries (a directory name with
 * a backslash is left out, never failing the command's result), at most {@link OVERLAY_REPORT_MAX};
 * the counts stay complete.
 */
export function reportablePaths(paths: Iterable<string>): string[] {
  return [...paths]
    .filter((p) => validateSandboxPathShape(p).length === 0)
    .slice(0, OVERLAY_REPORT_MAX);
}

/**
 * The connection's overlay directory, ready: created private (0700) when missing; an existing
 * one must be a directory of this user, never a link, outside every write root.
 */
export async function overlayParent(dir: string, roots: readonly string[]): Promise<void> {
  if (coveredBy(dir, roots) || roots.some((r) => coveredBy(r, [dir])))
    throw new SandboxScopeDeniedError(
      `The device's overlay directory ${dir} overlaps the write root it would hold; open a project outside this program's state directory`,
    );
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new SandboxScopeDeniedError(`The device's overlay directory ${dir} is not a directory`);
  if (process.getuid && info.uid !== process.getuid())
    throw new SandboxScopeDeniedError(`The device's overlay directory ${dir} is not this user's`);
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
}

export function formatListingError(
  root: string,
  upper: string,
  listing: Extract<Listing, { ok: false }>,
): string {
  if (listing.limit) {
    return `The command wrote more than ${OVERLAY_MAX_ENTRIES.toLocaleString("en")} entries or ${OVERLAY_MAX_BYTES / 1024 ** 3} GiB under ${root}, so none of its writes were copied to the machine; they are kept in ${upper}. Copy what you need from there and delete it, or do the work in smaller steps.`;
  }
  if (listing.unsupported) {
    return `The command's writes under ${root} hold an overlay entry the device cannot merge (${listing.unsupported}), so none were copied to the machine; they are kept in ${upper}.`;
  }
  return `The device could not read the command's writes under ${root} (${listing.error}), so none were copied to the machine; they are kept in ${upper}.`;
}

export function listUpperDir(upper: string, pythonPath: string | undefined): Promise<Listing> {
  return new Promise((resolve) => {
    const child = spawn(
      pythonPath ?? OVERLAY_PYTHON,
      ["-I", "-c", OVERLAY_LISTER, upper, String(OVERLAY_MAX_ENTRIES), String(OVERLAY_MAX_BYTES)],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => {
      if (stderr.length < 4096) stderr += c.toString();
    });
    child.on("error", (e) => resolve({ ok: false, error: e.message }));
    child.on("close", (code) => {
      const lines = Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean);
      const last = lines.length
        ? (JSON.parse(lines[lines.length - 1] as string) as Record<string, unknown>)
        : {};
      if (last.limit) return resolve({ ok: false, limit: String(last.limit) });
      if (last.unsupported)
        return resolve({ ok: false, unsupported: `${last.unsupported}: ${last.what}` });
      if (code !== 0 || !last.end)
        return resolve({ ok: false, error: stderr.trim().split("\n").pop() || `exit ${code}` });
      resolve({ ok: true, entries: lines.slice(0, -1).map((l) => JSON.parse(l) as Listed) });
    });
  });
}

export function removeOverlayDir(
  dir: string,
  pythonPath: string | undefined,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(pythonPath ?? OVERLAY_PYTHON, ["-I", "-c", OVERLAY_REMOVER, dir], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => {
      if (stderr.length < 4096) stderr += c.toString();
    });
    child.on("error", (e) => resolve(e.message));
    child.on("close", (code) =>
      resolve(code === 0 ? undefined : stderr.trim().split("\n").pop() || `exit ${code}`),
    );
  });
}

const readAsync = promisify(read);

/** Copies `size` bytes; small files in one synchronous loop, large ones without blocking. */
export async function copyFd(src: number, dst: number, size: number): Promise<void> {
  const buf = Buffer.allocUnsafe(Math.min(Math.max(size, 1), 1 << 20));
  const big = size > 4 << 20;
  for (;;) {
    const n = big
      ? (await readAsync(src, buf, 0, buf.length, null)).bytesRead
      : readSync(src, buf, 0, buf.length, null);
    if (n === 0) return;
    let off = 0;
    while (off < n) off += writeSync(dst, buf, off, n - off);
  }
}
