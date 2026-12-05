import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  createKeyring,
  EMPTY_EXTENSION_SCHEMA_COMMENT,
  extensionConnectionUrl,
  extensionLoginName,
  generateExtensionDbPassword,
  KERNEL_MIGRATIONS_DIR,
  type KernelConfig,
  migrate,
  provisionExtensionLogin,
  sealExtensionDbPassword,
} from "@capybara-hq/kernel";
import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import { isDisposableTestDatabase, sharedPgAdminUrl } from "./containers.js";

const PASSWORD = "disposable-db-role-test";
/**
 * The master key extension passwords are sealed with unless a caller names its own: the key of
 * `testKernelConfig`. A kernel started on a prepared database must use the sealing key.
 */
export const TEST_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
type RuntimeDb = Pick<KernelConfig["db"], "url" | "mode" | "rls" | "provisionerUrl">;

/** One prepared database: its runtime config, extension passwords and sealing key. */
interface PreparedDb {
  runtime: RuntimeDb;
  /** Plaintext passwords of the provisioned extension logins, by extension name. */
  passwords: Map<string, string>;
  provision(names: Iterable<string>): Promise<void>;
  /** Re-seals every row with `masterKey` when it differs from the current sealing key. */
  useMasterKey(masterKey: string): Promise<void>;
}

const setupByUrl = new Map<string, Promise<PreparedDb>>();
/** Prepared databases by admin URL and by runtime URL: these run split roles. */
const preparedByUrl = new Map<string, RuntimeDb>();

/**
 * The split-mode db fields (`mode`, and `provisionerUrl` for the worker's login reconcile) of a
 * database {@link prepareRlsTestDb} prepared, addressed by its admin or runtime URL; `{}` for any
 * other database, which stays in single mode. A process
 * configured for a prepared database without them is refused (there is no downgrade from split
 * to single roles). Its master key must be the database's sealing key ({@link TEST_MASTER_KEY}
 * unless the preparation named another) to unseal the extension logins.
 */
export function testDbModeConfig(
  url: string,
): Partial<Pick<KernelConfig["db"], "mode" | "provisionerUrl">> {
  const prepared = preparedByUrl.get(url);
  return prepared?.provisionerUrl !== undefined
    ? { mode: prepared.mode, provisionerUrl: prepared.provisionerUrl }
    : {};
}

/** {@link testDbModeConfig} as `CAPYBARA_DB__*` variables, for a spawned `capybara` command. */
export function testDbModeEnv(url: string): Record<string, string> {
  const db = testDbModeConfig(url);
  return db.mode !== undefined && db.provisionerUrl !== undefined
    ? { CAPYBARA_DB__MODE: db.mode, CAPYBARA_DB__PROVISIONER_URL: db.provisionerUrl }
    : {};
}

const fixtureNames = new Set<string>();
const fixtureDatabases = new Map<string, (names: Iterable<string>) => Promise<void>>();

/** Register a fixture login and handoff for disposable databases prepared with RLS. */
export async function registerTestExtensionNames(names: Iterable<string>): Promise<void> {
  const registered = [...names].filter((name) => EXTENSION_NAME_RE.test(name));
  for (const name of registered) fixtureNames.add(name);
  const active: Promise<void>[] = [];
  for (const [url, provision] of fixtureDatabases) {
    if (isDisposableTestDatabase(url)) active.push(provision(registered));
    else fixtureDatabases.delete(url);
  }
  await Promise.all(active);
}

export function enforceTestRls(): boolean {
  return process.env.CAPYBARA_TEST_RLS === "enforce";
}

function asLogin(url: string, login: string): string {
  const target = new URL(url);
  target.username = login;
  target.password = PASSWORD;
  return target.toString();
}

/** The name of a prepared database's own provisioner login (see {@link prepare}). */
function testProvisionerRole(adminUrl: string): string {
  const database = new pg.Client({ connectionString: adminUrl }).database ?? "";
  return `capybara_test_provisioner_${createHash("sha256").update(database).digest("hex").slice(0, 12)}`;
}

/**
 * Creates `role` like db-roles.sql creates `capybara_provisioner` (PostgreSQL 16+): `CREATEROLE`
 * with no other elevated attribute, `NOINHERIT`, a connection limit, `CONNECT` with grant option and
 * `CREATE` on this database, `SET` on `temp_file_limit`, and a capture-proof search path.
 */
