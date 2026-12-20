import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync, realpathSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  HOST_PROVIDED_PACKAGES,
  isSafePackagePath,
  PLUGIN_MANIFEST_FILE,
} from "@capybara-hq/plugin-sdk";
import { packagePath } from "../packages/tgz.js";
import { type ExtensionPackageLimits, extractExtensionPackage } from "./package.js";
import { type PackageFileDigests, reviewedPackageFiles } from "./package-files.js";

/**
 * 把内容寻址的插件包同步到本副本的本地目录（C13）：`<dir>/<name>/<sha256 前 16 位>/`。
 *
 * - Every sync reads the package (`blobs.get` checks its sha256) and derives its file digests. A
 *   root in place is reused only when its files equal those digests ({@link MARKER} is only the
 *   completeness record; it binds nothing by itself), so a tampered or swapped root is unpacked
 *   again from the verified bytes.
 * - Otherwise unpack the verified bytes into a sibling temporary directory, write the host
 *   package links and the marker, then rename it in. Concurrent processes on the same machine each unpack into their own
 *   temporary directory; when the rename finds a root in place, a complete one is used as is and
 *   never moved (a peer may be reading it), and only an incomplete one is moved aside atomically
 *   and deleted (never removed in place, see {@link clearBrokenRoot}) before one more rename.
 * - `node_modules/` 下为 {@link HOST_PROVIDED_PACKAGES} 建指向宿主副本的符号链接：插件 import 的 SDK 与 zod
 *   就是内核用的那一份（同一模块实例）。插件目录不在宿主 `node_modules` 的上游，别的包一概解析不到。
 */

/** 从包存储取到的字节与安装记录的 sha256 不符。 */
export class PackageShaMismatchError extends Error {
  constructor(name: string, sha: string) {
    super(`package ${name}: downloaded bytes do not match sha256 ${sha}`);
    this.name = "PackageShaMismatchError";
  }
}

/** 解包完成后写入包根的校验文件（`wx` 写入：包里自带同名文件时同步失败）。 */
export const MARKER = ".capybara-package.json";

/** 插件名规则同清单（`defineExtension` 的 name 校验），用作目录名。 */
const EXTENSION_NAME_RE = /^[a-z][a-z0-9-]{1,40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export interface Marker {
  sha256: string;
  entry: string;
  /** 包内文件（相对包根） → sha256。 */
  files: Record<string, string>;
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** 从内核所在位置向上找 `node_modules/<pkg>`（与 Node 的解析路径一致，不看 exports / 条件），返回真实路径。 */
function hostPackageDir(pkg: string): string {
  let d = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = join(d, "node_modules", ...pkg.split("/"));
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    const up = dirname(d);
    if (up === d) throw new Error(`cannot find the host copy of ${pkg}`);
    d = up;
  }
}

let hostDirs: Map<string, string> | undefined;
/** 宿主提供的包 → 宿主副本目录（首次调用时解析；进程内只读）。 */
function hostPackageDirs(): Map<string, string> {
  hostDirs ??= new Map(HOST_PROVIDED_PACKAGES.map((p) => [p, hostPackageDir(p)]));
  return hostDirs;
}

/**
 * Whether a root in place is complete and is the reviewed package: its marker names `sha`, its
 * file list and digests equal `reviewed` (derived from the package bytes verified against `sha`,
 * never from the marker), every file's content matches, and the host package links are there.
 * The marker alone binds nothing (it is written into the same root): a root unpacked from another
 * archive with a self-consistent marker does not match `reviewed` and is never reused.
 *
 * The tree is walked with `lstat` ({@link walkRoot}): a symbolic link is allowed only as exactly
 * one host package link whose target is that host copy ({@link hostPackageDirs}); any other link
 * (a planted `node_modules/@capybara-hq/plugin-sdk`, a `migrations/9999_x.sql` pointing elsewhere)
 * and any FIFO, socket or device make the root not intact, so it is unpacked again.
 *
 * An intact root is still read again later: an in-process import loads the files after this
 * check (hash, then import), so a write between the two is not caught here (see
 * {@link freezeFiles} for the limit and the real fix, a cache the kernel's account cannot write).
 */
async function intact(
  root: string,
  sha: string,
  reviewed: PackageFileDigests,
): Promise<Marker | undefined> {
  let tree: RootTree;
  try {
    tree = await walkRoot(root);
  } catch {
    return undefined;
  }
  if (tree.special) return undefined;
  const hosts = hostPackageDirs();
  if (tree.links.size !== hosts.size) return undefined;
  for (const [pkg, target] of hosts) {
    if (tree.links.get(["node_modules", ...pkg.split("/")].join("/")) !== target) return undefined;
  }
  if (!tree.files.has(MARKER)) return undefined;
  let marker: Marker;
  try {
    marker = JSON.parse(await readRegular(join(root, MARKER), "utf8")) as Marker;
  } catch {
    return undefined;
  }
  if (marker.sha256 !== sha || typeof marker.files !== "object" || !marker.files) return undefined;
  if (typeof marker.entry !== "string" || !Object.hasOwn(marker.files, marker.entry))
    return undefined;
  const listed = Object.entries(marker.files);
  if (listed.length !== reviewed.size || listed.some(([path, d]) => reviewed.get(path) !== d))
    return undefined;
  // the regular files in the tree are exactly the reviewed ones (and the marker)
  if (tree.files.size !== reviewed.size + 1) return undefined;
  for (const [path, digest] of reviewed) {
    if (!isSafePackagePath(path) || !tree.files.has(path)) return undefined;
    try {
      if (sha256(await readRegular(join(root, path))) !== digest) return undefined;
    } catch {
      return undefined;
    }
  }
  return marker;
}

interface RootTree {
  /** Regular files (relative, `/`-separated). */
  files: Set<string>;
  /** Symbolic links (relative path -> link target). */
  links: Map<string, string>;
  /** Whether the tree holds anything other than directories, regular files and links. */
  special: boolean;
}

/** Walks a root with `lstat` semantics: links are recorded, never followed. */
async function walkRoot(root: string): Promise<RootTree> {
  const tree: RootTree = { files: new Set(), links: new Map(), special: false };
  const walk = async (sub: string): Promise<void> => {
    for (const name of await readdir(join(root, sub))) {
      const rel = sub === "" ? name : `${sub}/${name}`;
      const st = await lstat(join(root, rel));
      if (st.isSymbolicLink()) tree.links.set(rel, await readlink(join(root, rel)));
      else if (st.isDirectory()) await walk(rel);
      else if (st.isFile()) tree.files.add(rel);
      else tree.special = true;
    }
  };
  await walk("");
  return tree;
}

/** Reads a regular file without following a link at its last component. */
async function readRegular(path: string): Promise<Buffer>;
async function readRegular(path: string, encoding: "utf8"): Promise<string>;
async function readRegular(path: string, encoding?: "utf8"): Promise<Buffer | string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error(`${path} is not a regular file`);
    return encoding ? file.readFile(encoding) : file.readFile();
  } finally {
    await file.close();
  }
}

