import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { PACKAGES_MAX_BYTES_DEFAULT } from "../../config/schema.js";
import { packagePath } from "../../packages/tgz.js";
import { type ExtensionPackage, readExtensionPackage } from "../package.js";
import { packageRootOf, syncPackage } from "../sync.js";

export interface ConfiguredExtensionPackage {
  readonly archiveUrl: string;
  readonly review: ExtensionPackage;
  readonly maxBytes: number;
  /**
   * The lowercase hex sha512 of the captured archive: the digest its revision grants are keyed by
   * (the bootstrap review and start gate resolve them, plan task 1.3c).
   */
  readonly sha512: string;
  /** A copy of the captured archive. Writes to the copy cannot change the reviewed package. */
  bytes(): Uint8Array;
}

function archivePath(specifier: string, resolveFrom: string): string {
  if (/^file:/i.test(specifier)) {
    const url = new URL(specifier);
    if (!url.search && !url.hash) return fileURLToPath(url);
    throw new Error("A configured extension needs a local archive file URL");
  }
  if (!isAbsolute(specifier) && /^[a-z][a-z0-9+.-]*:/i.test(specifier)) {
    throw new Error("A configured extension needs a local archive path or file URL");
  }
  return resolve(resolveFrom, specifier);
}

async function readSnapshot(path: string, maxBytes: number): Promise<Uint8Array> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile())
      throw new Error("The configured extension archive must be a regular file");
    if (before.size > BigInt(maxBytes))
      throw new Error("The configured extension archive exceeds the package size limit");
    const bytes = Buffer.allocUnsafe(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("The configured extension archive changed during review");
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs
    ) {
      throw new Error("The configured extension archive changed during review");
    }
    return bytes;
  } finally {
    await file.close();
  }
}

/** Reads one bounded local file snapshot and reviews its static package without executing it. */
export async function readConfiguredExtensionPackage(
  specifier: string,
  resolveFrom: string,
  maxBytes = PACKAGES_MAX_BYTES_DEFAULT,
): Promise<ConfiguredExtensionPackage> {
  const path = archivePath(specifier, resolveFrom);
  if (!path.endsWith(".tgz")) throw new Error("A configured extension requires a packed .tgz");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new Error("Invalid configured extension package size limit");
  const bytes = await readSnapshot(path, maxBytes);
  const review = await readExtensionPackage(bytes, { maxBytes, hostSdkVersion: SDK_VERSION });
  return Object.freeze({
    archiveUrl: pathToFileURL(path).href,
    review,
    maxBytes,
    sha512: createHash("sha512").update(bytes).digest("hex"),
    bytes: () => Uint8Array.from(bytes),
  });
}

/** Extracts the reviewed bytes into the kernel's content-addressed cache. */
export async function stageConfiguredExtensionPackage(
  snapshot: ConfiguredExtensionPackage,
  cacheDir: string,
): Promise<{ entryUrl: string; root: string }> {
  const { section, sha256 } = snapshot.review;
  const entryUrl = await syncPackage(
    cacheDir,
    section.name,
    sha256,
    {
      get: async () => snapshot.bytes(),
    },
    { maxBytes: snapshot.maxBytes },
  );
  return { entryUrl, root: packageRootOf(entryUrl, packagePath(section.entry)) };
}
