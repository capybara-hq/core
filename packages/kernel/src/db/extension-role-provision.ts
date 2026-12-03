import pg from "pg";
import type { KernelConfig } from "../config/schema.js";
import type { ExtensionDbConnection } from "./extension-db.js";

export const EMPTY_EXTENSION_SCHEMA_COMMENT = "Capybara provisioned empty extension schema";

export async function createProvisionedExtensionSchema(
  admin: pg.ClientBase,
  schema: string,
  login: string,
): Promise<void> {
  const identifier = pg.escapeIdentifier(schema);
  await admin.query(`create schema ${identifier} authorization ${pg.escapeIdentifier(login)}`);
  await admin.query(
    `comment on schema ${identifier} is ${pg.escapeLiteral(EMPTY_EXTENSION_SCHEMA_COMMENT)}`,
  );
}

type ExtensionLimits = Pick<
  KernelConfig["db"],
  | "extensionConnectionLimit"
  | "extensionStatementTimeoutMs"
  | "extensionIdleTransactionTimeoutMs"
  | "extensionTempFileLimitKb"
>;

/** Runs on the one-shot administrator connection while serving replicas are drained. */
export async function provisionExtensionRole(
  admin: pg.ClientBase,
  name: string,
  identity: ExtensionDbConnection,
  limits: ExtensionLimits,
): Promise<void> {
  if (!identity.dedicated) throw new Error("Extension provisioning requires a dedicated login");
  const client = new pg.Client({ connectionString: identity.url });
  if (!client.database || !client.password) {
    throw new Error(`Missing PostgreSQL database or credential for extension ${name}`);
  }
  const database = await admin.query<{ db: string }>("select current_database() as db");
  if (database.rows[0]?.db !== client.database)
    throw new Error(`The provisioner and extension ${name} must use the same PostgreSQL database`);
  const login = pg.escapeIdentifier(identity.login);
  const marker = `Capybara extension login for ${client.database}/${name}`;
  const {
    rows: [existing],
  } = await admin.query<{ marker: string | null; active: boolean }>(
    `select pg_catalog.shobj_description(r.oid, 'pg_authid') as marker,
      exists (select from pg_catalog.pg_stat_activity where usename = r.rolname) as active
      from pg_catalog.pg_roles r where r.rolname = $1`,
    [identity.login],
  );
  if (existing && existing.marker !== marker) {
    throw new Error(`Refusing to take over unexpected extension login ${identity.login}`);
  }
  if (existing?.active) {
    throw new Error(`Drain sessions for extension ${name} before provisioning its database login`);
  }
  if (!existing) {
    await admin.query(`create role ${login} nologin`);
    await admin.query(`comment on role ${login} is ${pg.escapeLiteral(marker)}`);
  }
  try {
    await admin.query(`alter role ${login} password ${pg.escapeLiteral(client.password)}`);
  } catch {
    throw new Error(`Could not set the PostgreSQL password for extension ${name}`);
  }
  await admin.query(
    `alter role ${login} login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit
       connection limit ${limits.extensionConnectionLimit}`,
  );
  await admin.query(
    `alter role ${login} set statement_timeout = ${limits.extensionStatementTimeoutMs}`,
  );
  await admin.query(
    `alter role ${login} set idle_in_transaction_session_timeout = ${limits.extensionIdleTransactionTimeoutMs}`,
  );
  await admin.query(`alter role ${login} set temp_file_limit = ${limits.extensionTempFileLimitKb}`);
  await admin.query(`alter role ${login} set search_path to public`);
  await admin.query(
    `grant connect on database ${pg.escapeIdentifier(client.database)} to ${login}`,
  );
  await admin.query(`grant usage on schema public to ${login}`);
}
