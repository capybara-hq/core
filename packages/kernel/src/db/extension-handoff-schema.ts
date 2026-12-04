import { type Kysely, sql } from "kysely";
import pg from "pg";
import { EXTENSION_EFFECT_HANDOFF } from "../infra/database/extension-handoff.js";
import { lockMigrationSchema } from "./migrator.js";
import { pgConnectOptions } from "./pool.js";

function createHandoffTable(table: string, ifNotExists = true): string {
  return `
    create table ${ifNotExists ? "if not exists " : ""}${table} (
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

async function recordHandoffTable(owner: pg.ClientBase, schema: string): Promise<void> {
  await owner.query(
    "insert into capybara.extension_handoff_tables (schema_name) values ($1) on conflict do nothing",
    [schema],
  );
}

/** Creates a handoff owned by the one-shot provisioner. The extension can append only. */
export async function provisionExtensionHandoff(
  owner: pg.ClientBase,
  schema: string,
  extensionLogin: string,
  runtimeLogin: string,
  legacyOwner?: string,
): Promise<void> {
  await lockMigrationSchema(owner, schema, "transaction");
  const ns = pg.escapeIdentifier(schema);
  const writer = pg.escapeIdentifier(extensionLogin);
  const reader = pg.escapeIdentifier(runtimeLogin);
  const table = `${ns}.${pg.escapeIdentifier(EXTENSION_EFFECT_HANDOFF)}`;
  await owner.query(`create schema if not exists ${ns} authorization ${writer}`);
  const lookup = async () => {
    const { rows } = await owner.query<{
      oid: number;
      login: string;
      provisioner: string;
      plain: boolean;
    }>(
      `select c.oid, pg_get_userbyid(c.relowner) as login, current_user as provisioner,
        c.relkind = 'r' and c.relpersistence = 'p' and not c.relrowsecurity and not exists (
          select 1 from pg_inherits where inhrelid = c.oid or inhparent = c.oid
        ) as plain
      from pg_class c where c.oid = to_regclass($1)`,
      [table],
    );
    return rows[0];
  };
  const invalid = () => new Error(`Invalid handoff owner or type for ${schema}`);
  const valid = (relation: NonNullable<Awaited<ReturnType<typeof lookup>>>) =>
    relation.plain && (relation.login === relation.provisioner || relation.login === legacyOwner);
  const existing = await lookup();
  if (existing) {
    if (!valid(existing)) throw invalid();
    // The migration advisory lock covers Capybara sessions. The relation lock also excludes SQL
    // DDL from other clients while the provisioner changes ownership and grants.
    await owner.query(`lock table only ${table} in access exclusive mode`);
    const locked = await lookup();
    if (!locked || locked.oid !== existing.oid || !valid(locked)) throw invalid();
    if (locked.login !== locked.provisioner) {
      await owner.query(`alter table ${table} owner to current_user`);
      // Replace legacy grants, including column ACLs that a table-wide REVOKE would leave behind.
      const { rows: grants } = await owner.query<{ recipient: string; column_name: string | null }>(
        `with grants as (
          select acl.grantee, null::name as column_name
          from pg_class c cross join lateral aclexplode(c.relacl) acl where c.oid = $1
          union
          select acl.grantee, a.attname as column_name
          from pg_attribute a cross join lateral aclexplode(a.attacl) acl
          where a.attrelid = $1 and not a.attisdropped
        )
        select case when grantee = 0 then 'PUBLIC'
          else quote_ident(pg_get_userbyid(grantee)) end as recipient, column_name
        from grants where grantee <> current_user::regrole
        order by column_name nulls first, recipient`,
        [locked.oid],
      );
      for (const grant of grants) {
        const privilege = grant.column_name
          ? `all (${pg.escapeIdentifier(grant.column_name)})`
          : "all";
        await owner.query(`revoke ${privilege} on table ${table} from ${grant.recipient} cascade`);
      }
    }
  }
  // An object that appears after an absent lookup must not be implicitly adopted.
  await owner.query(createHandoffTable(table, existing !== undefined));
  await owner.query(`revoke all on table ${table} from public, ${writer}`);
  await owner.query(`grant insert (id, envelope) on table ${table} to ${writer}`);
  await owner.query(`grant usage on schema ${ns} to ${reader}`);
  await owner.query(`grant select, delete on table ${table} to ${reader}`);
  await owner.query(
    `grant update (attempts, last_error, next_attempt_at, parked_at) on table ${table} to ${reader}`,
  );
  await recordHandoffTable(owner, schema);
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
