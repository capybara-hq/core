import { randomBytes } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { pinned } from "../../files/ops.js";
import { linkReachesUnvetted, type WriteKind, type WriteOp } from "../write-vetting.js";
import {
  CONFLICT_MARK,
  copyFd,
  errnoOf,
  isMissing,
  kindOf,
  type Listed,
  lstatOrUndefined,
  MergeRace,
  type OverlaySeams,
  type RootState,
  recordOf,
  sameAs,
} from "./fs-helpers.js";

export interface OverlayMergeContext {
  readonly startedMs: number;
  readonly unvetted: readonly string[];
  readonly seams?: OverlaySeams | undefined;
  drop(path: string, why: string): void;
  conflict(path: string, copy: string | undefined): void;
}

/** Runs `fn` pinned to the directory `abs`; a swapped link or a vanished path is a race. */
function atPinned<T>(abs: string, fn: () => T): T {
  return pinned(abs, () => new MergeRace(abs), fn);
}

function isConflict(
  ctx: OverlayMergeContext,
  s: RootState,
  rel: string,
  host: BigIntStats | undefined,
): boolean {
  const record = s.records.get(rel);
  if (record) return !sameAs(host, record);
  return host !== undefined && Number(host.ctimeNs / 1_000_000n) > ctx.startedMs;
}

function buildChildNames(entries: readonly Listed[]): Map<string, Set<string>> {
  const children = new Map<string, Set<string>>();
  for (const e of entries) {
    const parent = e.p.includes("/") ? e.p.slice(0, e.p.lastIndexOf("/")) : "";
    let set = children.get(parent);
    if (!set) {
      set = new Set();
      children.set(parent, set);
    }
    set.add(e.p.slice(e.p.lastIndexOf("/") + 1));
  }
  return children;
}

function isUnderDropped(skipped: ReadonlySet<string>, rel: string): boolean {
  for (let i = rel.lastIndexOf("/"); i > 0; i = rel.lastIndexOf("/", i - 1))
    if (skipped.has(rel.slice(0, i))) return true;
  return false;
}

/**
 * Removes `host` bottom up as the rules allow, each entry by itself; a path changed on the
 * machine meanwhile stays (a conflict). True when it is gone.
 */
function removeTree(
  ctx: OverlayMergeContext,
  s: RootState,
  rel: string,
  host: string,
  info: BigIntStats,
): boolean {
  const kind = kindOf(info);
  if (isConflict(ctx, s, rel, info) && kind !== "directory") {
    ctx.conflict(host, undefined);
    return false;
  }
  let empty = true;
  if (kind === "directory") {
    const names = atPinned(host, () => readdirSync("."));
    for (const name of names) {
      const childRel = `${rel}/${name}`;
      const child = join(host, name);
      const childInfo = atPinned(host, () => lstatOrUndefined(name));
      if (childInfo && !removeTree(ctx, s, childRel, child, childInfo)) empty = false;
    }
  }
  if (!s.policy.allows(host, "unlink", kind)) {
    // a directory the rules keep stays, empty or not (on macOS git's rmdir fails silently too)
    if (kind !== "directory") ctx.drop(host, "the device's write rules refuse its removal");
    return false;
  }
  if (!empty) return false;
  atPinned(dirname(host), () => {
    const now = lstatOrUndefined(basename(host));
    if (!now) return;
    if (now.ino !== info.ino) throw new MergeRace(host);
    if (now.isDirectory()) rmdirSync(basename(host));
    else unlinkSync(basename(host));
  });
  s.records.set(rel, { absent: true });
  s.merged.delete(rel);
  return true;
}

/** A removal by the command (a whiteout, or a merged path gone from the upper layer). */
function applyRemoval(ctx: OverlayMergeContext, s: RootState, rel: string, host: string): void {
  const existing = atPinned(dirname(host), () => lstatOrUndefined(basename(host)));
  if (!existing) {
    s.records.set(rel, { absent: true });
    return;
  }
  removeTree(ctx, s, rel, host, existing);
}

/**
 * Writes the upper entry `e` of `s` at `target`: a temporary name in the pinned parent, then a
 * rename there in a second pinned block. The parent's descriptor, taken in the first block, takes
 * the temporary name back if the parent moved meanwhile (Linux: `/proc/self/fd`).
 */
