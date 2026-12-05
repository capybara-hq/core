import { type Kysely, sql } from "kysely";
import pg from "pg";
import { EXTENSION_EFFECT_HANDOFF } from "../infra/database/extension-handoff.js";
import { createHandoffTable } from "./extension-handoff-ddl.js";
import { lockMigrationSchema } from "./migrator.js";
import { pgConnectOptions } from "./pool.js";

async function recordHandoffTable(owner: pg.ClientBase, schema: string): Promise<void> {
  await owner.query(
    "insert into capybara.extension_handoff_tables (schema_name) values ($1) on conflict do nothing",
    [schema],
  );
}

/** Single-login deployments use the kernel's own connection for this table. */
export async function ensureLocalExtensionHandoff(
  db: Kysely<unknown>,
  dbUrl: string,
  schema: string,
  connectTimeoutMs: number | undefined,
): Promise<void> {
  const qualified = `${schema}.${EXTENSION_EFFECT_HANDOFF}`;
  const existing = await sql<{ present: boolean }>`
    select pg_catalog.to_regclass(${qualified}) is not null as present
  `.execute(db);
  if (existing.rows[0]?.present) return;
  const client = new pg.Client({
    connectionString: dbUrl,
    ...pgConnectOptions({ connectTimeoutMs }),
  });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("begin");
    await client.query("set local lock_timeout = '5s'");
    await lockMigrationSchema(client, schema, "transaction");
    const ns = pg.escapeIdentifier(schema);
    const table = `${ns}.${pg.escapeIdentifier(EXTENSION_EFFECT_HANDOFF)}`;
    await client.query(`create schema if not exists ${ns}`);
    await client.query(createHandoffTable(table));
    await recordHandoffTable(client, schema);
    await client.query("commit");
  } finally {
    await client.end();
  }
}
