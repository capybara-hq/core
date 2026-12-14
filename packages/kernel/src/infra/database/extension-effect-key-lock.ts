import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import { type Kysely, type QueryExecutorProvider, sql } from "kysely";
import type { ExtensionDbIdentity } from "../../db/extension-db.js";
import { pluginSchemaName } from "../../db/plugin-schema-name.js";
import { EXTENSION_EFFECT_HANDOFF } from "./extension-handoff.js";

const signingKeyLock = (keyId: string) =>
  sql`pg_catalog.hashtextextended(${`capybara.extension-effect-signing-key:${keyId}`}, 0)`;

type TransactionExecutor = QueryExecutorProvider & Pick<Kysely<unknown>, "isTransaction">;

/** The pin must stay on the connection that will commit the envelope. */
export async function pinSigningKey(db: Kysely<unknown>, keyId: string): Promise<boolean> {
  if (!db.isTransaction) throw new Error("Extension effect signing requires a local transaction");
  const { rows } = await sql<{ acquired: boolean }>`
    select pg_catalog.pg_try_advisory_xact_lock_shared(${signingKeyLock(keyId)}) as acquired
  `.execute(db.withoutPlugins());
  return rows[0]?.acquired === true;
}

/** A live signer keeps its key, and retirement can still collect other unused keys. */
export async function tryLockRetiredKey(db: TransactionExecutor, keyId: string): Promise<boolean> {
  if (!db.isTransaction) throw new Error("Extension effect key retirement requires a transaction");
  const { rows } = await sql<{ acquired: boolean }>`
    select pg_catalog.pg_try_advisory_xact_lock(${signingKeyLock(keyId)}) as acquired
  `.execute(db);
  return rows[0]?.acquired === true;
}

/** Includes parked and unloaded extensions' envelopes. A failed scan leaves every key intact. */
export async function handoffKeysInUse(
  db: QueryExecutorProvider,
  keyIds: readonly string[],
  identity: Pick<ExtensionDbIdentity, "login">,
): Promise<Set<string>> {
  if (keyIds.length === 0) return new Set();
  await sql`set local lock_timeout = '500ms'`.execute(db);
  await sql`set local statement_timeout = '1000ms'`.execute(db);
  const prefix = "plugin_";
  const { rows: tables } = await sql<{
    schema: string;
    oid: number;
    ordinary: boolean;
    owner: string;
    login: string;
  }>`
    select n.nspname as schema, c.oid, c.relkind = 'r' and not c.relrowsecurity as ordinary,
      pg_catalog.pg_get_userbyid(c.relowner) as owner, current_user as login
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where pg_catalog.left(n.nspname, ${prefix.length}) = ${prefix}
      and c.relname = ${EXTENSION_EFFECT_HANDOFF}
  `.execute(db);
  const { rows: expected } = await sql<{ schema_name: string }>`
    select schema_name from capybara.extension_handoff_tables
  `.execute(db);
  const present = new Set(tables.map(({ schema }) => schema));
  // A temporarily missing table may still hold envelopes when it is restored.
  if (expected.some(({ schema_name }) => !present.has(schema_name))) return new Set(keyIds);
  const used = new Set<string>();
  for (const { schema, oid, ordinary, owner, login } of tables) {
    const plugin = schema.slice(prefix.length).replaceAll("_", "-");
    if (!EXTENSION_NAME_RE.test(plugin) || pluginSchemaName(plugin) !== schema) continue;
    const extension = identity.login(plugin);
    if (!ordinary || (extension.separate ? owner === extension.login : owner !== login)) {
      throw new Error("Cannot verify extension effect handoff owner during key retirement");
    }
    const table = sql.id(schema, EXTENSION_EFFECT_HANDOFF);
    await sql`lock table only ${table} in access share mode`.execute(db);
    const { rows } = await sql<{ matches: boolean }>`
      select pg_catalog.to_regclass(${`${schema}.${EXTENSION_EFFECT_HANDOFF}`}) = ${oid}::oid
        and c.relkind = 'r' and not c.relrowsecurity
        and pg_catalog.pg_get_userbyid(c.relowner) = ${owner} as matches
      from pg_catalog.pg_class c
      where c.oid = ${oid}::oid
    `.execute(db);
    if (!rows[0]?.matches)
      throw new Error("Extension effect handoff changed during key retirement");
    const references = await sql<{ id: string }>`
      select distinct envelope->>'keyId' as id from only ${table}
      where envelope->>'keyId' = any(${keyIds}::text[])
    `.execute(db);
    for (const { id } of references.rows) used.add(id);
    if (used.size === keyIds.length) break;
  }
  return used;
}
