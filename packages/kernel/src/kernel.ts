import { fileURLToPath } from "node:url";
import type { QueryExecutorProvider } from "kysely";
import { initializeCatalogDependencyEdges } from "./catalog/dependency-edges.js";
import type { KernelConfig } from "./config/schema.js";
import { createKeyring } from "./ctx/secrets.js";
import { assertSplitRolesServer } from "./db/database-roles.js";
import { extensionDbIdentity, extensionDbLoginReader } from "./db/extension-db.js";
import { canMigrateKernel, migrate, verifyMigrations } from "./db/migrator.js";
import { createDb } from "./db/pool.js";
import type { PendingExtension } from "./extensions/admission.js";
import { ExtensionHost } from "./extensions/host.js";
import { runMigrationBackfill } from "./infra/database/kernel-db.js";
import {
  assertTestSwitchesExclusive,
  KERNEL_FIXTURE_TRUST,
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelFixtureTrust,
  type KernelIsolationTestSeams,
} from "./lifecycle/tokens.js";

/**
 * The kernel migrations directory. `src/` and `dist/` are both one level below the package root,
 * so this always points at `<package root>/src/migrations`: running from source with tsx and
 * running the tsc output resolve to the same directory (the SQL files are not copied into dist;
 * the package ships `src/migrations`).
 */
export const KERNEL_MIGRATIONS_DIR = fileURLToPath(new URL("../src/migrations/", import.meta.url));

/** The kernel's PG schema. */
export const KERNEL_SCHEMA = "capybara";

/** Static names of config-declared extensions, for deployment and fixture provisioning. */
export function declaredExtensionNames(
  specifiers: string[],
  resolveFrom?: string,
  fixtures: KernelFixtureTrust = {},
): Promise<Set<string>> {
  return ExtensionHost.declaredNames(specifiers, {
    ...(resolveFrom !== undefined && { resolveFrom }),
    ...fixtures,
  });
}

const coreMigrations = { schema: KERNEL_SCHEMA, dir: KERNEL_MIGRATIONS_DIR };

/** Only a login with migration privileges can initialize the kernel schema at startup. */
export async function prepareKernelDatabase(
  db: KernelConfig["db"],
  opts: { pool?: QueryExecutorProvider; signal?: AbortSignal } = {},
): Promise<void> {
  if (db.migrationUrl !== undefined)
    throw new Error("db.migrationUrl may only be set for capybara migrate");
  const prepare = async (pool: QueryExecutorProvider) => {
    // The split roles need PostgreSQL 16 before anything else.
    await assertSplitRolesServer(pool);
    if (await canMigrateKernel(pool)) {
      await migrate(db.url, coreMigrations, {
        connectTimeoutMs: db.connectTimeoutMs,
        signal: opts.signal,
      });
    } else {
      // A stale schema reports the migration step first.
      await verifyMigrations(pool, coreMigrations);
    }
  };
  if (opts.pool !== undefined) return prepare(opts.pool);
  const pool = createDb(db.url, 1, undefined, { connectTimeoutMs: db.connectTimeoutMs });
  try {
    await prepare(pool);
  } finally {
    await pool.destroy();
  }
}

/**
 * Runs the kernel migrations and those of every configured extension (no extension `setup`, no
 * Redis connection). Extensions whose revision has no serving grant of its own are not migrated
 * (the kernel migrates them when it admits them); they are reported through `opts.onPending`.
 */
export async function migrateAll(
  config: KernelConfig,
  opts: KernelFixtureTrust &
    KernelIsolationTestSeams & {
      resolveFrom?: string;
      onPending?: (pending: PendingExtension[]) => void;
      /** Each unsealed extension password and URL, for log redaction (`KernelLogger.addSecrets`). */
      onSecrets?: (values: string[]) => void;
      /** Extensions not migrated because their login is not ready yet. */
      onLoginPending?: (plugins: string[]) => void;
    } = {},
): Promise<{ schema: string; plugin?: string; applied: string[] }[]> {
  assertTestSwitchesExclusive(opts);
  const connectTimeoutMs = config.db.connectTimeoutMs;
  const migrationUrl = config.db.migrationUrl ?? config.db.url;
  const pool = createDb(migrationUrl, 1, undefined, { connectTimeoutMs });
  let kernel: { applied: string[] };
  try {
    // Before any migration: the split roles need PostgreSQL 16 and no database of the cluster
    // open to PUBLIC.
    await assertSplitRolesServer(pool);
    kernel = await migrate(migrationUrl, coreMigrations, { connectTimeoutMs });
    await runMigrationBackfill(pool, initializeCatalogDependencyEdges);
  } finally {
    await pool.destroy();
  }
  // Each extension's sealed login is read on a runtime connection of its own.
  const logins = createDb(config.db.url, 1, undefined, { connectTimeoutMs });
  let plugins: { plugin: string; schema: string; applied: string[] }[];
  try {
    plugins = await ExtensionHost.migrateOnly(config.extensions, {
      ...(opts[KERNEL_FIXTURE_TRUST] && { [KERNEL_FIXTURE_TRUST]: true }),
      ...(opts[KERNEL_ISOLATION_TEST_SEAMS] && {
        [KERNEL_ISOLATION_TEST_SEAMS]: opts[KERNEL_ISOLATION_TEST_SEAMS],
      }),
      dbUrl: config.db.url,
      extensionIdentity: extensionDbIdentity(config.db, {
        rows: extensionDbLoginReader(logins),
        keyring: createKeyring(
          Buffer.from(config.masterKey, "base64"),
          config.masterKeyPrevious.map((key) => Buffer.from(key, "base64")),
        ),
        ...(opts.onSecrets && { onSecrets: opts.onSecrets }),
      }),
      connectTimeoutMs,
      migrationTimeoutMs: config.extensionHost.migrationTimeoutSeconds * 1000,
      packageCacheDir: config.extensionHost.dir,
      maxPackageBytes: config.packages.maxBytes,
      isolationConfigured: config.extensionHost.isolation !== undefined,
      ...(opts.resolveFrom !== undefined && { resolveFrom: opts.resolveFrom }),
      ...(opts.onPending !== undefined && { onPending: opts.onPending }),
      ...(opts.onLoginPending !== undefined && { onLoginPending: opts.onLoginPending }),
    });
  } finally {
    await logins.destroy();
  }
  return [{ schema: KERNEL_SCHEMA, applied: kernel.applied }, ...plugins];
}
