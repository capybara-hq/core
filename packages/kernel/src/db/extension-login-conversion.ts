import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import type { KernelConfig } from "../config/schema.js";
import {
  EXTENSION_DB_RECONCILE_JOB,
  EXTENSION_DB_RECONCILE_QUEUE,
  extensionDbReconcileJobId,
} from "../extensions/db-login-jobs.js";
import { EXTENSION_EFFECT_HANDOFF } from "../infra/database/extension-handoff.js";
import { databaseOf, pluginSchemaName } from "./extension-db.js";
import { extensionLoginName } from "./extension-login-name.js";
import { extensionLoginMarker } from "./extension-login-provisioner.js";
import { assertSameMigrationDatabase, lockMigrationSchema } from "./migrator.js";
import { pgConnectOptions } from "./pool.js";

// The one-shot conversion from one login to split roles (provisioning spec, "Conversion: single
// login to split mode, including prod"). It runs in `capybara migrate` (init) with the bootstrap
// administrator URL (`db.extensionProvisioningUrl`), once: a database whose persisted mode is
// already `split` is left alone. Everything happens in one transaction under the schema migration
// locks, so a failed run changes nothing.

type ExtensionObject = {
  identity: string;
  kind: string | null;
  owner: string | null;
  attached_sequence: boolean;
  extension_member: boolean;
  handoff: boolean;
};

const id = pg.escapeIdentifier;
const literal = pg.escapeLiteral;

/** What the conversion did. Never a password. */
export interface SplitConversionReport {
  /** The database was already in split mode: nothing was done. */
  alreadySplit: boolean;
  /** Each known extension and the desired state its new row got (existing rows are kept). */
  extensions: { name: string; login: string; desired: "active" | "disabled"; adopted: boolean }[];
  /** Database privileges of adopted logins granted by another role than the provisioner, revoked. */
  revokedForeignGrants: { login: string; grantor: string }[];
  /** Foreign grants on extension schemas, revoked. */
  revokedSchemaGrants: string[];
  /** Roles other than the provisioner that were members of an adopted login, revoked. */
  revokedMembers: { login: string; member: string }[];
}

/** The login of a PostgreSQL URL. */
function urlLogin(url: string, setting: string): string {
  const user = new pg.Client({ connectionString: url }).user;
  if (!user) throw new Error(`${setting} names no login`);
  return user;
}

async function connect(url: string, connectTimeoutMs?: number): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString: url,
    ...pgConnectOptions({ connectTimeoutMs }),
  });
  client.on("error", () => {});
  await client.connect();
  return client;
}

/**
 * Moves an existing plugin schema and the objects in it to the extension's login. The handoff
 * table stays out of it: it goes to the provisioner ({@link handOverHandoff}).
 */
