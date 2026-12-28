import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { opendir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { HOST_PROVIDED_PACKAGES } from "@capybara-hq/plugin-sdk";
import { packPackageTgz } from "../../../packages/tgz.js";
import { writeFileExact } from "../../exact-mode.js";
import type { PackageFileDigests } from "../../package-files.js";
import { MARKER } from "../../sync.js";
import { MAX_STAGED_ARCHIVE, MAX_STAGED_UNPACKED } from "../engine-binds.js";
import { ExtensionSandboxError } from "./errors.js";

const MAX_PACKAGE_PATHS = 16_384;

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

class TamperedPackageError extends Error {}

interface StagingWalkState {
  directories: string[];
  files: Map<string, Uint8Array>;
  paths: number;
  size: number;
}

async function processPackageEntry(
  root: string,
  directory: string,
  entry: Dirent,
  reviewed: PackageFileDigests,
  trustedLinks: Set<string>,
  state: StagingWalkState,
): Promise<void> {
  if (++state.paths > MAX_PACKAGE_PATHS) throw new Error("too many package paths");
  const path = join(directory, entry.name);
  if (entry.isDirectory()) {
    state.directories.push(path);
    return;
  }
  if (!entry.isFile()) {
    if (entry.isSymbolicLink() && trustedLinks.has(path)) return;
    throw new Error("special package file");
  }
  if (path === MARKER) return;
  const data = await readFile(join(root, path));
  state.size += data.length;
  if (state.size > MAX_STAGED_UNPACKED) throw new Error("package too large");
  if (reviewed.get(path.split(sep).join("/")) !== sha256Hex(data)) {
    throw new TamperedPackageError("package file differs from the reviewed package");
  }
  state.files.set(path, data);
}

/**
 * Stage only ordinary package files. Host dependencies resolve from the runtime image.
 *
 * Packs the package tree at `root` for the guard, checking every file against `reviewed`, the
 * digests derived from the verified archive ({@link PackageFileDigests}): a file that differs,
 * is missing or is not in the reviewed package refuses the start before anything reaches the
 * guard, so a tampered cache never runs under the reviewed identity. The cache's own marker
 * ({@link MARKER}) is the kernel's, not the package's: it is left out. The bytes packed are the
 * bytes checked (read once).
 */
export async function stagePackage(
  root: string,
  destination: string,
  reviewed: PackageFileDigests,
) {
  const trustedLinks = new Set(HOST_PROVIDED_PACKAGES.map((name) => join("node_modules", name)));
  const state: StagingWalkState = {
    directories: [""],
    files: new Map<string, Uint8Array>(),
    paths: 0,
    size: 0,
  };
  try {
    while (state.directories.length !== 0) {
      const directory = state.directories.pop() as string;
      for await (const entry of await opendir(join(root, directory))) {
        await processPackageEntry(root, directory, entry, reviewed, trustedLinks, state);
      }
    }
    if (state.files.size !== reviewed.size) {
      throw new TamperedPackageError("package files missing");
    }
    const archive = await packPackageTgz(state.files);
    if (archive.byteLength > MAX_STAGED_ARCHIVE) throw new Error("package too large");
    await writeFileExact(destination, archive, 0o640);
    return createHash("sha256").update(archive).digest("hex");
  } catch (error) {
    throw new ExtensionSandboxError(
      error instanceof TamperedPackageError
        ? "The isolated package tree does not match the reviewed package; refusing to start it"
        : "The isolated package tree must contain only reviewed package files",
    );
  }
}
