import { type Kysely, sql } from "kysely";
import pg from "pg";
import { EXTENSION_EFFECT_HANDOFF } from "../infra/database/extension-handoff.js";
import { lockMigrationSchema } from "./migrator.js";
import { pgConnectOptions } from "./pool.js";

function createHandoffTable(table: string): string {
  return `
    create table if not exists ${table} (
      id uuid primary key,
      created_at timestamptz not null default pg_catalog.now(),
      attempts integer not null default 0,
      last_error text,
      parked_at timestamptz,
      next_attempt_at timestamptz not null default pg_catalog.now(),
      envelope jsonb not null check (pg_catalog.octet_length(envelope::text) <= 131500)
    );
    create index if not exists _capybara_effect_due on ${table} (next_attempt_at, id)
      where parked_at is null;
    create index if not exists _capybara_effect_parked on ${table} (parked_at, id)
      where parked_at is not null;
    create index if not exists _capybara_effect_key on ${table} ((envelope->>'keyId'))
  `;
}

/** Creates a handoff owned by the one-shot provisioner. The extension can append only. */
export async function provisionExtensionHandoff(
  owner: pg.ClientBase,
  schema: string,
  extensionLogin: string,
  runtimeLogin: string,
): Promise<void> {
  await lockMigrationSchema(owner, schema, "transaction");
  const ns = pg.escapeIdentifier(schema);
  const writer = pg.escapeIdentifier(extensionLogin);
  const reader = pg.escapeIdentifier(runtimeLogin);
  const table = `${ns}.${pg.escapeIdentifier(EXTENSION_EFFECT_HANDOFF)}`;
  await owner.query(`create schema if not exists ${ns} authorization ${writer}`);
  await owner.query(createHandoffTable(table));
  const {
    rows: [relation],
  } = await owner.query<{ valid: boolean }>(
    `
    select c.relowner = (select oid from pg_roles where rolname = current_user) and c.relkind = 'r' as valid
    from pg_class c where c.oid = to_regclass($1)
  `,
    [table],
  );
  if (!relation?.valid) throw new Error(`Invalid handoff owner or type for ${schema}`);
  await owner.query(`revoke all on table ${table} from public, ${writer}`);
  await owner.query(`grant insert (id, envelope) on table ${table} to ${writer}`);
  await owner.query(`grant usage on schema ${ns} to ${reader}`);
  await owner.query(`grant select, delete on table ${table} to ${reader}`);
  await owner.query(
    `grant update (attempts, last_error, next_attempt_at, parked_at) on table ${table} to ${reader}`,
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
    await client.query("commit");
  } finally {
    await client.end();
  }
}
