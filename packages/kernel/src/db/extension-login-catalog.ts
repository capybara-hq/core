import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import type pg from "pg";
import { EXTENSION_EFFECT_HANDOFF } from "../infra/database/extension-handoff.js";
import { extensionLoginName } from "./extension-login-name.js";
import {
  asRole,
  ExtensionLoginError,
  type ExtensionLoginLimits,
  type ExtensionLoginRoleRow,
  type ExtensionLoginTarget,
  extensionLoginMarker,
  pgId,
  pgLiteral,
  runProvisionerTransaction,
} from "./extension-login-types.js";
import { lockMigrationSchema, unlockMigrationSchema } from "./migrator.js";
import { pluginSchemaName } from "./plugin-schema-name.js";

export async function openTarget(
  client: pg.ClientBase,
  name: string,
): Promise<ExtensionLoginTarget> {
  if (!EXTENSION_NAME_RE.test(name)) throw new Error(`Invalid extension name: ${name}`);
  // Nothing an extension creates in its schema can capture a call, and a created role grants its
  // creator no implicit SET or INHERIT.
  await client.query("set search_path = pg_catalog, pg_temp");
  await client.query("set createrole_self_grant = ''");
  const {
    rows: [session],
  } = await client.query<{ database: string; provisioner: string; session: string }>(
    "select current_database() as database, current_user as provisioner, session_user as session",
  );
  if (!session || session.provisioner !== session.session) {
    throw new Error("The provisioner session must act as itself");
  }
  return {
    name,
    database: session.database,
    login: extensionLoginName(session.database, name),
    schema: pluginSchemaName(name),
    provisioner: session.provisioner,
  };
}

async function tryLockSchema(client: pg.ClientBase, schema: string, timeoutMs: number) {
  try {
    await runProvisionerTransaction(client, async () => {
      await client.query(`set local lock_timeout = '${timeoutMs}ms'`);
      await lockMigrationSchema(client, schema, "session");
    });
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "55P03") return false;
    throw error;
  }
}

/**
 * Sessions holding the schema migration lock that the provisioner may end: those of another
 * extension login it administers and may act as (an extension holding a foreign key misbehaves),
 * or of the target's own login when `own` allows it.
 */
async function lockHolders(client: pg.ClientBase, target: ExtensionLoginTarget, own: boolean) {
  const { rows } = await client.query<{ pid: number; role: string; terminable: boolean }>(
    `with key as (select pg_catalog.hashtext($1)::bigint as value),
     me as (select oid from pg_catalog.pg_roles where rolname = current_user)
     select l.pid, r.rolname as role,
       r.rolname ~ '^cap_ext_[0-9a-f]{40}$'
       and pg_catalog.starts_with(pg_catalog.shobj_description(r.oid, 'pg_authid'),
         'Capybara extension login for ' || pg_catalog.current_database() || '/')
       and exists (select from pg_catalog.pg_auth_members m
         where m.roleid = r.oid and m.member = (select oid from me) and m.admin_option)
       and exists (select from pg_catalog.pg_auth_members m
         where m.roleid = r.oid and m.member = (select oid from me) and m.set_option)
       and (r.rolname <> $2 or $3::boolean) as terminable
     from pg_catalog.pg_locks l
     cross join key
     join pg_catalog.pg_stat_activity a on a.pid = l.pid
     join pg_catalog.pg_roles r on r.oid = a.usesysid
     where l.locktype = 'advisory' and l.granted and l.objsubid = 1
       and l.database = (select oid from pg_catalog.pg_database
         where datname = pg_catalog.current_database())
       and l.classid::bigint = ((key.value >> 32) & 4294967295)
       and l.objid::bigint = (key.value & 4294967295)
       and l.pid <> pg_catalog.pg_backend_pid()`,
    [`capybara-migrate:${target.schema}`, target.login, own],
  );
  return rows;
}

/**
 * Takes the schema migration lock, which needs no privilege, so any login can hold it. After a
 * timeout, sessions of other administered extension logins (or of the target's own login when
 * `own` allows it) that hold it are ended, as their role, and the lock is tried once more.
 */
async function lockSchema(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  own: boolean,
  timeoutMs: number,
): Promise<void> {
  if (await tryLockSchema(client, target.schema, timeoutMs)) return;
  const holders = await lockHolders(client, target, own);
  const busy = () =>
    new ExtensionLoginError(
      "schema_lock_busy",
      `The schema migration lock of ${target.schema} is held by ${
        holders.map((holder) => holder.role).join(", ") || "another session"
      }`,
    );
  // No holder left means it was released meanwhile: the retry below takes the lock.
  if (holders.some((holder) => !holder.terminable)) throw busy();
  for (const holder of holders) {
    await runProvisionerTransaction(client, () =>
      asRole(client, holder.role, () =>
        client.query("select pg_catalog.pg_terminate_backend($1, 5000)", [holder.pid]),
      ),
    );
  }
  if (!(await tryLockSchema(client, target.schema, timeoutMs))) throw busy();
}

