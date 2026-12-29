import type pg from "pg";
import { EXTENSION_EFFECT_HANDOFF } from "../infra/database/extension-handoff.js";
import {
  createHandoffIndex,
  createHandoffTable,
  HANDOFF_INDEX_NAMES,
} from "./extension-handoff-ddl.js";
import {
  assertOwnRole,
  assertRoleDefaults,
  attributesError,
  fingerprint,
  lookupHandoff,
  lookupRole,
  lookupSchema,
  openTarget,
  withSchemaLock,
} from "./extension-login-catalog.js";
import {
  asLogin,
  type DisabledExtensionLogin,
  EMPTY_EXTENSION_SCHEMA_COMMENT,
  ExtensionLoginError,
  type ExtensionLoginLimits,
  type ExtensionLoginRoleRow,
  type ExtensionLoginTarget,
  extensionLoginMarker,
  type ProvisionedExtensionLogin,
  type PurgedExtensionLogin,
  pgId,
  pgLiteral,
  runProvisionerTransaction,
  type SchemaLockWait,
} from "./extension-login-types.js";
import { passwordDerivedScramSalt, SCRAM_ITERATIONS, scramVerifier } from "./scram-verifier.js";

// Run-time operations of `capybara_provisioner` (PostgreSQL 16+ CREATEROLE, no superuser) on one
// extension's login, schema and handoff table. The caller holds the extension lock, which
// serializes the role-level steps. Schema work also holds the schema migration lock on the
// provisioner session.

export {
  type DisabledExtensionLogin,
  EMPTY_EXTENSION_SCHEMA_COMMENT,
  ExtensionLoginError,
  type ExtensionLoginErrorCode,
  type ExtensionLoginLimits,
  extensionLoginMarker,
  type ProvisionedExtensionLogin,
  type PurgedExtensionLogin,
  type SchemaLockWait,
} from "./extension-login-types.js";

/**
 * Inside a transaction: serializes changes to the database's ACL (one `pg_database` row) across
 * provisioner sessions until the transaction ends.
 */
async function lockDatabaseAcl(client: pg.ClientBase): Promise<void> {
  await client.query(
    "select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('capybara-extension-connect-grant'))",
  );
}

async function assertRelayLogin(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  relayLogin: string,
): Promise<void> {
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
}

