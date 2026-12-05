import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import type { KernelConfig } from "../config/schema.js";
import { EXTENSION_EFFECT_HANDOFF } from "../infra/database/extension-handoff.js";
import { pluginSchemaName } from "./extension-db.js";
import {
  createHandoffIndex,
  createHandoffTable,
  HANDOFF_INDEX_NAMES,
} from "./extension-handoff-ddl.js";
import { extensionLoginName } from "./extension-login-name.js";
import { lockMigrationSchema, unlockMigrationSchema } from "./migrator.js";
import { passwordDerivedScramSalt, SCRAM_ITERATIONS, scramVerifier } from "./scram-verifier.js";

// Run-time operations of `capybara_provisioner` (PostgreSQL 16+ CREATEROLE, no superuser) on one
// extension's login, schema and handoff table. The caller holds the extension lock, which
// serializes the role-level steps. Schema work also holds the schema migration lock on the
// provisioner session.

/**
 * Typed refusals. The reconcile records them as `failed: <code>`, except the `retryable` ones,
 * which it retries later. Messages carry no secret.
 */
export type ExtensionLoginErrorCode =
  /** The role exists but its marker comment names another database or extension. */
  | "role_marker"
  /** The role carries the right marker but the provisioner holds no ADMIN option on it. */
  | "role_unadopted"
  /**
   * Attributes the provisioner cannot re-assert differ (or differ after re-asserting), or the
   * login is a member of a role.
   */
  | "role_attributes"
  /** The provisioner could not grant CONNECT on the database (no grant option). */
  | "connect_grant"
  /** Another role than the provisioner granted the login CONNECT on the database. */
  | "connect_foreign"
  /**
   * Retryable: the schema migration lock stayed held by the login's own migration (provision)
   * or by a role the provisioner does not administer.
   */
  | "schema_lock_busy"
  /** The relay login is missing or is the extension login itself. */
  | "relay_login"
  /** `plugin_<name>` exists and belongs to another role. */
  | "schema_owner"
  /** A relation not owned by the provisioner is in the way of the handoff table. */
  | "handoff"
  /** Setting the verifier failed. */
  | "password"
  /** Purge: the login owns objects outside its schema; the message lists them. */
  | "owned_outside_schema"
  /** Retryable. Disable or purge: a session of the login survived termination. */
  | "sessions_remaining"
  /** Purge: `DROP ROLE` is blocked, e.g. by a privilege another role granted to the login. */
  | "role_dependencies";

const RETRYABLE: ReadonlySet<ExtensionLoginErrorCode> = new Set([
  "schema_lock_busy",
  "sessions_remaining",
]);

export class ExtensionLoginError extends Error {
  readonly code: ExtensionLoginErrorCode;
  /** A later run may succeed without anyone changing anything. */
  readonly retryable: boolean;

  constructor(code: ExtensionLoginErrorCode, message: string) {
    super(message);
    this.name = "ExtensionLoginError";
    this.code = code;
    this.retryable = RETRYABLE.has(code);
  }
}

/**
 * The comment of an extension schema the provisioner created empty: no retained data, so an install
 * of the name may follow.
 */
export const EMPTY_EXTENSION_SCHEMA_COMMENT = "Capybara provisioned empty extension schema";

/** How long one attempt waits for the schema migration lock (default 30 s). */
export type SchemaLockWait = { schemaLockTimeoutMs?: number };

export type ExtensionLoginLimits = Pick<
  KernelConfig["db"],
  | "extensionConnectionLimit"
  | "extensionStatementTimeoutMs"
  | "extensionIdleTransactionTimeoutMs"
  | "extensionTempFileLimitKb"
>;

/** The comment that marks a role as the login of one extension in one database. */
export function extensionLoginMarker(database: string, name: string): string {
  return `Capybara extension login for ${database}/${name}`;
}

export interface ProvisionedExtensionLogin {
  login: string;
  schema: string;
  /** The role did not exist before this run. */
  created: boolean;
  /**
   * Anything besides the verifier changed: the role, its defaults, memberships, CONNECT, the
   * schema or its grants, the handoff table or its grants. The verifier is set on every run.
   */
  changed: boolean;
  /** What the reconcile records in `capybara.extension_handoff_tables`. */
  handoff: { oid: number; owner: string };
}

