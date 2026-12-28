import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { fileIdentity } from "../runtime-source.js";

/**
 * Canonical installed-byte manifest, version 1 (permission runtime cutover B4). The package build
 * emits `dist/runtime-manifest.json` from the exact emitted/installed assets
 * (`tools/runtime-manifest.ts`); at bind time the device enumerates and hashes the installed bytes
 * again, from locations it resolves itself, and attests only when they equal the shipped
 * manifest. Nothing here is ever taken from a wire request.
 */

/**
 * One file: its logical name, byte length and sha256; a runtime file that must be executable
 * (the sandbox runtime's vendored `apply-seccomp` helpers) carries a fourth element, `1`. The
 * mark comes from the build, where the files keep the modes their packages shipped: a packed
 * tarball does not (`pnpm pack` marks only `bin` entries executable), so the device stages the
 * verified copy with the mode the manifest names, never the installed file's.
 */
export type ManifestEntry =
  | readonly [logicalName: string, byteLength: number, sha256: string]
  | readonly [logicalName: string, byteLength: number, sha256: string, executable: 1];

export const MANIFEST_FILE = "runtime-manifest.json";

export interface ShippedManifest {
  version: 1;
  runtime: ManifestEntry[];
  helpers: ManifestEntry[];
}

export class RuntimeManifestError extends Error {
  override name = "RuntimeManifestError";
}

export interface EnvironmentFacts {
  /** Where the trusted helpers' interpreter and shell are: this host, or the pinned image. */
  place: "host" | "image";
  platform: string;
  arch: string;
  osBuild: string;
  effectiveUid: number;
  nodeRealPath: string;
  nodeSha256: string;
  nodeVersion: string;
  pythonRealPath: string;
  pythonSha256: string;
  pythonVersion: string;
  shellRealPath: string;
  shellSha256: string;
  providerImageDigest: string | null;
  interpreterLibraryEntries: ManifestEntry[];
  environmentBoundaryDigest: string;
}

/** Where the trusted closure starts; fixed for the shipped program, injectable for owned fixtures. */
export interface ManifestLayout {
  /** The device package root (holding `dist/`). */
  packageRoot: string;
  /** Emitted modules whose static import closure forms the helper set (package-relative). */
  helperModules: readonly string[];
  /** Packages whose installed files and dependency closure form the runtime set. */
  runtimePackages: readonly string[];
  /** Logical inline sources (constant strings executed by helpers), by logical name. */
  inline: Readonly<Record<string, string>>;
  /**
   * Known non-literal dynamic imports, by helper logical name: each exact expression must load
   * a runtime package (covered by the runtime entries). Any other one fails the enumeration.
   */
  dynamicImports?: Readonly<Record<string, readonly string[]>>;
}

export const sha256 = (bytes: string | Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const LOGICAL = /^[\x21-\x7e]+$/;

function compareCodePoint(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function checkEntries(entries: readonly ManifestEntry[]): ManifestEntry[] {
  const seen = new Set<string>();
  for (const e of entries) {
    if (!Array.isArray(e) || (e.length !== 3 && e.length !== 4))
      throw new RuntimeManifestError("Invalid entry arity");
    const [name, size, hash] = e;
    if (e.length === 4 && e[3] !== 1)
      throw new RuntimeManifestError(`Invalid executable mark for ${name}`);
    if (
      typeof name !== "string" ||
      !LOGICAL.test(name) ||
      name.startsWith("/") ||
      name.endsWith("/") ||
      name.includes("\\") ||
      name.split("/").some((p) => p === "" || p === "." || p === "..")
    )
      throw new RuntimeManifestError(`Invalid logical name ${JSON.stringify(name)}`);
    if (!Number.isSafeInteger(size) || size < 0)
      throw new RuntimeManifestError(`Invalid byte length for ${name}`);
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))
      throw new RuntimeManifestError(`Invalid sha256 for ${name}`);
    if (seen.has(name)) throw new RuntimeManifestError(`Duplicate logical name ${name}`);
    seen.add(name);
  }
  // code-point order (ASCII names), never locale order
  return [...entries].sort(([a], [b]) => compareCodePoint(a, b));
}

