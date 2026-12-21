import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "kysely";
import pg from "pg";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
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
  return { dir, hostServices: [], reviewed: { path: "migrations", files } };
}

/** Compare catalog identities and row versions without exposing any login secrets. */
export async function migrationState(db: KernelSchemaDb, schema: string) {
  const metadata = await sql`
    SELECT 'schema' AS kind, nspname AS name, xmin::text AS stamp FROM pg_namespace
    UNION ALL SELECT 'role', rolname, xmin::text FROM pg_authid
    UNION ALL SELECT 'login', name, xmin::text FROM capybara.extension_db_logins
    UNION ALL SELECT 'relation', relname, xmin::text FROM pg_class
      WHERE relnamespace = to_regnamespace(${schema})
    ORDER BY kind, name`.execute(db);
  const journal = sql.id(schema, "_migrations");
  const exists = await sql<{
    present: boolean;
  }>`SELECT to_regclass(${`${schema}._migrations`}) IS NOT NULL AS present`.execute(db);
  return {
    metadata: metadata.rows,
    journal: exists.rows[0]?.present
      ? (await sql`SELECT name, checksum, xmin::text FROM ${journal} ORDER BY name`.execute(db))
          .rows
      : null,
  };
}

/** A fresh session cannot re-enter a lock owned by a pooled connection. */
export async function migrationLocksFree(dbUrl: string, plugin: string, schema: string) {
  const probe = new pg.Client({ connectionString: dbUrl });
  try {
    await probe.connect();
    const { rows } = await probe.query<{ free: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AND pg_try_advisory_xact_lock(hashtext($2)) AS free",
      [`capybara-migrate:${schema}`, `capybara.plugin-migrate:${plugin}`],
    );
    return rows[0]?.free;
  } finally {
    await probe.end();
  }
}