async function transferExtensionSchema(
  client: pg.ClientBase,
  schema: string,
  target: string,
  sources: ReadonlySet<string>,
): Promise<boolean> {
  await lockMigrationSchema(client, schema, "transaction");
  const {
    rows: [namespace],
  } = await client.query<{ oid: number; owner: string }>(
    `select oid, pg_catalog.pg_get_userbyid(nspowner) as owner
       from pg_catalog.pg_namespace where nspname = $1`,
    [schema],
  );
  if (!namespace) return false;
  if (namespace.owner !== target && !sources.has(namespace.owner)) {
    throw new Error(`Unexpected owner ${namespace.owner} for extension schema ${schema}`);
  }

  const { rows: objects } = await client.query<ExtensionObject>(
    `
    with objects(classid, objid) as (
      select 'pg_class'::regclass::oid, oid from pg_class
        where relnamespace = $1::oid and relkind in ('r', 'p', 'v', 'm', 'S', 'f')
      union
      select 'pg_proc'::regclass::oid, oid from pg_proc where pronamespace = $1::oid
      union
      select d.classid, d.objid from pg_depend d
        where d.refclassid = 'pg_namespace'::regclass and d.refobjid = $1::oid
          and d.objsubid = 0 and d.deptype = 'n' and d.classid <> 'pg_extension'::regclass
    )
    select object.identity,
      case
        when c.relkind in ('r', 'p') then 'TABLE'
        when c.relkind = 'v' then 'VIEW'
        when c.relkind = 'm' then 'MATERIALIZED VIEW'
        when c.relkind = 'f' then 'FOREIGN TABLE'
        when c.relkind = 'S' then 'SEQUENCE'
        when p.oid is not null then 'ROUTINE'
        when t.typtype = 'd' then 'DOMAIN'
        when t.oid is not null then 'TYPE'
      end as kind,
      pg_get_userbyid(coalesce(c.relowner, p.proowner, t.typowner)) as owner,
      c.relkind = 'S' and exists (
        select from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid
          and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i')
      ) as attached_sequence,
      exists (
        select from pg_depend d where d.classid = o.classid and d.objid = o.objid
          and d.objsubid = 0 and d.refclassid = 'pg_extension'::regclass and d.deptype = 'e'
      ) as extension_member,
      (c.relname = $2 or (t.typname = $2 and t.typrelid <> 0)) as handoff
    from objects o
    cross join lateral pg_identify_object(o.classid, o.objid, 0) object
    left join pg_class c on o.classid = 'pg_class'::regclass and c.oid = o.objid
    left join pg_proc p on o.classid = 'pg_proc'::regclass and p.oid = o.objid
    left join pg_type t on o.classid = 'pg_type'::regclass and t.oid = o.objid
    order by object.identity
  `,
    [namespace.oid, EXTENSION_EFFECT_HANDOFF],
  );
  const owned = objects.filter((object) => !object.handoff);
  const unexpected = owned.filter(
    (object) =>
      !object.kind ||
      object.extension_member ||
      (object.owner !== target && object.owner !== namespace.owner),
  );
  if (unexpected.length) {
    const names = unexpected.map(
      (object) => `${object.identity} (owner ${object.owner ?? "unknown"})`,
    );
    throw new Error(`Unexpected objects in extension schema ${schema}: ${names.join(", ")}`);
  }

  const quotedTarget = id(target);
  if (namespace.owner !== target) {
    await client.query(`alter schema ${id(schema)} owner to ${quotedTarget}`);
  }
  // PostgreSQL moves table-owned sequences, row types and indexes with their parent table.
  for (const object of owned) {
    if (object.kind && object.owner !== target && !object.attached_sequence) {
      // Kind is from the fixed catalog mapping. PostgreSQL returns the quoted object identity.
      await client.query(`alter ${object.kind} ${object.identity} owner to ${quotedTarget}`);
    }
  }
  return true;
}

/**
 * Hands an existing handoff table to the provisioner with the append-only grants: the extension
 * may only insert, the relay login reads, deletes and updates the delivery columns. Only a plain
 * table owned by the provisioner already, the administrator or a legacy kernel login is taken
 * over; one the extension's login owns (or anything else) is refused. A missing table is left to
 * the reconcile, which creates it.
 */