/** UTF-8 JSON of `[1, kind, sortedEntries]`, no whitespace. */
export function canonicalManifest(
  kind: "runtime" | "helpers",
  entries: readonly ManifestEntry[],
): string {
  return JSON.stringify([1, kind, checkEntries(entries)]);
}

export const manifestHash = (kind: "runtime" | "helpers", entries: readonly ManifestEntry[]) =>
  sha256(canonicalManifest(kind, entries));

export function canonicalEnvironment(f: EnvironmentFacts): string {
  return JSON.stringify([
    2,
    "environment",
    f.place,
    f.platform,
    f.arch,
    f.osBuild,
    f.effectiveUid,
    f.nodeRealPath,
    f.nodeSha256,
    f.nodeVersion,
    f.pythonRealPath,
    f.pythonSha256,
    f.pythonVersion,
    f.shellRealPath,
    f.shellSha256,
    f.providerImageDigest,
    checkEntries(f.interpreterLibraryEntries),
    f.environmentBoundaryDigest,
  ]);
}

export const environmentHash = (f: EnvironmentFacts) => sha256(canonicalEnvironment(f));

/**
 * The bytes of one regular file read through its opened handle (no symlink at the last
 * component, identity checked against the path after the read), so a swap or a write during
 * hashing fails. The identity is the one the bytes belong to.
 */
export async function readRegularFile(path: string): Promise<{ bytes: Buffer; stat: BigIntStats }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((e) => {
    throw new RuntimeManifestError(`Cannot open ${path}: ${(e as Error).message}`);
  });
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new RuntimeManifestError(`${path} is not a regular file`);
    const bytes = await file.readFile();
    const after = await lstat(path, { bigint: true });
    if (
      !after.isFile() ||
      fileIdentity(after) !== fileIdentity(before) ||
      after.size !== BigInt(bytes.byteLength)
    )
      throw new RuntimeManifestError(`${path} changed while it was verified`);
    return { bytes, stat: before };
  } finally {
    await file.close();
  }
}

export async function hashRegularFile(path: string): Promise<{ size: number; sha256: string }> {
  const { bytes } = await readRegularFile(path);
  return { size: bytes.byteLength, sha256: sha256(bytes) };
}

export const textEntry = (name: string, text: string): ManifestEntry => {
  const bytes = Buffer.from(text, "utf8");
  return [name, bytes.byteLength, sha256(bytes)];
};

/** An entry without its executable mark: what the installed files are compared by. */
export const unmarked = (entries: readonly ManifestEntry[]): ManifestEntry[] =>
  entries.map((e) => [e[0], e[1], e[2]] as const);

/** Reads the shipped manifest beside the program (a regular file, never a link). */
export async function readShippedManifest(packageRoot: string): Promise<ShippedManifest> {
  const path = join(packageRoot, "dist", MANIFEST_FILE);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw new RuntimeManifestError("The installed program has no runtime manifest; reinstall it");
  });
  let raw: unknown;
  try {
    if (!(await file.stat()).isFile()) throw new RuntimeManifestError("Invalid runtime manifest");
    raw = JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
  const o = raw as Partial<ShippedManifest> | null;
  if (
    !o ||
    typeof o !== "object" ||
    Object.keys(o).sort().join() !== "helpers,runtime,version" ||
    o.version !== 1 ||
    !Array.isArray(o.runtime) ||
    !Array.isArray(o.helpers)
  )
    throw new RuntimeManifestError("Invalid runtime manifest");
  return { version: 1, runtime: checkEntries(o.runtime), helpers: checkEntries(o.helpers) };
}

export function firstDifference(
  want: readonly ManifestEntry[],
  got: readonly ManifestEntry[],
): string {
  const a = new Map(want.map((e) => [e[0], JSON.stringify(e)]));
  const b = new Map(got.map((e) => [e[0], JSON.stringify(e)]));
  for (const [name, v] of a)
    if (b.get(name) !== v) return b.has(name) ? `changed ${name}` : `missing ${name}`;
  for (const name of b.keys()) if (!a.has(name)) return `unexpected ${name}`;
  return "unknown difference";
}