export interface DisabledExtensionLogin {
  login: string;
  /** False when no role exists; nothing was done. */
  present: boolean;
  /** The role could log in before this run. */
  changed: boolean;
  /** Sessions terminated in this run. */
  terminated: number;
}

export type PurgedExtensionLogin =
  | { outcome: "purged"; login: string; schema: string }
  /** Owed handoff rows remain; nothing was dropped. The login is disabled. Retry later. */
  | { outcome: "settling"; login: string; schema: string; owedRows: number }
  /** Neither the role nor the schema exists. */
  | { outcome: "absent"; login: string; schema: string };

type Target = {
  name: string;
  database: string;
  login: string;
  schema: string;
  provisioner: string;
};

type RoleRow = {
  oid: number;
  marker: string | null;
  adopted: boolean;
  unfixable: boolean;
  rolcanlogin: boolean;
  restricted: boolean;
};

const id = pg.escapeIdentifier;
const literal = pg.escapeLiteral;

async function openTarget(client: pg.ClientBase, name: string): Promise<Target> {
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

async function transaction<T>(client: pg.ClientBase, run: () => Promise<T>): Promise<T> {
  await client.query("begin");
  try {
    await client.query("set local search_path = pg_catalog, pg_temp");
    await client.query("set local lock_timeout = '30s'");
    const result = await run();
    await client.query("commit");
    return result;
  } catch (error) {
    // Rollback also undoes a SET ROLE made in the transaction.
    await client.query("rollback").catch(() => {});
    throw error;
  }
}

/**
 * Inside a transaction: serializes changes to the database's ACL (one `pg_database` row) across
 * provisioner sessions until the transaction ends.
 */
async function lockDatabaseAcl(client: pg.ClientBase): Promise<void> {
  await client.query(
    "select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('capybara-extension-connect-grant'))",
  );
}

/** Inside a transaction: act as `role`, with the provisioner's search path. */
async function asRole<T>(client: pg.ClientBase, role: string, run: () => Promise<T>) {
  await client.query(`set role ${id(role)}`);
  await client.query("set local search_path = pg_catalog, pg_temp");
  const result = await run();
  await client.query("reset role");
  return result;
}

/** Inside a transaction: act as the extension's login. */
function asLogin<T>(client: pg.ClientBase, target: Target, run: () => Promise<T>) {
  return asRole(client, target.login, run);
}

async function tryLockSchema(client: pg.ClientBase, schema: string, timeoutMs: number) {
  try {
    await transaction(client, async () => {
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
async function lockHolders(client: pg.ClientBase, target: Target, own: boolean) {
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
  target: Target,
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
    await transaction(client, () =>
      asRole(client, holder.role, () =>
        client.query("select pg_catalog.pg_terminate_backend($1, 5000)", [holder.pid]),
      ),
    );
  }
  if (!(await tryLockSchema(client, target.schema, timeoutMs))) throw busy();
}

/** Holds the schema migration lock for the whole run, across its transactions. */
async function withSchemaLock<T>(
  client: pg.ClientBase,
  target: Target,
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

async function lookupRole(
  client: pg.ClientBase,
  target: Target,
  limits?: ExtensionLoginLimits,
): Promise<RoleRow | undefined> {
  const {
    rows: [role],
  } = await client.query<RoleRow>(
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
function assertOwnRole(role: RoleRow, target: Target): void {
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

function attributesError(target: Target): ExtensionLoginError {
  return new ExtensionLoginError(
    "role_attributes",
    `Extension login ${target.login} has unexpected attributes (SUPERUSER, CREATEDB, REPLICATION, BYPASSRLS, CREATEROLE, INHERIT, connection limit, expiry, membership options, a membership in another role, or a member other than the provisioner)`,
  );
}

async function lookupSchema(client: pg.ClientBase, schema: string) {
  const {
    rows: [namespace],
  } = await client.query<{ oid: number; owner: string }>(
    `select n.oid::int as oid, pg_catalog.pg_get_userbyid(n.nspowner) as owner
     from pg_catalog.pg_namespace n where n.nspname = $1`,
    [schema],
  );
  return namespace;
}

async function lookupHandoff(client: pg.ClientBase, schema: string) {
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
async function fingerprint(client: pg.ClientBase, target: Target): Promise<string> {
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
async function assertRoleDefaults(
  client: pg.ClientBase,
  target: Target,
  role: RoleRow,
  limits: ExtensionLoginLimits,
): Promise<void> {
  const login = id(target.login);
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
    await client.query(`alter role ${login} in database ${id(target.database)} reset all`);
  }
  const current = [...(rows.find((row) => row.global)?.setconfig ?? [])].sort();
  if (current.length === wanted.length && current.every((value, i) => value === wanted[i])) return;
  await client.query(`alter role ${login} reset all`);
  for (const setting of wanted) {
    const [key, value] = setting.split("=") as [string, string];
    await client.query(`alter role ${login} set ${id(key)} = ${literal(value)}`);
  }
}

/**
 * Brings an extension's login to `active`: creates or verifies the role (marker, attributes,
 * connection limit, defaults, LOGIN), sets the verifier of `password`, grants CONNECT, creates
 * the schema owned by the login, re-asserts the schema grants (as the login) and creates or
 * verifies the handoff table the provisioner owns, with its append-only grants. One transaction.
 */
export async function provisionExtensionLogin(
  client: pg.ClientBase,
  input: {
    name: string;
    password: string;
    limits: ExtensionLoginLimits;
    relayLogin: string;
  } & SchemaLockWait,
): Promise<ProvisionedExtensionLogin> {
  const { password, limits, relayLogin } = input;
  const target = await openTarget(client, input.name);
  // The login's own migration holds the lock legitimately: wait for it, never end it.
  const lock = { own: false, timeoutMs: input.schemaLockTimeoutMs };
  return withSchemaLock(client, target, lock, () =>
    transaction(client, async () => {
      const login = id(target.login);
      const schema = id(target.schema);
      const provisioner = id(target.provisioner);
      const relay = id(relayLogin);
      const { rows: relays } = await client.query(
        "select from pg_catalog.pg_roles where rolname = $1",
        [relayLogin],
      );
      if (!relays.length || relayLogin === target.login || relayLogin === target.provisioner) {
        throw new ExtensionLoginError(
          "relay_login",
          `The relay login ${relayLogin} must exist and differ from the extension and provisioner logins`,
        );
      }
      const before = await fingerprint(client, target);

      let role = await lookupRole(client, target);
      const created = !role;
      if (!role) {
        await client.query(
          `create role ${login} nologin nosuperuser nocreatedb nocreaterole noreplication
             nobypassrls noinherit connection limit ${limits.extensionConnectionLimit}`,
        );
        await client.query(
          `comment on role ${login} is ${literal(extensionLoginMarker(target.database, target.name))}`,
        );
        role = await lookupRole(client, target);
        if (!role) throw new Error(`Could not create extension login ${target.login}`);
      }
      assertOwnRole(role, target);
      // PostgreSQL lets only a role holding SUPERUSER, CREATEDB, REPLICATION or BYPASSRLS name
      // those attributes in ALTER ROLE, so they are verified. Created roles never have them.
      if (role.unfixable) throw attributesError(target);
      await client.query(
        `alter role ${login} nocreaterole noinherit
           connection limit ${limits.extensionConnectionLimit} valid until 'infinity'`,
      );
      // SET lets the provisioner act as the login; it never inherits the login's privileges.
      await client.query(`grant ${login} to ${provisioner} with inherit false, set true`);
      const { rows: inheriting } = await client.query(
        `select from pg_catalog.pg_auth_members
         where roleid = $1::oid and member = (select oid from pg_catalog.pg_roles where rolname = current_user) and inherit_option`,
        [role.oid],
      );
      if (inheriting.length) throw attributesError(target);

      // deterministic per password: an unchanged password re-applies the identical verifier
      const verifier = scramVerifier(
        password,
        passwordDerivedScramSalt(password),
        SCRAM_ITERATIONS,
      );
      try {
        await client.query(`alter role ${login} password ${literal(verifier)}`);
      } catch (error) {
        // Connection loss and shutdown (classes 08 and 57) stay retryable plain errors. A pg
        // error does not carry the statement, so the verifier stays out of it.
        const code = (error as { code?: unknown }).code;
        // Socket errors (ECONNRESET, EPIPE, ETIMEDOUT, ...) carry no SQLSTATE: rethrown too.
        if (typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code)) throw error;
        if (code.startsWith("08") || code.startsWith("57")) throw error;
        throw new ExtensionLoginError(
          "password",
          `Could not set the PostgreSQL password for extension ${target.name}`,
        );
      }
      await assertRoleDefaults(client, target, role, limits);
      await client.query(`alter role ${login} login`);

      // PUBLIC has no CONNECT. Without the grant option PostgreSQL only warns, so check.
      const databaseGrants = async () =>
        (
          await client.query<{ grantor: string; privilege: string }>(
            `select pg_catalog.pg_get_userbyid(a.grantor) as grantor, a.privilege_type as privilege
             from pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
             where d.datname = pg_catalog.current_database() and a.grantee = $1::oid`,
            [role.oid],
          )
        ).rows;
      let connect = await databaseGrants();
      if (!connect.some((g) => g.grantor === target.provisioner && g.privilege === "CONNECT")) {
        // Every grant rewrites the database's one pg_database row: concurrent reconciles of other
        // extensions would fail with "tuple concurrently updated", so they take turns.
        await lockDatabaseAcl(client);
        await client.query(`grant connect on database ${id(target.database)} to ${login}`);
        connect = await databaseGrants();
      }
      const own = (grant: { grantor: string; privilege: string }) =>
        grant.grantor === target.provisioner && grant.privilege === "CONNECT";
      if (!connect.some(own)) {
        throw new ExtensionLoginError(
          "connect_grant",
          `${target.provisioner} cannot grant CONNECT on database ${target.database}; rerun docker/db-roles.sql`,
        );
      }
      // The provisioner revokes its own grant on purge; another grantor's would block DROP ROLE.
      const others = connect.filter((grant) => grant.grantor !== target.provisioner);
      if (others.length) {
        throw new ExtensionLoginError(
          "connect_foreign",
          `Extension login ${target.login} also holds database privileges granted by ${[
            ...new Set(others.map((grant) => grant.grantor)),
          ].join(", ")}; revoke them`,
        );
      }

      const namespace = await lookupSchema(client, target.schema);
      if (!namespace) {
        await client.query(`create schema ${schema} authorization ${login}`);
        // An empty provisioned schema is no retained data (an install of the name may follow);
        // only its owner, the login, may comment on it.
        await asLogin(client, target, () =>
          client.query(`comment on schema ${schema} is ${literal(EMPTY_EXTENSION_SCHEMA_COMMENT)}`),
        );
      } else if (namespace.owner !== target.login) {
        throw new ExtensionLoginError(
          "schema_owner",
          `Extension schema ${target.schema} belongs to ${namespace.owner}, not ${target.login}`,
        );
      }
      // The login owns the schema and may revoke these as their grantor, so they are re-asserted.
      await asLogin(client, target, async () => {
        await client.query(`grant usage, create on schema ${schema} to ${provisioner}`);
        await client.query(`grant usage on schema ${schema} to ${relay}`);
      });

      const table = `${schema}.${id(EXTENSION_EFFECT_HANDOFF)}`;
      const foreign = () =>
        new ExtensionLoginError(
          "handoff",
          `A relation not owned by ${target.provisioner} is in the way of ${target.schema}.${EXTENSION_EFFECT_HANDOFF}`,
        );
      const existing = await lookupHandoff(client, target.schema);
      if (existing && (existing.owner !== target.provisioner || !existing.plain)) throw foreign();
      try {
        if (!existing) {
          // Strict DDL: an object that appears after the lookup, or a relation that pre-empts an
          // index name in the extension-owned schema, fails instead of being adopted or skipped.
          await client.query(createHandoffTable(table, false, false));
        } else {
          const { rows: indexes } = await client.query<{ name: string }>(
            `select c.relname as name from pg_catalog.pg_index i
             join pg_catalog.pg_class c on c.oid = i.indexrelid where i.indrelid = $1::oid`,
            [existing.oid],
          );
          const present = new Set(indexes.map((index) => index.name));
          for (const name of HANDOFF_INDEX_NAMES.filter((name) => !present.has(name))) {
            await client.query(createHandoffIndex(table, name, false));
          }
        }
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "42P07" || code === "42710") throw foreign();
        throw error;
      }
      // Revoked from the relay too, so no extra privilege (from a converted table) survives.
      await client.query(`revoke all on table ${table} from public, ${login}, ${relay}`);
      await client.query(`grant insert (id, envelope) on table ${table} to ${login}`);
      await client.query(`grant select, delete on table ${table} to ${relay}`);
      await client.query(
        `grant update (attempts, last_error, next_attempt_at, parked_at) on table ${table} to ${relay}`,
      );
      const handoff = await lookupHandoff(client, target.schema);
      if (!handoff || handoff.owner !== target.provisioner || !handoff.plain) throw foreign();

      const verified = await lookupRole(client, target, limits);
      if (!verified?.restricted || !verified.rolcanlogin) throw attributesError(target);
      const after = await fingerprint(client, target);
      return {
        login: target.login,
        schema: target.schema,
        created,
        changed: created || before !== after,
        handoff: { oid: handoff.oid, owner: handoff.owner },
      };
    }),
  );
}

/**
 * Ends every session of the login. `pg_terminate_backend` needs the privileges of the role,
 * which a SET-only membership does not give, so it runs as the login. Each call waits for the
 * backend to exit; a fresh transaction then confirms that none is left.
 */
async function terminateSessions(
  client: pg.ClientBase,
  target: Target,
  oid: number,
): Promise<number> {
  const terminated = await transaction(client, () =>
    asLogin(client, target, async () => {
      const { rows } = await client.query<{ terminated: number }>(
        `select pg_catalog.count(*) filter (where done)::int as terminated from (
           select pg_catalog.pg_terminate_backend(pid, 5000) as done
           from pg_catalog.pg_stat_activity
           where usesysid = $1::oid and pid <> pg_catalog.pg_backend_pid()
         ) s`,
        [oid],
      );
      return rows[0]?.terminated ?? 0;
    }),
  );
  const { rows: remaining } = await client.query(
    "select from pg_catalog.pg_stat_activity where usesysid = $1::oid",
    [oid],
  );
  if (remaining.length) {
    throw new ExtensionLoginError(
      "sessions_remaining",
      `${remaining.length} session(s) of extension login ${target.login} survived termination`,
    );
  }
  return terminated;
}

/** NOLOGIN is committed first, so no new session can start while the old ones end. */
async function disableRole(client: pg.ClientBase, target: Target) {
  return transaction(client, async () => {
    const role = await lookupRole(client, target);
    if (!role) return undefined;
    assertOwnRole(role, target);
    if (role.rolcanlogin) await client.query(`alter role ${id(target.login)} nologin`);
    return { oid: role.oid, changed: role.rolcanlogin };
  });
}

/**
 * Brings an extension's login to `disabled`: NOLOGIN, then its sessions end. The schema stays.
 * Role-level only, so it takes no schema lock (the login could hold that one forever); the
 * caller's extension lock serializes it. Ending the sessions releases any lock they held.
 */
export async function disableExtensionLogin(
  client: pg.ClientBase,
  input: { name: string },
): Promise<DisabledExtensionLogin> {
  const target = await openTarget(client, input.name);
  const role = await disableRole(client, target);
  if (!role) return { login: target.login, present: false, changed: false, terminated: 0 };
  const terminated = await terminateSessions(client, target, role.oid);
  return { login: target.login, present: true, changed: role.changed, terminated };
}

/**
 * Removes an extension's login and data. The caller has verified the durable purge confirmation.
 * Order: disable and end sessions (before the schema lock, as in disable); then under the
 * schema lock settle (owed handoff rows mean `settling`, nothing dropped); refuse objects owned
 * outside the schema; then, as the login, `DROP SCHEMA … CASCADE` and `DROP OWNED BY`; as the
 * provisioner, revoke its CONNECT grant and `DROP ROLE`. The drops run in one transaction, so a
 * refused `DROP ROLE` leaves the schema in place.
 */
export async function purgeExtensionLogin(
  client: pg.ClientBase,
  input: { name: string } & SchemaLockWait,
): Promise<PurgedExtensionLogin> {
  const target = await openTarget(client, input.name);
  const { login, schema } = target;
  const role = await disableRole(client, target);
  if (!role) {
    const namespace = await lookupSchema(client, schema);
    if (!namespace) return { outcome: "absent", login, schema };
    throw new ExtensionLoginError(
      "schema_owner",
      `Extension schema ${schema} belongs to ${namespace.owner}, and ${login} does not exist`,
    );
  }
  await terminateSessions(client, target, role.oid);
  // The login can no longer connect, so a holder of its own lock is a leftover: end it too.
  const lock = { own: true, timeoutMs: input.schemaLockTimeoutMs };
  return withSchemaLock(client, target, lock, () =>
    transaction(client, async (): Promise<PurgedExtensionLogin> => {
      const namespace = await lookupSchema(client, schema);
      if (namespace && namespace.owner !== login) {
        throw new ExtensionLoginError(
          "schema_owner",
          `Extension schema ${schema} belongs to ${namespace.owner}, not ${login}`,
        );
      }
      // The login may have revoked the provisioner's USAGE as its grantor; the count needs it.
      if (namespace) {
        await asLogin(client, target, () =>
          client.query(`grant usage on schema ${id(schema)} to ${id(target.provisioner)}`),
        );
      }
      // Only the provisioner's table holds owed effects; the relay never claims from another.
      const handoff = namespace ? await lookupHandoff(client, schema) : undefined;
      if (handoff?.owner === target.provisioner) {
        const table = `${id(schema)}.${id(EXTENSION_EFFECT_HANDOFF)}`;
        const {
          rows: [owed],
        } = await client.query<{ rows: number }>(
          `select pg_catalog.count(*)::int as rows from ${table}`,
        );
        if (owed && owed.rows > 0)
          return { outcome: "settling", login, schema, owedRows: owed.rows };
      }
      const { rows: outside } = await client.query<{ object: string }>(
        `select case when d.dbid = cur.oid
             then pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid)
             else pg_catalog.format('objects in database %s', coalesce(other.datname, 'shared'))
           end as object
         from pg_catalog.pg_shdepend d
         cross join (select oid from pg_catalog.pg_database
           where datname = pg_catalog.current_database()) cur
         left join pg_catalog.pg_database other on other.oid = d.dbid
         where d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
           and d.refobjid = $1::oid and d.deptype = 'o'
           and case when d.dbid = cur.oid then
             not (d.classid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
               and d.objid = $2::oid)
             and (pg_catalog.pg_identify_object(d.classid, d.objid, d.objsubid)).schema
               is distinct from $3
           else true end
         order by 1`,
        [role.oid, namespace?.oid ?? 0, schema],
      );
      if (outside.length) {
        const objects = [...new Set(outside.map((row) => row.object))];
        throw new ExtensionLoginError(
          "owned_outside_schema",
          `Extension login ${login} owns objects outside ${schema}: ${objects.join(", ")}`,
        );
      }
      await asLogin(client, target, async () => {
        if (namespace) await client.query(`drop schema ${id(schema)} cascade`);
        await client.query(`drop owned by ${id(login)}`);
      });
      await lockDatabaseAcl(client);
      await client.query(`revoke connect on database ${id(target.database)} from ${id(login)}`);
      try {
        await client.query(`drop role ${id(login)}`);
      } catch (error) {
        if ((error as { code?: string }).code !== "2BP01") throw error;
        const detail = (error as { detail?: string }).detail;
        throw new ExtensionLoginError(
          "role_dependencies",
          `Cannot drop extension login ${login}${detail ? `: ${detail}` : ""}`,
        );
      }
      return { outcome: "purged", login, schema };
    }),
  );
}