/**
 * Makes every regular file of an unpacked root read-only (0444) before it is renamed in, so a
 * stray write by this account fails instead of changing a reviewed file. Directories stay
 * writable by the owner: a broken root is still moved aside and deleted ({@link clearBrokenRoot}),
 * and an operator or a test can remove the cache with a plain recursive delete.
 *
 * Why 0444 files but writable directories: 0555 directories would make every recursive delete
 * of the cache (an operator emptying `extensionHost.dir`, a test's cleanup, `rm -rf`) fail with
 * EACCES, while adding nothing against the kernel's own account, which can chmod them back; a
 * planted file in a writable directory is caught by {@link intact}, `stagePackage` and
 * `readMigrationFiles`.
 *
 * Limit: this is no boundary against code running as the kernel's own account, which can chmod
 * the files back. An in-process extension's import still reads the files after they were hashed:
 * the hash-then-import race is inherent to loading a module from a directory this account can
 * write. The real fix is a package cache the kernel's account cannot write (unpacked by another
 * account, or mounted read-only). What reaches an isolated child or the migrator is checked again
 * against the reviewed digests at that point (`stagePackage`, `readMigrationFiles`).
 */
async function freezeFiles(root: string): Promise<void> {
  for (const file of (await walkRoot(root)).files) await chmod(join(root, file), 0o444);
}

/** Every regular file under a directory (relative, `/`-separated; links are not followed). */
async function listFiles(root: string): Promise<string[]> {
  return [...(await walkRoot(root)).files];
}

/**
 * 同步一个包到本地并返回 entry 的 file URL（见文件头）。`limits` 与安装时校验用同一组（`packages.maxBytes`），
 * 缺省按包自身大小。名字、sha256 不合法或取到的字节与 sha256 不符时抛错，不落盘。
 */
