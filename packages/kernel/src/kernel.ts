import { fileURLToPath } from "node:url";
import type { QueryExecutorProvider } from "kysely";
import { initializeCatalogDependencyEdges } from "./catalog/dependency-edges.js";
import type { KernelConfig } from "./config/schema.js";
import { extensionDbIdentity, validateExtensionCredentials } from "./db/extension-db.js";
import { kernelDb } from "./db/kernel-schema.js";
import { canMigrateKernel, migrate, verifyMigrations } from "./db/migrator.js";
import { createDb } from "./db/pool.js";
import type { PendingExtension } from "./extensions/approvals.js";
import { ExtensionHost } from "./extensions/host.js";
import { TransactionHost } from "./infra/database/transaction-host.js";
import { createLogger } from "./log.js";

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
): Promise<Set<string>> {
  return ExtensionHost.declaredNames(specifiers, resolveFrom === undefined ? {} : { resolveFrom });
}

const coreMigrations = { schema: KERNEL_SCHEMA, dir: KERNEL_MIGRATIONS_DIR };

/** Only a login with migration privileges can initialize the kernel schema at startup. */
export async function prepareKernelDatabase(
  db: KernelConfig["db"],
  opts: { pool?: QueryExecutorProvider; signal?: AbortSignal } = {},
): Promise<void> {
  if (db.migrationUrl !== undefined)
    throw new Error("db.migrationUrl may only be set for capybara migrate");
  if (db.extensionProvisioningUrl !== undefined)
    throw new Error("db.extensionProvisioningUrl may only be set for capybara migrate");
  validateExtensionCredentials(db);
  const prepare = async (pool: QueryExecutorProvider) => {
    if (await canMigrateKernel(pool)) {
      await migrate(db.url, coreMigrations, {
        connectTimeoutMs: db.connectTimeoutMs,
        signal: opts.signal,
      });
    } else {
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
 * Redis connection). Extensions whose permissions await approval are not migrated (unless
 * `extensionPermissions.autoApprove`); they are reported through `opts.onPending`.
 */
export async function migrateAll(
  config: KernelConfig,
  opts: {
    resolveFrom?: string;
    onPending?: (pending: PendingExtension[]) => void;
  } = {},
): Promise<{ schema: string; plugin?: string; applied: string[] }[]> {
  const connectTimeoutMs = config.db.connectTimeoutMs;
  if (config.db.extensionProvisioningUrl !== undefined && config.db.extensionsUrl === undefined)
    throw new Error("db.extensionProvisioningUrl requires db.extensionsUrl");
  validateExtensionCredentials(config.db);
  const kernel = await migrate(config.db.migrationUrl ?? config.db.url, coreMigrations, {
    connectTimeoutMs,
  });
  const pool = createDb(config.db.migrationUrl ?? config.db.url, 1, undefined, {
    connectTimeoutMs,
  });
  const txHost = new TransactionHost(pool, createLogger("error"));
  try {
    await txHost.run(async () => {
      const trx = txHost.current();
      if (!trx) throw new Error("Catalog dependency backfill requires a transaction");
      await initializeCatalogDependencyEdges(kernelDb(trx));
    });
  } finally {
    await pool.destroy();
  }
  const plugins = await ExtensionHost.migrateOnly(config.extensions, {
    dbUrl: config.db.url,
    ...(config.db.extensionsUrl !== undefined && {
      extensionIdentity: extensionDbIdentity(config.db),
      extensionProvisioning: config.db,
    }),
    connectTimeoutMs,
    autoApprove: config.extensionPermissions.autoApprove,
    ...(opts.resolveFrom !== undefined && { resolveFrom: opts.resolveFrom }),
    ...(opts.onPending !== undefined && { onPending: opts.onPending }),
  });
  return [{ schema: KERNEL_SCHEMA, applied: kernel.applied }, ...plugins];
}
