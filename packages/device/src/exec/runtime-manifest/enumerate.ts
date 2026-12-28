import type { BigIntStats } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  type ClosureStager,
  fileIdentity,
  type InstalledDirRecord,
  type InstalledFileRecord,
} from "../runtime-source.js";
import {
  checkEntries,
  type ManifestEntry,
  type ManifestLayout,
  RuntimeManifestError,
  readRegularFile,
  sha256,
  textEntry,
} from "./format.js";
import { moduleImports } from "./imports.js";

/** What one enumeration saw, for staging and the launch-time identity checks. */
export interface Observed {
  files: InstalledFileRecord[];
  dirs: InstalledDirRecord[];
  /** The first runtime package's entry module, as `[package id, package-relative path]`. */
  entry?: { id: string; rel: string };
  stager?: ClosureStager;
  /**
   * The runtime files the shipped manifest marks executable: what the stager makes 0500. Absent
   * (the build, which writes the manifest): the installed file's owner execute bit decides.
   */
  executables?: ReadonlySet<string>;
}

type FileRecorder = (
  path: string,
  stat: BigIntStats,
  bytes: Uint8Array,
) => { size: number; sha256: string };

interface PendingPackage {
  spec: string;
  from: string;
  parent?: string;
  entry?: boolean;
}

interface PackageJsonShape {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

async function packageRootOf(file: string): Promise<{ root: string; name: string }> {
  let dir = dirname(file);
  for (;;) {
    try {
      const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as {
        name?: unknown;
      };
      if (typeof pkg.name === "string") return { root: dir, name: pkg.name };
    } catch {}
    const up = dirname(dir);
    if (up === dir) throw new RuntimeManifestError(`No package owns ${file}`);
    dir = up;
  }
}

const logical = (prefix: string, root: string, file: string) => {
  const rel = relative(root, file);
  if (rel.startsWith("..") || rel === "") throw new RuntimeManifestError(`${file} escapes ${root}`);
  return `${prefix}/${rel.split(sep).join("/")}`;
};

/**
 * Every regular file of a package (its own nested node_modules excluded); links are refused.
 * Each walked directory is recorded with an identity taken around its listing, so an entry added
 * while it is listed fails here, and one added later shows at launch.
 */
async function packageFiles(root: string, dirs: InstalledDirRecord[]): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    const before = await lstat(dir, { bigint: true });
    const entries = await readdir(dir, { withFileTypes: true });
    const after = await lstat(dir, { bigint: true });
    if (!after.isDirectory() || fileIdentity(after) !== fileIdentity(before))
      throw new RuntimeManifestError(`${dir} changed while it was verified`);
    dirs.push({
      path: dir,
      identity: fileIdentity(after),
      names: entries
        .map((e) => e.name)
        .filter((n) => n !== "node_modules")
        .sort(),
    });
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") await walk(p);
      } else if (e.isFile()) out.push(p);
      else throw new RuntimeManifestError(`${p} is not a regular file`);
    }
  };
  await walk(root);
  return out;
}

function enqueueHelperSpec(
  spec: string,
  file: string,
  name: string,
  queue: string[],
  thirdParty: { spec: string; from: string }[],
): void {
  if (spec.startsWith("node:")) return;
  if (spec.startsWith("./") || spec.startsWith("../")) {
    queue.push(resolve(dirname(file), spec));
    return;
  }
  if (spec.startsWith("@capybara-hq/")) {
    queue.push(createRequire(file).resolve(spec));
    return;
  }
  // a third-party package the helpers load: covered whole, with its dependency closure
  const parts = spec.split("/");
  const pkg = spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string);
  if (!pkg || pkg.startsWith(".") || pkg.startsWith("/"))
    throw new RuntimeManifestError(`${name} imports ${spec}, which the manifest does not cover`);
  thirdParty.push({ spec: pkg, from: dirname(file) });
}

