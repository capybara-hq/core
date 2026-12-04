import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProvisionedExtensionSchema,
  extensionDbIdentity,
  KERNEL_MIGRATIONS_DIR,
  type KernelConfig,
  KernelConfigSchema,
  migrate,
  pluginSchemaName,
  provisionExtensionHandoff,
  provisionExtensionRole,
} from "@capybara-hq/kernel";
import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import { isDisposableTestDatabase, sharedPgAdminUrl } from "./containers.js";

const PASSWORD = "disposable-db-role-test";
type RuntimeDb = Pick<
  KernelConfig["db"],
  "url" | "mode" | "extensionsUrl" | "extensionCredentialsDir" | "rls"
>;

const setupByUrl = new Map<string, Promise<RuntimeDb>>();
/** Prepared databases by admin URL and by runtime URL: these run split roles. */
const preparedByUrl = new Map<string, RuntimeDb>();

/**
 * The split-mode db fields (`mode`, `extensionsUrl`, `extensionCredentialsDir`) of a database
 * {@link prepareRlsTestDb} prepared, addressed by its admin or runtime URL; `{}` for any other
 * database, which stays in single mode. A process configured for a prepared database without
 * them is refused (there is no downgrade from split to single roles).
 */
export function testDbModeConfig(
  url: string,
): Partial<Pick<KernelConfig["db"], "mode" | "extensionsUrl" | "extensionCredentialsDir">> {
  const prepared = preparedByUrl.get(url);
  if (!prepared) return {};
  return {
    mode: prepared.mode,
    ...(prepared.extensionsUrl !== undefined && { extensionsUrl: prepared.extensionsUrl }),
    ...(prepared.extensionCredentialsDir !== undefined && {
      extensionCredentialsDir: prepared.extensionCredentialsDir,
    }),
  };
}

/** {@link testDbModeConfig} as `CAPYBARA_DB__*` variables, for a spawned `capybara` command. */
export function testDbModeEnv(url: string): Record<string, string> {
  const db = testDbModeConfig(url);
  return {
    ...(db.mode !== undefined && { CAPYBARA_DB__MODE: db.mode }),
    ...(db.extensionsUrl !== undefined && { CAPYBARA_DB__EXTENSIONS_URL: db.extensionsUrl }),
    ...(db.extensionCredentialsDir !== undefined && {
      CAPYBARA_DB__EXTENSION_CREDENTIALS_DIR: db.extensionCredentialsDir,
    }),
  };
}

const fixtureNames = new Set<string>();
const credentialDirectories = new Set<string>();
process.once("exit", () => {
  for (const dir of credentialDirectories) rmSync(dir, { force: true, recursive: true });
});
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

type AfterMigrate = (runtime: RuntimeDb) => Promise<void>;

async function prepare(adminUrl: string, inspect?: AfterMigrate): Promise<RuntimeDb> {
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
  const extensionsUrl = asLogin(adminUrl, "capybara_extensions");
  const extensionCredentialsDir = await mkdtemp(join(tmpdir(), "capybara-test-db-identities-"));
  credentialDirectories.add(extensionCredentialsDir);
  const runtime: RuntimeDb = {
    url: runtimeUrl,
    mode: "split",
    extensionsUrl,
    extensionCredentialsDir,
    rls: "enforce",
  };
  await lock.connect();
  try {
    try {
      await lock.query("SELECT pg_advisory_lock(hashtext('capybara-test:db-roles'))");
      await admin.connect();
      await admin.query("BEGIN");
      await admin.query(
        `SELECT set_config('capybara.bootstrap_owner_password', $1, true),
          set_config('capybara.bootstrap_runtime_password', $1, true),
          set_config('capybara.bootstrap_extensions_password', $1, true),
          set_config('capybara.bootstrap_provisioner_password', $1, true),
          set_config('capybara.bootstrap_legacy_role', current_user, true)`,
        [PASSWORD],
      );
      await admin.query(bootstrap);
      await admin.query("COMMIT");
    } finally {
      await lock.end();
    }

    await migrate(ownerUrl, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
    // The fixture provisions extension logins directly instead of through the one-shot
    // conversion, so it persists the split mode the conversion would have written.
    await admin.query("UPDATE capybara.database_mode SET mode = 'split', changed_at = now()");
    await inspect?.(runtime);
    const config = KernelConfigSchema.shape.db.parse(runtime);
    const identity = extensionDbIdentity(config);
    const pending = new Map<string, Promise<void>>();
    const provision = async (names: Iterable<string>) => {
      for (const name of names) {
        let ready = pending.get(name);
        if (!ready) {
          ready = (async () => {
            await writeFile(
              join(extensionCredentialsDir, `${name}.password`),
              randomBytes(24).toString("base64url"),
              {
                mode: 0o600,
              },
            );
            const connection = new pg.Client({ connectionString: adminUrl });
            try {
              await connection.connect();
              await connection.query("BEGIN");
              const owner = identity.resolve(name);
              await provisionExtensionRole(connection, name, owner, config);
              const schema = pluginSchemaName(name);
              await createProvisionedExtensionSchema(connection, schema, owner.login);
              await provisionExtensionHandoff(connection, schema, owner.login, "capybara_runtime");
              await connection.query("COMMIT");
            } finally {
              await connection.end();
            }
          })();
          pending.set(name, ready);
        }
        await ready;
      }
    };
    await provision(fixtureNames);
    fixtureDatabases.set(adminUrl, provision);
    return runtime;
  } finally {
    await admin.end();
  }
}

/** Prepare a disposable test database once. Its admin URL remains available to seed and inspect fixtures. */
export async function prepareRlsTestDb(
  db: KernelConfig["db"],
  inspect?: AfterMigrate,
): Promise<KernelConfig["db"]> {
  if (!inspect && db.rls !== "enforce" && !enforceTestRls()) return db;
  let ready = setupByUrl.get(db.url);
  if (ready === undefined) {
    if (!isDisposableTestDatabase(db.url)) {
      throw new Error("RLS fixtures require a disposable database allocated by the test harness");
    }
    const adminUrl = db.url;
    ready = prepare(adminUrl, inspect).then((runtime) => {
      setupByUrl.set(runtime.url, Promise.resolve(runtime));
      preparedByUrl.set(adminUrl, runtime);
      preparedByUrl.set(runtime.url, runtime);
      return runtime;
    });
    setupByUrl.set(db.url, ready);
  }
  const { migrationUrl: _, ...options } = db;
  return { ...options, ...(await ready) };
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
  const config = KernelConfigSchema.shape.db.parse(await prepared);
  return extensionDbIdentity(config).resolve(name).url;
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
