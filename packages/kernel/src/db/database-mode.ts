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

/** A database of the cluster whose ACL still grants CONNECT to PUBLIC. */
export interface PublicConnectDatabase {
  name: string;
  /** The Capybara database itself (the one the process connects to). */
  capybara: boolean;
  /**
   * Who granted PUBLIC its CONNECT: the database owner (also for the default ACL) and any other
   * role holding the grant option. Absent means the owner only.
   */
  grantors?: { role: string; owner: boolean }[];
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * The statements that take PUBLIC's CONNECT away: a plain REVOKE removes the owner's grant (a
 * superuser revokes as the owner); a grant another role made is revoked as that role.
 */
function revokePublic(database: PublicConnectDatabase): string {
  const db = quoteIdent(database.name);
  const grantors = database.grantors ?? [{ role: "", owner: true }];
  return grantors
    .map((g) =>
      g.owner
        ? `REVOKE CONNECT ON DATABASE ${db} FROM PUBLIC;`
        : `SET ROLE ${quoteIdent(g.role)}; REVOKE CONNECT ON DATABASE ${db} FROM PUBLIC; RESET ROLE;`,
    )
    .join(" ");
}

/**
 * The refusal when databases of the cluster still admit PUBLIC: extension logins are cluster-wide
 * roles, so every such database is open to each of them. It names each database with the exact
 * statements, as each grantor; no setting skips the check.
 */
export function publicConnectMessage(databases: readonly PublicConnectDatabase[]): string {
  const parts = [
    "Split database roles need CONNECT revoked from PUBLIC on every database of this PostgreSQL cluster: extension logins are cluster-wide roles, so a database that admits PUBLIC is open to every extension login.",
  ];
  const own = databases.find((d) => d.capybara);
  if (own) {
    const db = quoteIdent(own.name);
    const foreign = (own.grantors ?? []).some((g) => !g.owner);
    parts.push(
      foreign
        ? `The Capybara database ${db} still grants CONNECT to PUBLIC, also through a role other than its owner: run ${revokePublic(own)} then docker/db-roles.sql as the bootstrap administrator.`
        : `The Capybara database ${db} still grants CONNECT to PUBLIC: run docker/db-roles.sql as the bootstrap administrator, or run REVOKE CONNECT ON DATABASE ${db} FROM PUBLIC; GRANT CONNECT ON DATABASE ${db} TO "capybara_owner", "capybara_runtime"; GRANT CONNECT ON DATABASE ${db} TO "capybara_provisioner" WITH GRANT OPTION;`,
    );
  }
  const others = databases.filter((d) => !d.capybara);
  if (others.length > 0) {
    parts.push(
      `Other databases grant CONNECT to PUBLIC; as their administrator, grant CONNECT explicitly to the roles that use them, then run: ${others
        .map(revokePublic)
        .join(" ")}`,
    );
  }
  parts.push(
    "pg_hba.conf rules are additional hardening, but this check reads the database ACL, so the REVOKE is required.",
  );
  return parts.join(" ");
}

/**
 * The databases of the cluster that accept connections and grant CONNECT to PUBLIC, the Capybara
 * database included, with who granted it. A NULL ACL is the default one, which grants PUBLIC
 * CONNECT as the owner; templates and databases that refuse connections are skipped.
 */
export async function publicConnectDatabases(
  pool: QueryExecutorProvider,
): Promise<PublicConnectDatabase[]> {
  const { rows } = await sql<{
    name: string;
    capybara: boolean;
    grantors: { role: string; owner: boolean }[];
  }>`
    select d.datname as name, d.datname = pg_catalog.current_database() as capybara,
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'role', pg_catalog.pg_get_userbyid(acl.grantor), 'owner', acl.grantor = d.datdba
        ) order by acl.grantor <> d.datdba, pg_catalog.pg_get_userbyid(acl.grantor)
      ) as grantors
    from pg_catalog.pg_database d
    cross join lateral pg_catalog.aclexplode(
      coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))
    ) acl
    where not d.datistemplate and d.datallowconn
      and acl.grantee = 0 and acl.privilege_type = 'CONNECT'
    group by d.datname, d.oid
    order by d.datname
  `.execute(pool);
  return rows;
}

/**
 * The split-mode server preflight, before anything connects as an extension: PostgreSQL 16 or
 * newer, and no database of the cluster (the Capybara one included) grants CONNECT to PUBLIC.
 * Single mode checks nothing.
 */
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
  const open = await publicConnectDatabases(pool);
  if (open.length > 0) throw new Error(publicConnectMessage(open));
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
  return "db.mode is split but the database still uses one login; convert it first by running init (capybara migrate) with db.extensionProvisioningUrl and db.provisionerUrl";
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
  onIdleError?: (err: Error) => void,
): Promise<void> {
  const pool = createDb(db.url, 1, onIdleError, { connectTimeoutMs: db.connectTimeoutMs });
  try {
    await assertDatabaseMode(pool, db);
  } finally {
    await pool.destroy();
  }
}

/**
 * Why an init step (`capybara migrate`, `capybara extensions db-login reconcile`) cannot run, or
 * undefined: in split mode init converts the database and reconciles every active extension login
 * through the provisioner, so it needs `db.provisionerUrl`.
 */
export function initProvisionerUrlProblem(
  db: Pick<KernelConfig["db"], "mode" | "provisionerUrl">,
): string | undefined {
  if (db.mode !== "split" || db.provisionerUrl !== undefined) return undefined;
  return "db.provisionerUrl is required for init in split mode: init converts the database and reconciles the extension logins";
}

/**
 * Why this process cannot serve with its roles, or undefined: in split mode the worker role runs
 * the extension login reconcile, so it needs `db.provisionerUrl`. `api` and `gateway` never use it
 * (they only read the login rows for the start gate). Init's requirement is
 * {@link initProvisionerUrlProblem}.
 */
export function provisionerUrlProblem(
  config: Pick<KernelConfig, "roles"> & { db: Pick<KernelConfig["db"], "mode" | "provisionerUrl"> },
): string | undefined {
  if (config.db.mode !== "split" || !config.roles.includes("worker")) return undefined;
  if (config.db.provisionerUrl !== undefined) return undefined;
  return "db.provisionerUrl is required for the worker role in split mode: the worker provisions the extension logins";
}