async function enumerateHelpers(
  layout: ManifestLayout,
  packageRoot: string,
  record: FileRecorder,
): Promise<{
  helpers: Map<string, ManifestEntry>;
  thirdParty: { spec: string; from: string }[];
}> {
  const helpers = new Map<string, ManifestEntry>();
  const dynamicImports = new Map(Object.entries(layout.dynamicImports ?? {}));
  const queue = layout.helperModules.map((m) => join(packageRoot, m));
  const visited = new Set<string>();
  const thirdParty: { spec: string; from: string }[] = [];
  while (queue.length) {
    const file = await realpath(queue.pop() as string).catch(() => {
      throw new RuntimeManifestError("A helper module of the closure is missing");
    });
    if (visited.has(file)) continue;
    visited.add(file);
    const owner = await packageRootOf(file);
    if (owner.root === packageRoot) owner.name = "";
    const name = owner.name
      ? logical(`node_modules/${owner.name}`, owner.root, file)
      : logical("package", owner.root, file);
    const read = await readRegularFile(file);
    const { size, sha256: hash } = record(file, read.stat, read.bytes);
    helpers.set(name, [name, size, hash]);
    if (!file.endsWith(".js") && !file.endsWith(".mjs")) continue;
    const specs = moduleImports(await readFile(file, "utf8"), name, dynamicImports.get(name));
    for (const spec of specs) enqueueHelperSpec(spec, file, name, queue, thirdParty);
  }
  for (const [name, text] of Object.entries(layout.inline))
    helpers.set(name, textEntry(name, text));
  return { helpers, thirdParty };
}

async function resolvePackageManifest(spec: string, from: string): Promise<string> {
  const req = createRequire(join(from, "package.json"));
  try {
    return await realpath(req.resolve(`${spec}/package.json`));
  } catch {
    // packages whose exports hide package.json: resolve the entry and walk up
    const entry = await realpath(req.resolve(spec)).catch(() => {
      throw new RuntimeManifestError(`Runtime package ${spec} is not installed`);
    });
    return join((await packageRootOf(entry)).root, "package.json");
  }
}

async function resolvePackageEntry(
  spec: string,
  from: string,
  root: string,
  existingId: string | undefined,
): Promise<{ id: string; rel: string }> {
  const main = await realpath(createRequire(join(from, "package.json")).resolve(spec)).catch(() => {
    throw new RuntimeManifestError(`Runtime package ${spec} has no entry module`);
  });
  const rel = relative(root, main);
  if (rel.startsWith("..") || rel === "")
    throw new RuntimeManifestError(`The entry of ${spec} is outside its package`);
  return { id: existingId ?? "", rel: rel.split(sep).join("/") };
}

function assertNoUnpinnedDeps(id: string, pkg: PackageJsonShape): void {
  // only declared dependencies are staged as links inside the copy; a peer or optional one
  // would be resolved wherever Node finds it, outside the verified closure
  if (Object.keys(pkg.peerDependencies ?? {}).length)
    throw new RuntimeManifestError(
      `${id} declares peerDependencies, which the runtime closure cannot pin; it cannot be verified`,
    );
  if (Object.keys(pkg.optionalDependencies ?? {}).length)
    throw new RuntimeManifestError(
      `${id} declares optionalDependencies, which the runtime closure cannot pin; it cannot be verified`,
    );
}

async function recordPackageFiles(
  root: string,
  id: string,
  runtime: Map<string, ManifestEntry>,
  seen: Observed,
  record: FileRecorder,
): Promise<void> {
  const meta = `meta/${id}`;
  runtime.set(meta, textEntry(meta, id));
  for (const file of await packageFiles(root, seen.dirs)) {
    const name = logical(`node_modules/${id}`, root, file);
    const read = await readRegularFile(file);
    const { size, sha256: hash } = record(file, read.stat, read.bytes);
    const executable = seen.executables
      ? seen.executables.has(name)
      : (read.stat.mode & 0o100n) !== 0n;
    runtime.set(name, executable ? [name, size, hash, 1] : [name, size, hash]);
    // staged from the very bytes just hashed, with the mode the manifest names
    await seen.stager?.file(id, name.slice(`node_modules/${id}/`.length), read.bytes, executable);
  }
}

