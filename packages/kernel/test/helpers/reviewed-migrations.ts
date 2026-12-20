import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReviewedMigrationSource } from "../../src/extensions/migrate-lock.js";

/**
 * A test migrations directory as a reviewed package would present it: the files it holds now,
 * under the package path `migrations`, with their sha256 digests. A real install derives the
 * digests from its verified package bytes instead (`reviewedPackageFiles`).
 */
export async function reviewedMigrationDir(dir: string): Promise<ReviewedMigrationSource> {
  const files = new Map<string, string>();
  for (const name of await readdir(dir)) {
    if (!(await lstat(join(dir, name))).isFile()) continue;
    const bytes = await readFile(join(dir, name));
    files.set(`migrations/${name}`, createHash("sha256").update(bytes).digest("hex"));
  }
  return { dir, reviewed: { path: "migrations", files } };
}