export async function syncPackage(
  dir: string,
  name: string,
  sha: string,
  blobs: { get(sha256: string): Promise<Uint8Array> },
  limits?: ExtensionPackageLimits,
): Promise<string> {
  if (!EXTENSION_NAME_RE.test(name)) throw new Error(`invalid plugin name "${name}"`);
  if (!SHA256_RE.test(sha)) throw new Error(`invalid package sha256 "${sha}"`);
  const base = join(resolvePath(dir), name);
  const root = join(base, sha.slice(0, 16));
  const urlOf = (m: Marker) => pathToFileURL(join(root, ...m.entry.split("/"))).href;

  // The package bytes are read (and verified) on every sync, a reused root included: only they
  // say which files the root must hold (`intact`).
  const bytes = await blobs.get(sha);
  if (sha256(bytes) !== sha) throw new PackageShaMismatchError(name, sha);
  const unpackLimits = limits ?? { maxBytes: bytes.byteLength };
  const reviewed = await reviewedPackageFiles(name, bytes, { sha256: sha }, unpackLimits);
  const existing = await intact(root, sha, reviewed);
  if (existing) {
    // a directory synced before 0.1.0 is complete but in the old format: refuse it the same way
    await extensionEntryOf(root, name);
    return urlOf(existing);
  }

  await mkdir(base, { recursive: true, mode: 0o755 });
  const tmp = join(base, `.tmp-${sha.slice(0, 16)}-${randomBytes(4).toString("hex")}`);
  try {
    await extractExtensionPackage(bytes, tmp, unpackLimits);
    const entry = await extensionEntryOf(tmp, name);
    const files: Record<string, string> = {};
    for (const f of await listFiles(tmp)) files[f] = sha256(await readFile(join(tmp, f)));
    if (!Object.hasOwn(files, entry)) throw new Error(`package ${name}: entry ${entry} not found`);
    for (const [pkgName, target] of hostPackageDirs()) {
      const link = join(tmp, "node_modules", ...pkgName.split("/"));
      await mkdir(dirname(link), { recursive: true, mode: 0o755 });
      await symlink(target, link, "dir");
    }
    const marker: Marker = { sha256: sha, entry, files };
    await writeFile(join(tmp, MARKER), JSON.stringify(marker), { flag: "wx", mode: 0o644 });
    await freezeFiles(tmp);
    // Swap in: rename first. A root already in place (another process on this volume swapped in
    // the same sha, maybe while we unpacked) is used as is when complete and never leaves its
    // place: that process may be reading it right now (listing migrations, importing). Only a
    // root found incomplete is moved aside, then the rename is tried once more.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, root);
        return urlOf(marker);
      } catch (e) {
        const other = await intact(root, sha, reviewed);
        if (other) return urlOf(other);
        if (attempt > 0) throw e;
        const restored = await clearBrokenRoot(root, sha, reviewed);
        if (restored) return urlOf(restored);
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * The extension entry (relative to the package root) from the unpacked package's
 * `.capybara-plugin/plugin.json`. A package without plugin.json fails with an ordinary
 * error (the host records it as the replica's failure instead of loading).
 */
async function extensionEntryOf(root: string, name: string): Promise<string> {
  const read = async (path: string): Promise<unknown> => {
    try {
      return JSON.parse(await readFile(join(root, ...path.split("/")), "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  };
  const manifest = (await read(PLUGIN_MANIFEST_FILE)) as
    | { extension?: { entry?: unknown } }
    | undefined;
  if (manifest === undefined) {
    throw new Error(
      `package ${name}: ${PLUGIN_MANIFEST_FILE} is missing; a plugin package carries its manifest at that path (build it with \`capybara-plugin pack\`)`,
    );
  }
  const entry = manifest.extension?.entry;
  if (typeof entry !== "string" || !isSafePackagePath(packagePath(entry))) {
    throw new Error(`package ${name}: ${PLUGIN_MANIFEST_FILE} has no extension entry`);
  }
  return packagePath(entry);
}

/**
 * Gets a broken package root out of the way before the rename; called only on a root just found
 * incomplete. Never `rm` in place: another process on the same volume may have renamed its complete
 * directory in after our `intact` check. The root is
 * renamed aside atomically and checked again there: if it turns out complete, it is put back (or,
 * when yet another process filled the root meanwhile, that one is used) and returned; otherwise the
 * moved-aside copy is deleted. Exported for tests.
 */
export async function clearBrokenRoot(
  root: string,
  sha: string,
  reviewed: PackageFileDigests,
): Promise<Marker | undefined> {
  if (!(await exists(root))) return undefined;
  const aside = join(dirname(root), `.old-${sha.slice(0, 16)}-${randomBytes(4).toString("hex")}`);
  try {
    await rename(root, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const moved = await intact(aside, sha, reviewed);
    if (!moved) return undefined;
    try {
      await rename(aside, root);
      return moved;
    } catch {
      return await intact(root, sha, reviewed);
    }
  } finally {
    await rm(aside, { recursive: true, force: true }).catch(() => {});
  }
}

const exists = async (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

/** `syncPackage` 返回的 entry URL 对应的包根目录（去掉 entry 的各段）。 */
export function packageRootOf(entryUrl: string, entry: string): string {
  const file = fileURLToPath(entryUrl);
  const root = resolvePath(file, ...entry.split("/").map(() => ".."));
  const rel = relative(root, file);
  if (rel.startsWith("..") || rel.split(sep).join("/") !== entry) {
    throw new Error(`entry ${entry} is not inside ${root}`);
  }
  return root;
}