/** Holds the schema migration lock for the whole run, across its transactions. */
export async function withSchemaLock<T>(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  options: { own: boolean; timeoutMs: number | undefined },
  run: () => Promise<T>,
): Promise<T> {
  const timeoutMs = Math.trunc(options.timeoutMs ?? 30_000);
  if (!(timeoutMs > 0)) throw new Error("schemaLockTimeoutMs must be positive");
  await lockSchema(client, target, options.own, timeoutMs);
  let result: T;
  try {
    result = await run();
  } catch (error) {
    await unlockMigrationSchema(client, target.schema).catch(() => {});
    throw error;
  }
  await unlockMigrationSchema(client, target.schema);
  return result;
}

export async function lookupRole(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  limits?: ExtensionLoginLimits,
): Promise<ExtensionLoginRoleRow | undefined> {
  const {
    rows: [role],
  } = await client.query<ExtensionLoginRoleRow>(
    `select r.oid::int as oid, pg_catalog.shobj_description(r.oid, 'pg_authid') as marker,
       exists (
         select from pg_catalog.pg_auth_members m
         where m.roleid = r.oid and m.member = (select oid from pg_catalog.pg_roles where rolname = current_user) and m.admin_option
       ) as adopted,
       r.rolsuper or r.rolcreatedb or r.rolreplication or r.rolbypassrls as unfixable,
       r.rolcanlogin,
       not (r.rolsuper or r.rolcreatedb or r.rolreplication or r.rolbypassrls
         or r.rolcreaterole or r.rolinherit)
         and r.rolconnlimit = coalesce($2::int, r.rolconnlimit)
         and coalesce(r.rolvaliduntil, 'infinity') = 'infinity'
         and not exists (select from pg_catalog.pg_auth_members m where m.member = r.oid)
         and not exists (
           select from pg_catalog.pg_auth_members m
           where m.roleid = r.oid
             and m.member <> (select oid from pg_catalog.pg_roles where rolname = current_user)
         )
         as restricted
     from pg_catalog.pg_roles r where r.rolname = $1`,
    [target.login, limits?.extensionConnectionLimit ?? null],
  );
  return role;
}

/** Refuses a role this deployment did not create for this extension, or cannot administer. */
export function assertOwnRole(role: ExtensionLoginRoleRow, target: ExtensionLoginTarget): void {
  if (role.marker !== extensionLoginMarker(target.database, target.name)) {
    throw new ExtensionLoginError(
      "role_marker",
      `Refusing extension login ${target.login}: its marker does not name ${target.database}/${target.name}`,
    );
  }
  if (!role.adopted) {
    throw new ExtensionLoginError(
      "role_unadopted",
      `Extension login ${target.login} is not administered by ${target.provisioner}; convert it with the one-shot transfer`,
    );
  }
}

export function attributesError(target: ExtensionLoginTarget): ExtensionLoginError {
  return new ExtensionLoginError(
    "role_attributes",
    `Extension login ${target.login} has unexpected attributes (SUPERUSER, CREATEDB, REPLICATION, BYPASSRLS, CREATEROLE, INHERIT, connection limit, expiry, membership options, a membership in another role, or a member other than the provisioner)`,
  );
}

export async function lookupSchema(client: pg.ClientBase, schema: string) {
  const {
    rows: [namespace],
  } = await client.query<{ oid: number; owner: string }>(
    `select n.oid::int as oid, pg_catalog.pg_get_userbyid(n.nspowner) as owner
     from pg_catalog.pg_namespace n where n.nspname = $1`,
    [schema],
  );
  return namespace;
}

export async function lookupHandoff(client: pg.ClientBase, schema: string) {
  const {
    rows: [relation],
  } = await client.query<{ oid: number; owner: string; plain: boolean }>(
    `select c.oid::int as oid, pg_catalog.pg_get_userbyid(c.relowner) as owner,
       c.relkind = 'r' and c.relpersistence = 'p' and not c.relrowsecurity and not exists (
         select from pg_catalog.pg_inherits i where i.inhrelid = c.oid or i.inhparent = c.oid
       ) as plain
     from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and c.relname = $2`,
    [schema, EXTENSION_EFFECT_HANDOFF],
  );
  return relation;
}