async function enumerateRuntimePackages(
  layout: ManifestLayout,
  packageRoot: string,
  thirdParty: { spec: string; from: string }[],
  seen: Observed,
  record: FileRecorder,
): Promise<Map<string, ManifestEntry>> {
  const runtime = new Map<string, ManifestEntry>();
  const runtimeRoots = new Map<string, string>();
  const pending: PendingPackage[] = [
    ...thirdParty,
    // resolved from where the worker runs (dist/exec), so a bundled dist/node_modules wins
    ...layout.runtimePackages.map((spec, i) => ({
      spec,
      from: join(packageRoot, dirname(layout.helperModules[0] ?? "package.json")),
      entry: i === 0,
    })),
  ];
  const dependencies: { parent: string; spec: string; root: string }[] = [];
  while (pending.length) {
    const { spec, from, parent, entry } = pending.pop() as PendingPackage;
    const manifest = await resolvePackageManifest(spec, from);
    const root = dirname(manifest);
    if (parent) dependencies.push({ parent, spec, root });
    if (entry) seen.entry = await resolvePackageEntry(spec, from, root, runtimeRoots.get(root));
    if (runtimeRoots.has(root)) continue;
    const pkg = JSON.parse(await readFile(manifest, "utf8")) as PackageJsonShape;
    if (pkg.name !== spec) throw new RuntimeManifestError(`${spec} resolved to ${pkg.name}`);
    const id = `${pkg.name}@${pkg.version}`;
    assertNoUnpinnedDeps(id, pkg);
    if ([...runtimeRoots.values()].includes(id))
      throw new RuntimeManifestError(
        `Two installed copies of ${id}; the manifest cannot name both`,
      );
    runtimeRoots.set(root, id);
    if (entry && seen.entry) seen.entry.id = id;
    await recordPackageFiles(root, id, runtime, seen, record);
    for (const dep of Object.keys(pkg.dependencies ?? {}))
      pending.push({ spec: dep, from: root, parent: id });
  }
  for (const d of dependencies) {
    const to = runtimeRoots.get(d.root);
    if (!to) throw new RuntimeManifestError(`${d.spec} was resolved but not enumerated`);
    await seen.stager?.dependency(d.parent, d.spec, to);
  }
  return runtime;
}

export async function enumerate(
  layout: ManifestLayout,
  seen: Observed,
): Promise<{ runtime: ManifestEntry[]; helpers: ManifestEntry[] }> {
  const record: FileRecorder = (path, stat, bytes) => {
    const entry = {
      path,
      identity: fileIdentity(stat),
      size: bytes.byteLength,
      sha256: sha256(bytes),
    };
    seen.files.push(entry);
    return entry;
  };
  const packageRoot = await realpath(layout.packageRoot);
  const { helpers, thirdParty } = await enumerateHelpers(layout, packageRoot, record);
  const runtime = await enumerateRuntimePackages(layout, packageRoot, thirdParty, seen, record);
  return {
    runtime: checkEntries([...runtime.values()]),
    helpers: checkEntries([...helpers.values()]),
  };
}

/**
 * The installed runtime and helper entries for `layout`, hashed from the files on disk. Helper
 * entries: the static import closure of the helper modules (into `@capybara-hq/*` packages), plus
 * the inline sources. Runtime entries: every file of each runtime package and its production
 * dependency closure, plus a version entry per package.
 */
export async function enumerateInstalled(
  layout: ManifestLayout,
): Promise<{ runtime: ManifestEntry[]; helpers: ManifestEntry[] }> {
  return enumerate(layout, { files: [], dirs: [] });
}