async function applyPasswordVerifier(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  password: string,
): Promise<void> {
  // deterministic per password: an unchanged password re-applies the identical verifier
  const verifier = scramVerifier(password, passwordDerivedScramSalt(password), SCRAM_ITERATIONS);
  try {
    await client.query(`alter role ${pgId(target.login)} password ${pgLiteral(verifier)}`);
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
}

async function ensureProvisionedRole(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  password: string,
  limits: ExtensionLoginLimits,
): Promise<{ role: ExtensionLoginRoleRow; created: boolean }> {
  const login = pgId(target.login);
  const provisioner = pgId(target.provisioner);

  let role = await lookupRole(client, target);
  const created = !role;
  if (!role) {
    await client.query(
      `create role ${login} nologin nosuperuser nocreatedb nocreaterole noreplication
         nobypassrls noinherit connection limit ${limits.extensionConnectionLimit}`,
    );
    await client.query(
      `comment on role ${login} is ${pgLiteral(extensionLoginMarker(target.database, target.name))}`,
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

  await applyPasswordVerifier(client, target, password);
  await assertRoleDefaults(client, target, role, limits);
  await client.query(`alter role ${login} login`);
  return { role, created };
}

async function ensureDatabaseConnect(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  roleOid: number,
): Promise<void> {
  // PUBLIC has no CONNECT. Without the grant option PostgreSQL only warns, so check.
  const databaseGrants = async () =>
    (
      await client.query<{ grantor: string; privilege: string }>(
        `select pg_catalog.pg_get_userbyid(a.grantor) as grantor, a.privilege_type as privilege
         from pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
         where d.datname = pg_catalog.current_database() and a.grantee = $1::oid`,
        [roleOid],
      )
    ).rows;
  let connect = await databaseGrants();
  if (!connect.some((g) => g.grantor === target.provisioner && g.privilege === "CONNECT")) {
    // Every grant rewrites the database's one pg_database row: concurrent reconciles of other
    // extensions would fail with "tuple concurrently updated", so they take turns.
    await lockDatabaseAcl(client);
    await client.query(
      `grant connect on database ${pgId(target.database)} to ${pgId(target.login)}`,
    );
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
}

async function ensureExtensionSchema(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  relayLogin: string,
): Promise<void> {
  const login = pgId(target.login);
  const schema = pgId(target.schema);
  const provisioner = pgId(target.provisioner);
  const relay = pgId(relayLogin);

  const namespace = await lookupSchema(client, target.schema);
  if (!namespace) {
    await client.query(`create schema ${schema} authorization ${login}`);
    // An empty provisioned schema is no retained data (an install of the name may follow);
    // only its owner, the login, may comment on it.
    await asLogin(client, target, () =>
      client.query(`comment on schema ${schema} is ${pgLiteral(EMPTY_EXTENSION_SCHEMA_COMMENT)}`),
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
}

async function ensureHandoffTable(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  relayLogin: string,
): Promise<{ oid: number; owner: string }> {
  const login = pgId(target.login);
  const schema = pgId(target.schema);
  const relay = pgId(relayLogin);
  const table = `${schema}.${pgId(EXTENSION_EFFECT_HANDOFF)}`;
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
  return { oid: handoff.oid, owner: handoff.owner };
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
    runProvisionerTransaction(client, async () => {
      await assertRelayLogin(client, target, relayLogin);
      const before = await fingerprint(client, target);

      const { role, created } = await ensureProvisionedRole(client, target, password, limits);
      await ensureDatabaseConnect(client, target, role.oid);
      await ensureExtensionSchema(client, target, relayLogin);
      const handoff = await ensureHandoffTable(client, target, relayLogin);

      const verified = await lookupRole(client, target, limits);
      if (!verified?.restricted || !verified.rolcanlogin) throw attributesError(target);
      const after = await fingerprint(client, target);
      return {
        login: target.login,
        schema: target.schema,
        created,
        changed: created || before !== after,
        handoff,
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
  target: ExtensionLoginTarget,
  oid: number,
): Promise<number> {
  const terminated = await runProvisionerTransaction(client, () =>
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
async function disableRole(client: pg.ClientBase, target: ExtensionLoginTarget) {
  return runProvisionerTransaction(client, async () => {
    const role = await lookupRole(client, target);
    if (!role) return undefined;
    assertOwnRole(role, target);
    if (role.rolcanlogin) await client.query(`alter role ${pgId(target.login)} nologin`);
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

async function countOwedHandoffRows(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  namespacePresent: boolean,
): Promise<number> {
  // Only the provisioner's table holds owed effects; the relay never claims from another.
  const handoff = namespacePresent ? await lookupHandoff(client, target.schema) : undefined;
  if (handoff?.owner !== target.provisioner) return 0;
  const table = `${pgId(target.schema)}.${pgId(EXTENSION_EFFECT_HANDOFF)}`;
  const {
    rows: [owed],
  } = await client.query<{ rows: number }>(`select pg_catalog.count(*)::int as rows from ${table}`);
  return owed?.rows ?? 0;
}

async function assertNoObjectsOutsideSchema(
  client: pg.ClientBase,
  target: ExtensionLoginTarget,
  roleOid: number,
  namespaceOid: number,
): Promise<void> {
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
    [roleOid, namespaceOid, target.schema],
  );
  if (outside.length) {
    const objects = [...new Set(outside.map((row) => row.object))];
    throw new ExtensionLoginError(
      "owned_outside_schema",
      `Extension login ${target.login} owns objects outside ${target.schema}: ${objects.join(", ")}`,
    );
  }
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
    runProvisionerTransaction(client, async (): Promise<PurgedExtensionLogin> => {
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
          client.query(`grant usage on schema ${pgId(schema)} to ${pgId(target.provisioner)}`),
        );
      }
      const owedRows = await countOwedHandoffRows(client, target, Boolean(namespace));
      if (owedRows > 0) return { outcome: "settling", login, schema, owedRows };

      await assertNoObjectsOutsideSchema(client, target, role.oid, namespace?.oid ?? 0);
      await asLogin(client, target, async () => {
        if (namespace) await client.query(`drop schema ${pgId(schema)} cascade`);
        await client.query(`drop owned by ${pgId(login)}`);
      });
      await lockDatabaseAcl(client);
      await client.query(`revoke connect on database ${pgId(target.database)} from ${pgId(login)}`);
      try {
        await client.query(`drop role ${pgId(login)}`);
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
