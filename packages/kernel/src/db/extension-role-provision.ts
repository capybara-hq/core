import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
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

const scramIterations = 4096;

function scramVerifier(password: string, salt: Buffer, iterations: number): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const client = createHmac("sha256", salted).update("Client Key").digest();
  const stored = createHash("sha256").update(client).digest("base64");
  const server = createHmac("sha256", salted).update("Server Key").digest("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored}:${server}`;
}

function matchesCredential(password: string, stored: string | null): boolean {
  const match = stored?.match(/^SCRAM-SHA-256\$(\d+):([A-Za-z0-9+/]+=*)\$/);
  if (!match || !stored) return false;
  const iterations = Number(match[1]);
  if (iterations < 1 || iterations > 100_000) return false;
  const expected = Buffer.from(
    scramVerifier(password, Buffer.from(match[2] as string, "base64"), iterations),
  );
  const actual = Buffer.from(stored);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Runs on the one-shot administrator connection while serving replicas are drained. */
export async function provisionExtensionRole(
  admin: pg.ClientBase,
  name: string,
  identity: ExtensionDbConnection,
  limits: ExtensionLimits,
): Promise<boolean> {
  if (!identity.dedicated) throw new Error("Extension provisioning requires a dedicated login");
  const client = new pg.Client({ connectionString: identity.url });
  if (!client.database || !client.password) {
    throw new Error(`Missing PostgreSQL database or credential for extension ${name}`);
  }
  const database = await admin.query<{ db: string }>("select current_database() as db");
  if (database.rows[0]?.db !== client.database)
    throw new Error(`The provisioner and extension ${name} must use the same PostgreSQL database`);
  await admin.query("select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))", [
    `capybara-extension-role:${identity.login}`,
  ]);
  const login = pg.escapeIdentifier(identity.login);
  const defaults = {
    statement_timeout: `${limits.extensionStatementTimeoutMs}ms`,
    idle_in_transaction_session_timeout: `${limits.extensionIdleTransactionTimeoutMs}ms`,
    temp_file_limit: `${limits.extensionTempFileLimitKb}kB`,
    search_path: "public",
  };
  const marker = `Capybara extension login for ${client.database}/${name}`;
  const {
    rows: [existing],
  } = await admin.query<{
    marker: string | null;
    active: boolean;
    restricted: boolean;
    verifier: string | null;
    defaults: string[] | null;
  }>(
    `select pg_catalog.shobj_description(r.oid, 'pg_authid') as marker,
      exists (select from pg_catalog.pg_stat_activity where usename = r.rolname) as active,
      r.rolcanlogin and not (r.rolsuper or r.rolcreatedb or r.rolcreaterole
        or r.rolreplication or r.rolbypassrls or r.rolinherit)
        and r.rolconnlimit = $2 and coalesce(r.rolvaliduntil, 'infinity') = 'infinity' as restricted,
      r.rolpassword as verifier, settings.setconfig as defaults
      from pg_catalog.pg_authid r
      left join pg_catalog.pg_db_role_setting settings on settings.setrole = r.oid and settings.setdatabase = 0
      where r.rolname = $1`,
    [identity.login, limits.extensionConnectionLimit],
  );
  if (existing && existing.marker !== marker) {
    throw new Error(`Refusing to take over unexpected extension login ${identity.login}`);
  }
  const sameCredential = existing && matchesCredential(client.password, existing.verifier);
  if (
    existing?.restricted &&
    sameCredential &&
    Object.entries(defaults).every(([key, value]) => existing.defaults?.includes(`${key}=${value}`))
  ) {
    return false;
  }
  if (existing?.active) {
    throw new Error(`Drain sessions for extension ${name} before provisioning its database login`);
  }
  if (!existing) {
    await admin.query(`create role ${login} nologin`);
    await admin.query(`comment on role ${login} is ${pg.escapeLiteral(marker)}`);
  }
  if (!sameCredential) {
    try {
      const verifier = scramVerifier(client.password, randomBytes(16), scramIterations);
      await admin.query(`alter role ${login} password ${pg.escapeLiteral(verifier)}`);
    } catch {
      throw new Error(`Could not set the PostgreSQL password for extension ${name}`);
    }
  }
  await admin.query(
    `alter role ${login} login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit
       connection limit ${limits.extensionConnectionLimit} valid until 'infinity'`,
  );
  for (const [key, value] of Object.entries(defaults)) {
    await admin.query(`alter role ${login} set ${key} = ${pg.escapeLiteral(value)}`);
  }
  await admin.query(
    `grant connect on database ${pg.escapeIdentifier(client.database)} to ${login}`,
  );
  await admin.query(`grant usage on schema public to ${login}`);
  return true;
}