function provisionerClone(role: string): string {
  const id = `"${role}"`;
  return `
    DO $clone$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN
        CREATE ROLE ${id} LOGIN NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS
          NOINHERIT CONNECTION LIMIT 64 PASSWORD '${PASSWORD}';
      END IF;
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO ${id} WITH GRANT OPTION', current_database());
      EXECUTE format('GRANT CREATE ON DATABASE %I TO ${id}', current_database());
    END
    $clone$;
    GRANT SET ON PARAMETER temp_file_limit TO ${id};
    ALTER ROLE ${id} SET search_path TO pg_catalog, pg_temp;
  `;
}

type AfterMigrate = (runtime: RuntimeDb) => Promise<void>;

const keyringOf = (masterKey: string) => createKeyring(Buffer.from(masterKey, "base64"), []);

async function prepare(
  adminUrl: string,
  masterKey: string,
  inspect?: AfterMigrate,
): Promise<PreparedDb> {
  const packagedBootstrap = new URL("./db-roles.sql", import.meta.url);
  const bootstrap = await readFile(
    existsSync(packagedBootstrap)
      ? packagedBootstrap
      : new URL("../../../docker/db-roles.sql", import.meta.url),
    "utf8",
  );
  // The canonical roles are cluster-wide. A lock on the shared server's admin database
  // serializes role creation even when two files initialize different target databases.
  const lock = new pg.Client({ connectionString: sharedPgAdminUrl() ?? adminUrl });
  const admin = new pg.Client({ connectionString: adminUrl });
  const ownerUrl = asLogin(adminUrl, "capybara_owner");
  const runtimeUrl = asLogin(adminUrl, "capybara_runtime");
  // A provisioner of this database only: on a server shared by several test databases,
  // `capybara_provisioner` may own objects in one database only (db-roles.sql refuses otherwise).
  // Same attributes and grants; the provisioner operations act as whoever connects.
  const provisioner = testProvisionerRole(adminUrl);
  const provisionerUrl = asLogin(adminUrl, provisioner);
  const runtime: RuntimeDb = { url: runtimeUrl, mode: "split", rls: "enforce", provisionerUrl };
  await lock.connect();
  try {
    try {
      await lock.query("SELECT pg_advisory_lock(hashtext('capybara-test:db-roles'))");
      await admin.connect();
      await admin.query("BEGIN");
      await admin.query(
        `SELECT set_config('capybara.bootstrap_owner_password', $1, true),
          set_config('capybara.bootstrap_runtime_password', $1, true),
          set_config('capybara.bootstrap_provisioner_password', $1, true),
          set_config('capybara.bootstrap_legacy_role', current_user, true)`,
        [PASSWORD],
      );
      await admin.query(bootstrap);
      await admin.query(provisionerClone(provisioner));
      await admin.query("COMMIT");
    } finally {
      await lock.end();
    }

    await migrate(ownerUrl, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
    // The fixture provisions extension logins directly instead of through the one-shot
    // conversion, so it persists the split mode the conversion would have written.
    await admin.query("UPDATE capybara.database_mode SET mode = 'split', changed_at = now()");
    await inspect?.(runtime);
    const {
      rows: [current],
    } = await admin.query<{ database: string }>("SELECT current_database() AS database");
    if (!current) throw new Error("Cannot read the test database name");
    const { database } = current;
    const limits = {
      extensionConnectionLimit: 32,
      extensionStatementTimeoutMs: 60_000,
      extensionIdleTransactionTimeoutMs: 30_000,
      extensionTempFileLimitKb: 65_536,
    };
    let sealingKey = masterKey;
    const passwords = new Map<string, string>();
    const seal = (name: string, password: string) =>
      sealExtensionDbPassword(keyringOf(sealingKey), { database, name, revision: 1 }, password);
    const pending = new Map<string, Promise<void>>();
    const provision = async (names: Iterable<string>) => {
      for (const name of names) {
        let ready = pending.get(name);
        if (!ready) {
          ready = (async () => {
            const password = generateExtensionDbPassword();
            // The non-superuser provisioner creates the login, its schema and the handoff it
            // owns, as the worker's reconcile does; the row records it as reconciled and ready.
            const provisioner = new pg.Client({ connectionString: provisionerUrl });
            let provisioned: Awaited<ReturnType<typeof provisionExtensionLogin>>;
            try {
              await provisioner.connect();
              provisioned = await provisionExtensionLogin(provisioner, {
                name,
                password,
                limits,
                relayLogin: "capybara_runtime",
              });
            } finally {
              await provisioner.end();
            }
            const connection = new pg.Client({ connectionString: adminUrl });
            try {
              await connection.connect();
              await connection.query("BEGIN");
              // an empty provisioned schema is no retained data (a later install may take the name)
              await connection.query(
                `COMMENT ON SCHEMA ${pg.escapeIdentifier(provisioned.schema)} IS ${pg.escapeLiteral(EMPTY_EXTENSION_SCHEMA_COMMENT)}`,
              );
              const { sealed, masterKeyId } = seal(name, password);
              await connection.query(
                `INSERT INTO capybara.extension_db_logins (name, desired, generation,
                   password_revision, password_master_key_id, password_sealed, state, provisioned_at,
                   reconciled_generation)
                 VALUES ($1, 'active', 1, 1, $2, $3, 'ready', now(), 1)`,
                [name, masterKeyId, sealed],
              );
              await connection.query(
                `INSERT INTO capybara.extension_handoff_tables (schema_name, handoff_oid, handoff_owner)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (schema_name) DO UPDATE
                   SET handoff_oid = excluded.handoff_oid, handoff_owner = excluded.handoff_owner`,
                [provisioned.schema, provisioned.handoff.oid, provisioned.handoff.owner],
              );
              await connection.query("COMMIT");
              passwords.set(name, password);
            } finally {
              await connection.end();
            }
          })();
          pending.set(name, ready);
        }
        await ready;
      }
    };
    const useMasterKey = async (next: string) => {
      if (next === sealingKey) return;
      sealingKey = next;
      await Promise.allSettled(pending.values());
      const connection = new pg.Client({ connectionString: adminUrl });
      try {
        await connection.connect();
        for (const [name, password] of passwords) {
          const { sealed, masterKeyId } = seal(name, password);
          await connection.query(
            `UPDATE capybara.extension_db_logins
             SET password_master_key_id = $2, password_sealed = $3, updated_at = now()
             WHERE name = $1 AND password_revision = 1`,
            [name, masterKeyId, sealed],
          );
        }
      } finally {
        await connection.end();
      }
    };
    await provision(fixtureNames);
    fixtureDatabases.set(adminUrl, provision);
    return { runtime, passwords, provision, useMasterKey };
  } finally {
    await admin.end();
  }
}

/**
 * Prepare a disposable test database once. Its admin URL remains available to seed and inspect
 * fixtures. Extension logins are provisioned as the container superuser, each with a `ready`
 * row in `extension_db_logins` whose password is sealed with `opts.masterKey` (default
 * {@link TEST_MASTER_KEY}): pass the master key of the kernel that will run on the database.
 */
export async function prepareRlsTestDb(
  db: KernelConfig["db"],
  inspect?: AfterMigrate,
  opts: { masterKey?: string } = {},
): Promise<KernelConfig["db"]> {
  if (!inspect && db.rls !== "enforce" && !enforceTestRls()) return db;
  const masterKey = opts.masterKey ?? TEST_MASTER_KEY;
  let ready = setupByUrl.get(db.url);
  if (ready === undefined) {
    if (!isDisposableTestDatabase(db.url)) {
      throw new Error("RLS fixtures require a disposable database allocated by the test harness");
    }
    const adminUrl = db.url;
    ready = prepare(adminUrl, masterKey, inspect).then((prepared) => {
      setupByUrl.set(prepared.runtime.url, Promise.resolve(prepared));
      preparedByUrl.set(adminUrl, prepared.runtime);
      preparedByUrl.set(prepared.runtime.url, prepared.runtime);
      return prepared;
    });
    setupByUrl.set(db.url, ready);
  }
  const prepared = await ready;
  await prepared.useMasterKey(masterKey);
  const { migrationUrl: _, ...options } = db;
  return { ...options, ...prepared.runtime };
}

/** The dedicated extension login for direct probes against a prepared disposable database. */
export async function testExtensionDbUrl(adminUrl: string, name: string): Promise<string> {
  if (!isDisposableTestDatabase(adminUrl)) {
    throw new Error(
      "Extension identity fixtures require a disposable database allocated by the test harness",
    );
  }
  const prepared = setupByUrl.get(adminUrl);
  if (!prepared)
    throw new Error("Prepare the RLS test database before resolving an extension login");
  const { runtime, passwords } = await prepared;
  const password = passwords.get(name);
  const database = new pg.Client({ connectionString: runtime.url }).database;
  if (password === undefined || !database) {
    throw new Error(`Register extension ${name} before resolving its test login`);
  }
  return extensionConnectionUrl(runtime.url, extensionLoginName(database, name), password);
}

/** The schema owner login for an explicitly rerun migration on a disposable test database. */
export async function testMigrationUrl(adminUrl: string): Promise<string> {
  if (!isDisposableTestDatabase(adminUrl)) {
    throw new Error(
      "Migration fixtures require a disposable database allocated by the test harness",
    );
  }
  const prepared = setupByUrl.get(adminUrl);
  if (prepared === undefined) return adminUrl;
  await prepared;
  return asLogin(adminUrl, "capybara_owner");
}
