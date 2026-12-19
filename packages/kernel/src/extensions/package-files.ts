import { createHash } from "node:crypto";
import { type PackageTgzLimits, unpackPackageTgz } from "../packages/tgz.js";

/**
 * The files of a reviewed package: path (relative to the package root, `/`-separated) -> the
 * lowercase hex sha256 of its bytes. Derived only from archive bytes verified against the
 * revision's recorded digest ({@link reviewedPackageFiles}), never from the unpacked cache or its
 * marker, and held with the activation, outside the cache: the lane start checks the tree it
 * stages for the child against it (`stagePackage`), so a tampered cache never runs under the
 * reviewed identity.
 */
export type PackageFileDigests = ReadonlyMap<string, string>;

/** The archive bytes did not match the digest the revision was reviewed and recorded with. */
export class ReviewedPackageDigestError extends Error {
  constructor(name: string) {
    super(`package ${name}: the archive does not match its reviewed digest`);
    this.name = "ReviewedPackageDigestError";
  }
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * The file digests of `bytes`, after checking them against `expected`: the archive's recorded
 * sha256 (an install's package row, a configured archive's reviewed snapshot) and, when given,
 * its sha512 (the identity its grant is bound to). Throws {@link ReviewedPackageDigestError} on a
 * mismatch.
 */
export async function reviewedPackageFiles(
  name: string,
  bytes: Uint8Array,
  expected: { sha256: string; sha512?: string | undefined },
  limits: PackageTgzLimits,
): Promise<PackageFileDigests> {
  if (
    sha256(bytes) !== expected.sha256 ||
    (expected.sha512 !== undefined &&
      createHash("sha512").update(bytes).digest("hex") !== expected.sha512)
  )
    throw new ReviewedPackageDigestError(name);
  const files = new Map<string, string>();
  for (const file of await unpackPackageTgz(bytes, limits)) files.set(file.path, sha256(file.data));
  return files;
}