async function handOverHandoff(
  client: pg.ClientBase,
  schema: string,
  login: string,
  provisioner: string,
  relay: string,
  legacyOwners: ReadonlySet<string>,
): Promise<void> {
  const ns = id(schema);
  const table = `${ns}.${id(EXTENSION_EFFECT_HANDOFF)}`;
  const lookup = async () => {
    const { rows } = await client.query<{ oid: number; owner: string; plain: boolean }>(
      `select c.oid, pg_catalog.pg_get_userbyid(c.relowner) as owner,
        c.relkind = 'r' and c.relpersistence = 'p' and not c.relrowsecurity and not exists (
          select from pg_catalog.pg_inherits where inhrelid = c.oid or inhparent = c.oid
        ) as plain
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2`,
      [schema, EXTENSION_EFFECT_HANDOFF],
    );
    return rows[0];
  };
  const valid = (relation: { owner: string; plain: boolean }) =>
    relation.plain && (relation.owner === provisioner || legacyOwners.has(relation.owner));
  const invalid = () => new Error(`Invalid handoff owner or type for ${schema}`);
  const existing = await lookup();
  if (!existing) return;
  if (!valid(existing)) throw invalid();
  // The migration advisory lock covers Capybara sessions. The relation lock also excludes SQL
  // DDL from other clients while the ownership and grants change.
  await client.query(`lock table only ${table} in access exclusive mode`);
  const locked = await lookup();
  if (!locked || locked.oid !== existing.oid || !valid(locked)) throw invalid();
  if (locked.owner !== provisioner) {
    await client.query(`alter table ${table} owner to ${id(provisioner)}`);
  }
  // Replace every other grant, column ACLs included, which a table-wide REVOKE would leave behind.
  const { rows: grants } = await client.query<{ recipient: string; column_name: string | null }>(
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
    from grants where grantee <> to_regrole($2)
    order by column_name nulls first, recipient`,
    [locked.oid, provisioner],
  );
  for (const grant of grants) {
    const privilege = grant.column_name ? `all (${id(grant.column_name)})` : "all";
    await client.query(`revoke ${privilege} on table ${table} from ${grant.recipient} cascade`);
  }
  // As the administrator, grants on the table are recorded as made by its owner, the provisioner.
  await client.query(`grant insert (id, envelope) on table ${table} to ${id(login)}`);
  await client.query(`grant usage on schema ${ns} to ${id(relay)}`);
  await client.query(`grant select, delete on table ${table} to ${id(relay)}`);
  await client.query(
    `grant update (attempts, last_error, next_attempt_at, parked_at) on table ${table} to ${id(relay)}`,
  );
}

/** Revokes grants on an extension schema to anyone but its owner, the provisioner and the relay. */
async function revokeForeignSchemaGrants(
  client: pg.ClientBase,
  schema: string,
  provisioner: string,
  relay: string,
): Promise<string[]> {
  const { rows } = await client.query<{ grantee: string | null; privilege: "USAGE" | "CREATE" }>(
    `select distinct case when acl.grantee = 0 then null else pg_get_userbyid(acl.grantee) end as grantee,
       acl.privilege_type as privilege
     from pg_namespace n cross join lateral aclexplode(n.nspacl) acl
     where n.nspname = $1 and acl.grantee <> n.nspowner
       and acl.grantee is distinct from to_regrole($2)
       and not (acl.grantee = to_regrole($3) and acl.privilege_type = 'USAGE')
     order by grantee, privilege`,
    [schema, provisioner, relay],
  );
  const revoked: string[] = [];
  for (const { grantee, privilege } of rows) {
    const recipient = grantee === null ? "PUBLIC" : id(grantee);
    await client.query(`revoke ${privilege} on schema ${id(schema)} from ${recipient} cascade`);
    revoked.push(`Revoked foreign ${privilege} on schema ${id(schema)} from ${recipient}`);
  }
  return revoked;
}

/**
 * Creates the extension's login, or adopts the existing role of that name when its marker names
 * this database and extension, re-asserts its restricted attributes, and grants it to the
 * provisioner `WITH ADMIN TRUE, INHERIT FALSE, SET TRUE`: from then on the provisioner administers
 * it and may act as it, without inheriting its privileges. A new role is NOLOGIN until the
 * reconcile gives it a password.
 */
async function createOrAdoptLogin(
  client: pg.ClientBase,
  input: {
    database: string;
    name: string;
    login: string;
    provisioner: string;
    connectionLimit: number;
  },
): Promise<{
  adopted: boolean;
  revoked: { login: string; grantor: string }[];
  members: { login: string; member: string }[];
}> {
  const { database, name, login, provisioner } = input;
  const marker = extensionLoginMarker(database, name);
  const {
    rows: [role],
  } = await client.query<{ oid: number; marker: string | null }>(
    `select r.oid::int as oid, pg_catalog.shobj_description(r.oid, 'pg_authid') as marker
     from pg_catalog.pg_roles r where r.rolname = $1`,
    [login],
  );
  if (role && role.marker !== marker) {
    throw new Error(
      `Refusing to adopt the role ${login}: its comment does not mark it as the extension login for ${database}/${name}`,
    );
  }
  if (!role) {
    await client.query(`create role ${id(login)} nologin`);
    await client.query(`comment on role ${id(login)} is ${literal(marker)}`);
  }
  await client.query(
    `alter role ${id(login)} nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit
       connection limit ${input.connectionLimit} valid until 'infinity'`,
  );
  await client.query(
    `grant ${id(login)} to ${id(provisioner)} with admin true, inherit false, set true`,
  );
  // Nobody but the provisioner may act as the login or inherit its privileges: every other
  // membership in it goes, revoked as the grantor that made it.
  const { rows: members } = await client.query<{ member: string; grantor: string }>(
    `select pg_catalog.pg_get_userbyid(m.member) as member,
       pg_catalog.pg_get_userbyid(m.grantor) as grantor
     from pg_catalog.pg_auth_members m
     where m.roleid = (select oid from pg_catalog.pg_roles where rolname = $1)
       and m.member <> (select oid from pg_catalog.pg_roles where rolname = $2)
     order by 1, 2`,
    [login, provisioner],
  );
  for (const { member, grantor } of members) {
    await client.query(`revoke ${id(login)} from ${id(member)} granted by ${id(grantor)} cascade`);
  }
  // A database privilege another role granted would block the login's purge, and provisioning
  // refuses it (connect_foreign): each grantor's grants are revoked as that grantor. The
  // reconcile then grants CONNECT again as the provisioner.
  const { rows: foreign } = await client.query<{ grantor: string }>(
    `select distinct pg_catalog.pg_get_userbyid(a.grantor) as grantor
     from pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
     where d.datname = pg_catalog.current_database()
       and a.grantee = (select oid from pg_catalog.pg_roles where rolname = $1)
       and a.grantor <> (select oid from pg_catalog.pg_roles where rolname = $2)
     order by 1`,
    [login, provisioner],
  );
  for (const { grantor } of foreign) {
    await client.query(`set local role ${id(grantor)}`);
    await client.query(`revoke all on database ${id(database)} from ${id(login)} cascade`);
    await client.query("reset role");
    await client.query("set local search_path = pg_catalog");
  }
  const { rows: left } = await client.query<{ grantor: string }>(
    `select pg_catalog.pg_get_userbyid(a.grantor) as grantor
     from pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
     where d.datname = pg_catalog.current_database()
       and a.grantee = (select oid from pg_catalog.pg_roles where rolname = $1)
       and a.grantor <> (select oid from pg_catalog.pg_roles where rolname = $2)`,
    [login, provisioner],
  );
  if (left.length) {
    throw new Error(
      `Could not revoke the database privileges of ${login} granted by ${left.map((g) => g.grantor).join(", ")}`,
    );
  }
  return {
    adopted: role !== undefined,
    revoked: foreign.map(({ grantor }) => ({ login, grantor })),
    members: [...new Set(members.map(({ member }) => member))].map((member) => ({ login, member })),
  };
}

/**
 * The one-shot conversion from one login to split roles. `db.extensionProvisioningUrl` must
 * authenticate as a PostgreSQL superuser (the bootstrap administrator), `db.provisionerUrl` as the
 * provisioner db-roles.sql created, both on the database of `db.url`. For every extension with
 * server code the kernel knows (`declaredNames` from the startup config, plus every install and
 * every name an install ever owned, bootstrap installs included):
 * - creates its login, or adopts the existing `cap_ext_*` role whose marker names it, and grants
 *   it to the provisioner (`ADMIN`, `SET`, no `INHERIT`); for an adopted login, revokes every
 *   other role's membership in it and database privileges granted by any other role than the
 *   provisioner;
 * - transfers its existing schema to the login and hands its handoff table to the provisioner
 *   with the append-only grants, revoking foreign schema grants;
 * - writes its `extension_db_logins` row (`active` when it is declared or its install is enabled,
 *   `disabled` otherwise) and owes the reconcile, which seals a fresh password and rotates the
 *   login to it (an earlier password stops working).
 * Then it persists the `split` mode marker, in the same transaction. Password files are never
 * read. A database already persisted as `split` is left alone.
 */
export async function convertToSplitRoles(
  db: KernelConfig["db"],
  declaredNames: Iterable<string>,
): Promise<SplitConversionReport> {
  const adminUrl = db.extensionProvisioningUrl;
  if (db.mode !== "split" || adminUrl === undefined) {
    throw new Error(
      "The conversion to split roles needs db.mode split and db.extensionProvisioningUrl",
    );
  }
  if (db.provisionerUrl === undefined) {
    throw new Error("The conversion to split roles needs db.provisionerUrl");
  }
  const provisioner = urlLogin(db.provisionerUrl, "db.provisionerUrl");
  const relay = urlLogin(db.url, "db.url");
  const database = databaseOf(db.url);
  const owner = await connect(adminUrl, db.connectTimeoutMs);
  const report: SplitConversionReport = {
    alreadySplit: false,
    extensions: [],
    revokedForeignGrants: [],
    revokedSchemaGrants: [],
    revokedMembers: [],
  };
  try {
    const {
      rows: [admin],
    } = await owner.query<{ rolsuper: boolean; database: string }>(
      `select r.rolsuper, pg_catalog.current_database() as database
       from pg_catalog.pg_roles r where r.rolname = current_user`,
    );
    if (!admin?.rolsuper)
      throw new Error("db.extensionProvisioningUrl must authenticate as a PostgreSQL superuser");
    if (admin.database !== database)
      throw new Error("db.extensionProvisioningUrl must name the database of db.url");
    await lockMigrationSchema(owner, "extension-provisioning", "session");
    await owner.query("begin");
    try {
      await owner.query("set local search_path = pg_catalog");
      await owner.query("set local lock_timeout = '30s'");
      const {
        rows: [mode],
      } = await owner.query<{ mode: string }>("select mode from capybara.database_mode");
      if (mode?.mode === "split") {
        await owner.query("rollback");
        report.alreadySplit = true;
        return report;
      }
      // The runtime and provisioner URLs authenticate, and on this very database.
      for (const [url, setting] of [
        [db.url, "db.url"],
        [db.provisionerUrl, "db.provisionerUrl"],
      ] as const) {
        const other = await connect(url, db.connectTimeoutMs).catch((cause: unknown) => {
          throw new Error(`Cannot connect with ${setting} to verify the conversion`, { cause });
        });
        try {
          await assertSameMigrationDatabase(owner, other);
        } catch (cause) {
          throw new Error(`${setting} must name the database of db.extensionProvisioningUrl`, {
            cause,
          });
        } finally {
          await other.end();
        }
      }
      const {
        rows: [role],
      } = await owner.query<{ fit: boolean }>(
        `select r.rolcanlogin and r.rolcreaterole and not (r.rolsuper or r.rolinherit
           or r.rolcreatedb or r.rolreplication or r.rolbypassrls) as fit
         from pg_catalog.pg_roles r where r.rolname = $1`,
        [provisioner],
      );
      if (!role?.fit) {
        throw new Error(
          `The provisioner login ${provisioner} is missing or has the wrong attributes; run docker/db-roles.sql`,
        );
      }
      const {
        rows: [legacy],
      } = await owner.query<{ login: string; kernel_owner: string; single_login: string }>(`
        select current_user as login, pg_get_userbyid(nspowner) as kernel_owner,
          coalesce(nullif(current_setting('capybara.bootstrap_legacy_role', true), ''), 'capybara') as single_login
        from pg_catalog.pg_namespace where nspname = 'capybara'
      `);
      if (!legacy) throw new Error("Could not read the kernel schema owner");
      const legacyOwners = new Set([legacy.login, legacy.kernel_owner, legacy.single_login]);

      // Every extension with server code the kernel knows: declared in the config, installed
      // (bootstrap installs included), or owning its name from an earlier install (retained data).
      const { rows: known } = await owner.query<{ name: string; enabled: boolean }>(
        `select name, bool_or(enabled) as enabled from (
           select name, desired_state = 'enabled' as enabled from capybara.extension_installs
           union all select name, false from capybara.extension_name_owners
           union all select name, desired = 'active' from capybara.extension_db_logins
         ) n group by name`,
      );
      const enabled = new Map(known.map((row) => [row.name, row.enabled]));
      for (const name of declaredNames) enabled.set(name, true);
      for (const name of [...enabled.keys()].sort()) {
        if (!EXTENSION_NAME_RE.test(name)) throw new Error(`Invalid extension name: ${name}`);
        const login = extensionLoginName(database, name);
        const schema = pluginSchemaName(name);
        const desired = enabled.get(name) ? "active" : "disabled";
        const { adopted, revoked, members } = await createOrAdoptLogin(owner, {
          database,
          name,
          login,
          provisioner,
          connectionLimit: db.extensionConnectionLimit,
        });
        report.revokedForeignGrants.push(...revoked);
        report.revokedMembers.push(...members);
        if (await transferExtensionSchema(owner, schema, login, legacyOwners)) {
          await handOverHandoff(owner, schema, login, provisioner, relay, legacyOwners);
          report.revokedSchemaGrants.push(
            ...(await revokeForeignSchemaGrants(owner, schema, provisioner, relay)),
          );
        }
        // The row and its owed reconcile, which seals a fresh password and applies it.
        const {
          rows: [row],
        } = await owner.query<{ generation: number }>(
          `insert into capybara.extension_db_logins (name, desired) values ($1, $2)
           on conflict (name) do nothing returning generation`,
          [name, desired],
        );
        if (row) {
          await owner.query(
            `insert into capybara.outbox (queue, job_name, job_id, data)
             values ($1, $2, $3, $4::jsonb)
             on conflict (queue, job_id) where dead_at is null do nothing`,
            [
              EXTENSION_DB_RECONCILE_QUEUE,
              EXTENSION_DB_RECONCILE_JOB,
              extensionDbReconcileJobId(name, row.generation),
              JSON.stringify({ name }),
            ],
          );
        }
        report.extensions.push({ name, login, desired, adopted });
      }
      // Only the conversion persists split mode; every process compares db.mode with it.
      await owner.query(
        `insert into capybara.database_mode (singleton, mode) values (true, 'split')
         on conflict (singleton) do update set mode = excluded.mode, changed_at = pg_catalog.now()`,
      );
      await owner.query("commit");
    } catch (error) {
      await owner.query("rollback").catch(() => {});
      throw error;
    }
  } finally {
    await owner.end();
  }
  return report;
}
