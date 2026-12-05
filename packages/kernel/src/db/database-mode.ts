import { type QueryExecutorProvider, sql } from "kysely";
import type { KernelConfig } from "../config/schema.js";
import { createDb } from "./pool.js";

/** How the database's roles are laid out: one login for everything, or a login per extension. */
export type DatabaseMode = KernelConfig["db"]["mode"];

/**
 * Oldest PostgreSQL for split roles (`server_version_num`): PG16 limits `CREATEROLE` to the roles
 * the provisioner holds ADMIN on, PG15's reaches every non-superuser role.
 */
export const MIN_SPLIT_PG_VERSION_NUM = 160_000;

/** The refusal when split mode meets an older server. */
export function splitRolesVersionMessage(serverVersion: string): string {
  return `Split database roles need PostgreSQL 16 or newer (server is ${serverVersion}); upgrade PostgreSQL or set db.mode to single to run with one login`;
}

/** Refuses split mode on a server below PostgreSQL 16, before anything connects as an extension. */
export async function assertSplitRolesServer(
  pool: QueryExecutorProvider,
  db: Pick<KernelConfig["db"], "mode">,
): Promise<void> {
  if (db.mode !== "split") return;
  const {
    rows: [version],
  } = await sql<{ num: string; text: string }>`
    select pg_catalog.current_setting('server_version_num') as num,
      pg_catalog.current_setting('server_version') as text
  `.execute(pool);
  if (!version || !(Number(version.num) >= MIN_SPLIT_PG_VERSION_NUM))
    throw new Error(splitRolesVersionMessage(version?.text ?? "unknown"));
}

/**
 * The persisted mode (`capybara.database_mode`). A database without the marker, migrated before
 * it existed or not at all yet, is in single mode.
 */
export async function readDatabaseMode(pool: QueryExecutorProvider): Promise<DatabaseMode> {
  const {
    rows: [table],
  } = await sql<{ present: boolean }>`
    select pg_catalog.to_regclass('capybara.database_mode') is not null as present
  `.execute(pool);
  if (!table?.present) return "single";
  const {
    rows: [row],
  } = await sql<{ mode: DatabaseMode }>`select mode from capybara.database_mode`.execute(pool);
  return row?.mode ?? "single";
}

/**
 * Why the configured mode cannot run on a database persisted in another mode, or undefined when it
 * can. `converting`: this process runs the one-shot conversion to split roles, which writes the
 * marker itself.
 */
export function databaseModeProblem(
  configured: DatabaseMode,
  persisted: DatabaseMode,
  opts: { converting?: boolean } = {},
): string | undefined {
  if (configured === persisted) return undefined;
  if (configured === "single")
    return "db.mode is single but the database uses split roles; there is no downgrade from split to single roles, set db.mode to split";
  if (opts.converting) return undefined;
  return "db.mode is split but the database still uses one login; convert it first by running capybara migrate with db.extensionProvisioningUrl";
}

/** Refuses a configured mode that differs from the persisted one ({@link databaseModeProblem}). */
export async function assertPersistedMode(
  pool: QueryExecutorProvider,
  db: Pick<KernelConfig["db"], "mode">,
  opts: { converting?: boolean } = {},
): Promise<void> {
  const problem = databaseModeProblem(db.mode, await readDatabaseMode(pool), opts);
  if (problem !== undefined) throw new Error(problem);
}

/**
 * The startup check of every process: split mode needs PostgreSQL 16, and the configured mode must
 * match the persisted one.
 */
export async function assertDatabaseMode(
  pool: QueryExecutorProvider,
  db: Pick<KernelConfig["db"], "mode">,
  opts: { converting?: boolean } = {},
): Promise<void> {
  await assertSplitRolesServer(pool, db);
  await assertPersistedMode(pool, db, opts);
}

/** {@link assertDatabaseMode} over a short-lived connection to `db.url`. */
export async function checkDatabaseMode(
  db: Pick<KernelConfig["db"], "mode" | "url" | "connectTimeoutMs">,
): Promise<void> {
  const pool = createDb(db.url, 1, undefined, { connectTimeoutMs: db.connectTimeoutMs });
  try {
    await assertDatabaseMode(pool, db);
  } finally {
    await pool.destroy();
  }
}

/**
 * Why this process cannot serve with its roles, or undefined: in split mode the worker role runs
 * the extension login reconcile, so it needs `db.provisionerUrl`. `api` and `gateway` never use it
 * (they only read the login rows for the start gate). Init's requirement is checked by init.
 */
export function provisionerUrlProblem(
  config: Pick<KernelConfig, "roles"> & { db: Pick<KernelConfig["db"], "mode" | "provisionerUrl"> },
): string | undefined {
  if (config.db.mode !== "split" || !config.roles.includes("worker")) return undefined;
  if (config.db.provisionerUrl !== undefined) return undefined;
  return "db.provisionerUrl is required for the worker role in split mode: the worker provisions the extension logins";
}