/** Everything a provisioning run may change except the verifier, as one comparable text. */
export async function fingerprint(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
): Promise<string> {
  const sorted = (rows: string) =>
    `(select pg_catalog.array_to_string(pg_catalog.array_agg(x order by x), ';') from (${rows}) s(x))`;
  const {
    rows: [state],
  } = await client.query<{ state: string }>(
    `with login as (select oid from pg_catalog.pg_roles where rolname = $1),
     db as (select oid, datacl from pg_catalog.pg_database where datname = pg_catalog.current_database()),
     ns as (select oid, nspowner, nspacl from pg_catalog.pg_namespace where nspname = $2),
     handoff as (
       select c.oid, c.relowner, c.relacl from pg_catalog.pg_class c
       where c.relnamespace = (select oid from ns) and c.relname = $3
     )
     select pg_catalog.concat_ws(' | ',
       (select pg_catalog.format('%s %s %s %s %s %s %s %s %s %s %s', r.rolcanlogin, r.rolinherit,
          r.rolcreaterole, r.rolsuper, r.rolcreatedb, r.rolreplication, r.rolbypassrls,
          r.rolconnlimit, r.rolvaliduntil, pg_catalog.shobj_description(r.oid, 'pg_authid'), r.oid)
        from pg_catalog.pg_roles r where r.oid = (select oid from login)),
       ${sorted(`select s.setdatabase || ':' || c from pg_catalog.pg_db_role_setting s,
          pg_catalog.unnest(s.setconfig) c where s.setrole = (select oid from login)`)},
       ${sorted(`select pg_catalog.format('%s %s %s %s', m.grantor, m.admin_option, m.inherit_option,
          m.set_option) from pg_catalog.pg_auth_members m
          where m.roleid = (select oid from login) and m.member = (select oid from pg_catalog.pg_roles where rolname = current_user)`)},
       ${sorted(`select pg_catalog.format('%s %s %s', a.grantor, a.privilege_type, a.is_grantable)
          from db, pg_catalog.aclexplode(db.datacl) a where a.grantee = (select oid from login)`)},
       (select ns.oid || ' ' || ns.nspowner from ns),
       ${sorted(`select pg_catalog.format('%s %s %s %s', a.grantor, a.grantee, a.privilege_type,
          a.is_grantable) from ns, pg_catalog.aclexplode(ns.nspacl) a`)},
       (select handoff.oid || ' ' || handoff.relowner from handoff),
       ${sorted(`select c.relname::text from handoff
          join pg_catalog.pg_index i on i.indrelid = handoff.oid
          join pg_catalog.pg_class c on c.oid = i.indexrelid`)},
       ${sorted(`select pg_catalog.format('%s %s %s', a.grantee, a.privilege_type, a.is_grantable)
          from handoff, pg_catalog.aclexplode(handoff.relacl) a`)},
       ${sorted(`select pg_catalog.format('%s %s %s %s', att.attname, a.grantee, a.privilege_type,
          a.is_grantable) from handoff join pg_catalog.pg_attribute att on att.attrelid = handoff.oid,
          pg_catalog.aclexplode(att.attacl) a`)}
     ) as state`,
    [target.login, target.schema, EXTENSION_EFFECT_HANDOFF],
  );
  return state?.state ?? "";
}

/** Role defaults. An extension can change its own, so every run re-asserts them. */
export async function assertRoleDefaults(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  role: ExtensionLoginRoleRow,
  limits: ExtensionLoginLimits,
): Promise<void> {
  const login = pgId(target.login);
  const wanted = [
    `idle_in_transaction_session_timeout=${limits.extensionIdleTransactionTimeoutMs}ms`,
    "search_path=public",
    `statement_timeout=${limits.extensionStatementTimeoutMs}ms`,
    `temp_file_limit=${limits.extensionTempFileLimitKb}kB`,
  ];
  const { rows } = await client.query<{ global: boolean; setconfig: string[] }>(
    `select s.setdatabase = 0 as global, s.setconfig from pg_catalog.pg_db_role_setting s
     where s.setrole = $1::oid and s.setdatabase in (0, (
       select oid from pg_catalog.pg_database where datname = pg_catalog.current_database()
     ))`,
    [role.oid],
  );
  // A setting for this database wins over the role-wide default.
  if (rows.some((row) => !row.global)) {
    await client.query(`alter role ${login} in database ${pgId(target.database)} reset all`);
  }
  const current = [...(rows.find((row) => row.global)?.setconfig ?? [])].sort();
  if (current.length === wanted.length && current.every((value, i) => value === wanted[i])) return;
  await client.query(`alter role ${login} reset all`);
  for (const setting of wanted) {
    const [key, value] = setting.split("=") as [string, string];
    await client.query(`alter role ${login} set ${pgId(key)} = ${pgLiteral(value)}`);
  }
}
