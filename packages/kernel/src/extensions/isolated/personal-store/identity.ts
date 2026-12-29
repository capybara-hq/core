import { createHash } from "node:crypto";
import type { PackageFileDigests } from "../../package-files.js";

/** Hash every reviewed path and hex digest in UTF-16 code unit order, independent of locale. */
export function personalStorageTreeDigest(files: PackageFileDigests): string {
  const pairs = [...files].sort(([a], [b]) => {
    if (a < b) return -1;
    return a > b ? 1 : 0;
  });
  return createHash("sha256").update(JSON.stringify(pairs), "utf8").digest("hex");
}