async function placeEntry(
  ctx: OverlayMergeContext,
  s: RootState,
  e: Listed,
  target: string,
): Promise<BigIntStats | undefined> {
  const parent = dirname(target);
  const name = basename(target);
  const temp = `.capybara-merge-${randomBytes(8).toString("hex")}`;
  let src: number | undefined;
  let dst: number | undefined;
  let dirFd: number | undefined;
  let made = false;
  try {
    if (e.t !== "l") {
      const upperPath = join(s.upper, e.p);
      src = atPinned(dirname(upperPath), () =>
        openSync(
          basename(upperPath),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        ),
      );
      if (!fstatSync(src).isFile()) throw new MergeRace(target);
    }
    atPinned(parent, () => {
      dirFd = openSync(".", constants.O_RDONLY | constants.O_DIRECTORY);
      if (e.t === "l") symlinkSync(e.l as string, temp);
      else
        dst = openSync(
          temp,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
      made = true;
    });
    if (src !== undefined && dst !== undefined) {
      await copyFd(src, dst, fstatSync(src).size);
      fchmodSync(dst, (e.m ?? 0o644) & 0o777);
    }
    const ours = lstatSync(`/proc/self/fd/${dirFd}/${temp}`, { bigint: true }).ino;
    ctx.seams?.beforeRename?.(target);
    return atPinned(parent, () => {
      if (lstatOrUndefined(temp)?.ino !== ours) throw new MergeRace(target);
      if (lstatOrUndefined(name)?.isDirectory()) throw new MergeRace(target);
      renameSync(temp, name);
      made = false;
      return lstatOrUndefined(name);
    });
  } finally {
    if (made && dirFd !== undefined)
      try {
        unlinkSync(`/proc/self/fd/${dirFd}/${temp}`);
      } catch {}
    for (const fd of [src, dst, dirFd]) if (fd !== undefined) closeSync(fd);
  }
}

/** A directory of the upper layer. False when it and what lies beneath it are dropped. */
async function mergeDirectory(
  ctx: OverlayMergeContext,
  s: RootState,
  e: Listed,
  host: string,
  kept: Set<string>,
  madeDirs: string[],
): Promise<boolean> {
  const existing = atPinned(dirname(host), () => lstatOrUndefined(basename(host)));
  if (existing?.isDirectory()) {
    // an opaque directory replaces the machine's: what the command does not have goes
    if (e.o) {
      const names = atPinned(host, () => readdirSync("."));
      for (const name of names)
        if (!kept.has(name)) applyRemoval(ctx, s, `${e.p}/${name}`, join(host, name));
    }
    return true;
  }
  if (existing && !removeTree(ctx, s, e.p, host, existing)) {
    ctx.drop(host, "the machine holds something else there that may not be removed");
    return false;
  }
  if (!s.policy.allows(host, "create", "directory")) {
    ctx.drop(host, "the device's write rules refuse it");
    return false;
  }
  atPinned(dirname(host), () => {
    try {
      mkdirSync(basename(host), 0o700);
    } catch (err) {
      if (errnoOf(err) !== "EEXIST") throw err;
      if (!lstatSync(basename(host)).isDirectory()) throw new MergeRace(host);
    }
  });
  s.merged.add(e.p);
  s.newDirModes.set(e.p, e.m ?? 0o755);
  madeDirs.push(e.p);
  return true;
}

/** A file or link of the upper layer. */
async function mergeLeaf(
  ctx: OverlayMergeContext,
  s: RootState,
  e: Listed,
  host: string,
): Promise<void> {
  const kind: WriteKind = e.t === "l" ? "symlink" : "file";
  if (kind === "symlink" && linkReachesUnvetted(host, e.l as string, ctx.unvetted, s.anyCase)) {
    ctx.drop(host, "a link into a .git or into the command's own temporary places");
    return;
  }
  const existing = atPinned(dirname(host), () => lstatOrUndefined(basename(host)));
  const op: WriteOp = existing?.isFile() && kind === "file" ? "write" : "create";
  const refused =
    !s.policy.allows(host, op, kind) ||
    (existing !== undefined &&
      op === "create" &&
      !s.policy.allows(host, "unlink", kindOf(existing)));
  if (refused) {
    ctx.drop(host, "the device's write rules refuse it");
    return;
  }
  if (s.conflictCopies.has(e.p) || isConflict(ctx, s, e.p, existing)) {
    const copy =
      s.conflictCopies.get(e.p) ?? `${host}${CONFLICT_MARK}${randomBytes(4).toString("hex")}`;
    if (!s.policy.allows(copy, "create", kind)) {
      ctx.drop(host, "changed on the machine meanwhile, and its conflict copy's name is protected");
      return;
    }
    s.conflictCopies.set(e.p, copy);
    await placeEntry(ctx, s, e, copy);
    ctx.conflict(host, copy);
    return;
  }
  if (existing?.isDirectory() && !removeTree(ctx, s, e.p, host, existing)) {
    ctx.drop(host, "the machine holds a directory there that may not be removed");
    return;
  }
  const placed = await placeEntry(ctx, s, e, host);
  s.records.set(e.p, recordOf(placed));
  s.merged.add(e.p);
}

async function applyListedEntry(
  ctx: OverlayMergeContext,
  s: RootState,
  e: Listed,
  host: string,
  children: ReadonlyMap<string, Set<string>>,
  madeDirs: string[],
): Promise<void> {
  const skipped = s.droppedDirs;
  switch (e.t) {
    case "d": {
      const done = await mergeDirectory(ctx, s, e, host, children.get(e.p) ?? new Set(), madeDirs);
      if (!done) skipped.add(e.p);
      break;
    }
    case "f":
    case "l":
      await mergeLeaf(ctx, s, e, host);
      break;
    case "w":
      applyRemoval(ctx, s, e.p, host);
      break;
    case "u":
      ctx.drop(host, "the command made it unreadable");
      skipped.add(e.p);
      break;
    case "x":
      ctx.drop(host, "its name is not UTF-8");
      skipped.add(e.p);
      break;
    default:
      // sockets, pipes, devices: nothing to copy
      break;
  }
}

function removeDisappearedEntries(
  ctx: OverlayMergeContext,
  s: RootState,
  present: ReadonlySet<string>,
): void {
  // what an earlier merge put on the machine and the command has removed since (no whiteout:
  // a path made during the command leaves none), deepest first
  for (const rel of [...s.merged].sort((a, b) => b.length - a.length)) {
    if (present.has(rel)) continue;
    s.merged.delete(rel);
    s.seen.delete(rel);
    try {
      applyRemoval(ctx, s, rel, join(s.root, rel));
    } catch (err) {
      if (!(err instanceof MergeRace) && !isMissing(err) && errnoOf(err) !== "ENAMETOOLONG")
        throw err;
    }
  }
}

function applyNewDirModes(s: RootState, madeDirs: string[]): void {
  // the modes of the new directories, deepest first; the owner keeps every right on them, so a
  // later merge can still write beneath
  for (const rel of madeDirs.sort((a, b) => b.length - a.length)) {
    const mode = s.newDirModes.get(rel);
    if (mode === undefined) continue;
    const host = join(s.root, rel);
    try {
      atPinned(dirname(host), () => {
        const fd = openSync(
          basename(host),
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          fchmodSync(fd, (mode & 0o777) | 0o700);
        } finally {
          closeSync(fd);
        }
      });
    } catch {
      // gone or swapped meanwhile: nothing to set
    }
  }
}

export async function applyRootEntries(
  ctx: OverlayMergeContext,
  s: RootState,
  entries: Listed[],
): Promise<void> {
  const present = new Set(entries.map((e) => e.p));
  const children = buildChildNames(entries);
  const skipped = s.droppedDirs;
  const madeDirs: string[] = [];
  for (const [n, e] of entries.entries()) {
    if (n % 256 === 255) await new Promise((r) => setImmediate(r));
    if (isUnderDropped(skipped, e.p)) continue;
    const sig = `${e.t}:${e.o ?? ""}:${e.i}:${e.mt}:${e.ct}:${e.s}:${e.l ?? ""}`;
    if (s.seen.get(e.p) === sig) continue;
    skipped.delete(e.p);
    const host = join(s.root, e.p);
    try {
      await applyListedEntry(ctx, s, e, host, children, madeDirs);
    } catch (err) {
      if (errnoOf(err) === "ENAMETOOLONG") ctx.drop(host, "its path is too long to merge");
      else if (err instanceof MergeRace || isMissing(err))
        ctx.drop(host, "the path changed on the machine during the merge");
      else throw err;
      if (e.t === "d") skipped.add(e.p);
    }
    s.seen.set(e.p, sig);
  }
  removeDisappearedEntries(ctx, s, present);
  applyNewDirModes(s, madeDirs);
}
