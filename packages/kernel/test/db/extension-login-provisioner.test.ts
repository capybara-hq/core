import { readFile } from "node:fs/promises";
import { startPostgresContainer } from "@capybara-hq/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extensionLoginName } from "../../src/db/extension-login-name.js";
import {
  disableExtensionLogin,
  ExtensionLoginError,
  type ExtensionLoginLimits,
  extensionLoginMarker,
  provisionExtensionLogin,
  purgeExtensionLogin,
} from "../../src/db/extension-login-provisioner.js";

const bootstrap = await readFile(
  new URL("../../../../docker/db-roles.sql", import.meta.url),
  "utf8",
);
const rolePassword = "disposable-provisioner-test";
const limits: ExtensionLoginLimits = {
  extensionConnectionLimit: 4,
  extensionStatementTimeoutMs: 30_000,
  extensionIdleTransactionTimeoutMs: 60_000,
  extensionTempFileLimitKb: 1_048_576,
};
const relayLogin = "capybara_runtime";
const handoff = "_capybara_effect_handoff";
const envelope = JSON.stringify({ keyId: "k" });

function urlFor(base: string, role: string, password = rolePassword) {
  const target = new URL(base);
  target.username = role;
  target.password = password;
  return target.toString();
}

/** The PostgreSQL 16+ provisioner is the non-superuser `capybara_provisioner` of db-roles.sql. */
describe("extension login provisioner operations (PostgreSQL 17, no superuser)", () => {
  let container: Awaited<ReturnType<typeof startPostgresContainer>>;
  let admin: pg.Client;
  let provisioner: pg.Client;
  let database: string;
  const clients: pg.Client[] = [];

  async function connect(role: string, password = rolePassword) {
    const client = new pg.Client({ connectionString: urlFor(container.url, role, password) });
    client.on("error", () => {});
    await client.connect();
    clients.push(client);
    return client;
  }

  /** Runs db-roles.sql as the bootstrap administrator. */
  async function configure() {
    await admin.query("begin");
    try {
      await admin.query(
        `select set_config('capybara.bootstrap_owner_password', $1, true),
          set_config('capybara.bootstrap_runtime_password', $1, true),
          set_config('capybara.bootstrap_extensions_password', $1, true),
          set_config('capybara.bootstrap_provisioner_password', $1, true),
          set_config('capybara.bootstrap_legacy_role', $2, true)`,
        [rolePassword, decodeURIComponent(new URL(container.url).username)],
      );
      await admin.query(bootstrap);
      await admin.query("commit");
    } catch (error) {
      await admin.query("rollback");
      throw error;
    }
  }

  const provision = (
    name: string,
    password = `${name}-password`,
    wait: { schemaLockTimeoutMs?: number } = {},
  ) => provisionExtensionLogin(provisioner, { name, password, limits, relayLogin, ...wait });
  const loginOf = (name: string) => extensionLoginName(database, name);

  async function rejection(promise: Promise<unknown>): Promise<ExtensionLoginError> {
    const error = await promise.then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(ExtensionLoginError);
    return error as ExtensionLoginError;
  }

  async function roleState(login: string) {
    const { rows } = await admin.query(
      `select r.rolcanlogin, r.rolinherit, r.rolcreaterole, r.rolsuper, r.rolcreatedb,
         r.rolreplication, r.rolbypassrls, r.rolconnlimit,
         shobj_description(r.oid, 'pg_authid') as marker,
         (select array_agg(c order by c) from pg_db_role_setting s, unnest(s.setconfig) c
           where s.setrole = r.oid) as defaults,
         has_database_privilege(r.oid, current_database(), 'CONNECT') as connect
       from pg_roles r where r.rolname = $1`,
      [login],
    );
    return rows[0];
  }

  async function sessions(login: string) {
    const { rows } = await admin.query(
      "select pid from pg_stat_activity where usename = $1 and pid <> pg_backend_pid()",
      [login],
    );
    return rows.length;
  }

  beforeAll(async () => {
    container = await startPostgresContainer();
    admin = new pg.Client({ connectionString: container.url });
    await admin.connect();
    database = (await admin.query("select current_database() as db")).rows[0].db;
    await configure();
    provisioner = await connect("capybara_provisioner");
  });

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.end().catch(() => {})));
    await admin?.end();
    await container?.stop();
  });

  it("re-applies a byte-identical verifier for the same password and a new one for a new password", async () => {
    // pg_authid is superuser-only: read as the container superuser
    const verifier = async (name: string) =>
      (
        await admin.query<{ rolpassword: string }>(
          "select rolpassword from pg_authid where rolname = $1",
          [loginOf(name)],
        )
      ).rows[0]?.rolpassword;
    await provision("salt-check", "first-password");
    const first = await verifier("salt-check");
    expect(first).toMatch(/^SCRAM-SHA-256\$4096:/);
    await provision("salt-check", "first-password");
    expect(await verifier("salt-check")).toBe(first);
    await provision("salt-check", "second-password");
    const second = await verifier("salt-check");
    expect(second).not.toBe(first);
    // the salt differs with the password too, not only the keys
    expect(second?.split("$")[1]).not.toBe(first?.split("$")[1]);
    // and the new password authenticates
    const login = await connect(loginOf("salt-check"), "second-password");
    expect((await login.query("select current_user as u")).rows).toEqual([
      { u: loginOf("salt-check") },
    ]);
  });

  it("provisions the login, schema and handoff table, and a repeat changes nothing", async () => {
    const first = await provision("alpha");
    const login = loginOf("alpha");
    expect(first).toMatchObject({
      login,
      schema: "plugin_alpha",
      created: true,
      changed: true,
      handoff: { owner: "capybara_provisioner" },
    });
    expect(first.handoff.oid).toBeGreaterThan(0);
    expect(await roleState(login)).toEqual({
      rolcanlogin: true,
      rolinherit: false,
      rolcreaterole: false,
      rolsuper: false,
      rolcreatedb: false,
      rolreplication: false,
      rolbypassrls: false,
      rolconnlimit: 4,
      marker: extensionLoginMarker(database, "alpha"),
      defaults: [
        "idle_in_transaction_session_timeout=60000ms",
        "search_path=public",
        "statement_timeout=30000ms",
        "temp_file_limit=1048576kB",
      ],
      connect: true,
    });
    const { rows: grants } = await admin.query(
      `select pg_get_userbyid(n.nspowner) as owner,
         has_schema_privilege('capybara_provisioner', n.oid, 'USAGE, CREATE') as provisioner,
         has_schema_privilege('capybara_runtime', n.oid, 'USAGE') as relay,
         (select array_agg(format('%s %s %s', pg_get_userbyid(m.grantor), m.admin_option,
             m.set_option) order by m.admin_option)
           from pg_auth_members m where m.roleid = $1::regrole
             and m.member = 'capybara_provisioner'::regrole and not m.inherit_option) as memberships,
         (select count(*)::int from pg_auth_members m where m.roleid = $1::regrole) as members
       from pg_namespace n where n.nspname = 'plugin_alpha'`,
      [login],
    );
    expect(grants).toEqual([
      {
        owner: login,
        provisioner: true,
        relay: true,
        // the implicit ADMIN grant of CREATE ROLE, then the provisioner's SET grant to itself
        memberships: [
          "capybara_provisioner f t",
          `${decodeURIComponent(new URL(container.url).username)} t f`,
        ],
        members: 2,
      },
    ]);

    const repeat = await provision("alpha");
    expect(repeat).toEqual({ ...first, created: false, changed: false });

    const extension = await connect(login, "alpha-password");
    expect(
      (
        await extension.query(
          "select current_user as role, current_setting('statement_timeout') as timeout, current_setting('search_path') as path",
        )
      ).rows,
    ).toEqual([{ role: login, timeout: "30s", path: "public" }]);
    await extension.query("create table plugin_alpha.items (id int)");
    // the provisioner never inherits the login's privileges
    await expect(provisioner.query("select * from plugin_alpha.items")).rejects.toThrow(
      "permission denied",
    );
    await extension.end();
  });

  it("serializes CONNECT grants of concurrent provisions of different extensions", async () => {
    // Each grant rewrites the database's pg_database row: without the advisory lock, concurrent
    // sessions fail with "tuple concurrently updated".
    const names = Array.from({ length: 8 }, (_, i) => `concurrent-${i}`);
    const sessions = await Promise.all(names.map(() => connect("capybara_provisioner")));
    const results = await Promise.all(
      names.map((name, i) =>
        provisionExtensionLogin(sessions[i] as pg.Client, {
          name,
          password: `${name}-password`,
          limits,
          relayLogin,
        }),
      ),
    );
    expect(results.map((r) => r.created)).toEqual(names.map(() => true));
    for (const name of names) {
      expect((await roleState(loginOf(name)))?.connect).toBe(true);
    }
    // a repeat finds the provisioner's grant and leaves the database ACL alone
    const acl = async () =>
      (
        await admin.query("select datacl::text as acl from pg_database where datname = $1", [
          database,
        ])
      ).rows[0]?.acl;
    const before = await acl();
    await Promise.all(
      names.map((name, i) =>
        provisionExtensionLogin(sessions[i] as pg.Client, {
          name,
          password: `${name}-password`,
          limits,
          relayLogin,
        }),
      ),
    );
    expect(await acl()).toBe(before);
  });

  it("keeps the handoff append-only for the login and writable for the relay", async () => {
    await provision("alpha");
    const extension = await connect(loginOf("alpha"), "alpha-password");
    const runtime = await connect("capybara_runtime");
    const table = `plugin_alpha.${handoff}`;
    await extension.query(
      `insert into ${table} (id, envelope) values ('00000000-0000-0000-0000-000000000001', $1)`,
      [envelope],
    );
    for (const statement of [
      `insert into ${table} (id, envelope, attempts) values (gen_random_uuid(), '{}', 9)`,
      `update ${table} set envelope = '{}'`,
      `update ${table} set attempts = 9`,
      `delete from ${table}`,
      `select * from ${table}`,
      `truncate ${table}`,
      `alter table ${table} add column forged int`,
      `grant select on ${table} to public`,
    ]) {
      await expect(extension.query(statement), statement).rejects.toThrow(
        /permission denied|must be owner/,
      );
    }
    await runtime.query(
      `update ${table} set attempts = attempts + 1, last_error = 'retry', next_attempt_at = now(), parked_at = null`,
    );
    expect((await runtime.query(`select attempts from ${table}`)).rows).toEqual([{ attempts: 1 }]);
    for (const statement of [
      `update ${table} set envelope = '{}'`,
      `insert into ${table} (id, envelope) values (gen_random_uuid(), '{}')`,
    ]) {
      await expect(runtime.query(statement), statement).rejects.toThrow("permission denied");
    }
    await runtime.query(`delete from ${table}`);
    await Promise.all([extension.end(), runtime.end()]);
  });

  it("re-asserts the verifier, attributes, defaults and grants an extension or operator changed", async () => {
    await provision("alpha");
    const login = loginOf("alpha");
    await provisioner.query(
      `alter role ${pg.escapeIdentifier(login)} createrole inherit connection limit 50;
       grant update (envelope), insert on plugin_alpha.${handoff} to capybara_runtime`,
    );
    const extension = await connect(login, "alpha-password");
    // as schema owner and grantor, the extension revokes the provisioner's and the relay's grants
    await extension.query(`revoke usage, create on schema plugin_alpha from capybara_provisioner;
      revoke usage on schema plugin_alpha from capybara_runtime;
      alter role current_user set statement_timeout = 0;
      alter role current_user set work_mem = '512MB';
      alter role current_user in database ${pg.escapeIdentifier(database)} set idle_in_transaction_session_timeout = 0`);
    await extension.query(`alter role current_user password 'chosen-by-extension'`);
    await extension.end();

    const restored = await provision("alpha", "alpha-rotated");
    expect(restored).toMatchObject({ created: false, changed: true });
    // extra relay privileges (a converted table's, say) do not survive
    expect(
      (
        await admin.query(
          `select has_column_privilege('capybara_runtime', $1, 'envelope', 'UPDATE') as envelope,
             has_table_privilege('capybara_runtime', $1, 'INSERT') as insert,
             has_column_privilege('capybara_runtime', $1, 'attempts', 'UPDATE') as attempts`,
          [`plugin_alpha.${handoff}`],
        )
      ).rows,
    ).toEqual([{ envelope: false, insert: false, attempts: true }]);
    const state = await roleState(login);
    expect(state).toMatchObject({ rolcreaterole: false, rolinherit: false, rolconnlimit: 4 });
    expect(state?.defaults).toEqual([
      "idle_in_transaction_session_timeout=60000ms",
      "search_path=public",
      "statement_timeout=30000ms",
      "temp_file_limit=1048576kB",
    ]);
    expect(
      (
        await admin.query(
          `select has_schema_privilege('capybara_provisioner', 'plugin_alpha', 'USAGE, CREATE') as provisioner,
             has_schema_privilege('capybara_runtime', 'plugin_alpha', 'USAGE') as relay`,
        )
      ).rows,
    ).toEqual([{ provisioner: true, relay: true }]);
    // the verifier follows the sealed password; neither older one authenticates
    for (const password of ["alpha-password", "chosen-by-extension"]) {
      await expect(connect(login, password)).rejects.toThrow("password authentication failed");
    }
    const rotated = await connect(login, "alpha-rotated");
    expect(
      (await rotated.query("select current_setting('idle_in_transaction_session_timeout') as t"))
        .rows,
    ).toEqual([{ t: "1min" }]);
    await rotated.end();
    expect(await provision("alpha", "alpha-rotated")).toMatchObject({ changed: false });
  });

  it("disables the login, ends its sessions through SET ROLE and keeps the schema", async () => {
    await provision("alpha", "alpha-rotated");
    const login = loginOf("alpha");
    const idle = await connect(login, "alpha-rotated");
    // Objects named like catalog ones, with better-matching signatures, would capture an
    // unqualified call or name resolved through a search path that lists plugin_alpha first:
    // the handoff DDL's ->> operator (provisioner) and the termination calls (as the login).
    await idle.query(`create view plugin_alpha.pg_stat_activity as
        select 0 as pid, 0::oid as usesysid where false;
      create function plugin_alpha.pg_terminate_backend(integer, integer) returns boolean
        language sql as 'select false';
      create function plugin_alpha.pg_backend_pid() returns integer language sql as 'select 0';
      create function plugin_alpha.captured(jsonb, text) returns text
        language sql immutable as 'select ''captured''';
      create operator plugin_alpha.->> (leftarg = jsonb, rightarg = text,
        function = plugin_alpha.captured);
      drop table plugin_alpha.${handoff}`);
    const capturing = "set search_path = plugin_alpha, pg_catalog";
    await provisioner.query(capturing);
    await provision("alpha", "alpha-rotated");
    expect(
      (
        await admin.query(
          `select count(*)::int as n from pg_depend d
           join pg_index i on i.indexrelid = d.objid
           join pg_operator o on d.refclassid = 'pg_operator'::regclass and o.oid = d.refobjid
           where i.indrelid = $1::regclass and o.oprnamespace = 'plugin_alpha'::regnamespace`,
          [`plugin_alpha.${handoff}`],
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    await provisioner.query(capturing);
    // the schema migration lock needs no privilege; the login holds its own on an idle session
    await idle.query("select pg_advisory_lock(hashtext('capybara-migrate:plugin_alpha'))");
    expect(await sessions(login)).toBe(1);
    // a SET-only membership does not allow terminating the login's sessions directly
    await expect(
      provisioner.query(
        "select pg_catalog.pg_terminate_backend(pid) from pg_catalog.pg_stat_activity where usename = $1",
        [login],
      ),
    ).rejects.toThrow("permission denied to terminate process");

    expect(await disableExtensionLogin(provisioner, { name: "alpha" })).toEqual({
      login,
      present: true,
      changed: true,
      terminated: 1,
    });
    await expect(idle.query("select 1")).rejects.toThrow();
    expect(await sessions(login)).toBe(0);
    await expect(connect(login, "alpha-rotated")).rejects.toThrow("not permitted to log in");
    expect(await disableExtensionLogin(provisioner, { name: "alpha" })).toEqual({
      login,
      present: true,
      changed: false,
      terminated: 0,
    });
    expect((await admin.query("select count(*)::int as n from plugin_alpha.items")).rows).toEqual([
      { n: 0 },
    ]);
    expect(await disableExtensionLogin(provisioner, { name: "never-provisioned" })).toEqual({
      login: loginOf("never-provisioned"),
      present: false,
      changed: false,
      terminated: 0,
    });

    // re-enabling restores LOGIN; the terminated session released the schema lock
    expect(await provision("alpha", "alpha-rotated", { schemaLockTimeoutMs: 1000 })).toMatchObject({
      changed: true,
    });
    const back = await connect(login, "alpha-rotated");
    await back.query(`drop view plugin_alpha.pg_stat_activity;
      drop function plugin_alpha.pg_terminate_backend(integer, integer);
      drop function plugin_alpha.pg_backend_pid();
      drop operator plugin_alpha.->> (jsonb, text);
      drop function plugin_alpha.captured(jsonb, text)`);
    await back.end();
  });

  it("ends foreign holders of the schema migration lock and reports other holders as busy", async () => {
    await provision("beta");
    await provision("kappa");
    const key = "select pg_advisory_lock(hashtext('capybara-migrate:plugin_kappa'))";
    const wait = { schemaLockTimeoutMs: 500 };

    // another extension's login holding this key misbehaves: its session ends
    const foreign = await connect(loginOf("beta"), "beta-password");
    await foreign.query(key);
    expect(await provision("kappa", undefined, wait)).toMatchObject({ created: false });
    await expect(foreign.query("select 1")).rejects.toThrow();
    expect(await sessions(loginOf("beta"))).toBe(0);

    // the login's own migration is legitimate during provision: busy, retry later
    const own = await connect(loginOf("kappa"), "kappa-password");
    await own.query(key);
    const ownBusy = await rejection(provision("kappa", undefined, wait));
    expect(ownBusy).toMatchObject({ code: "schema_lock_busy", retryable: true });
    expect(ownBusy.message).toContain(loginOf("kappa"));
    await own.query("select pg_advisory_unlock(hashtext('capybara-migrate:plugin_kappa'))");

    // a role the provisioner does not administer (the kernel's migrator, say) is never ended
    const runtime = await connect("capybara_runtime");
    await runtime.query(key);
    const busy = await rejection(provision("kappa", undefined, wait));
    expect(busy).toMatchObject({ code: "schema_lock_busy", retryable: true });
    expect(busy.message).toContain("capybara_runtime");
    expect(await sessions("capybara_runtime")).toBeGreaterThan(0);
    await runtime.query("select pg_advisory_unlock(hashtext('capybara-migrate:plugin_kappa'))");
    expect(await provision("kappa", undefined, wait)).toMatchObject({ changed: false });

    // purge disables and ends the login's own sessions first, so its lock holder goes too
    await own.query(key);
    expect(await purgeExtensionLogin(provisioner, { name: "kappa", ...wait })).toMatchObject({
      outcome: "purged",
    });
    await Promise.all([own.end().catch(() => {}), runtime.end()]);
  });

  it("refuses a foreign handoff table in the way and recreates a dropped one", async () => {
    const first = await provision("beta");
    const extension = await connect(loginOf("beta"), "beta-password");
    await extension.query(`drop table plugin_beta.${handoff}`);
    await extension.query(`create table plugin_beta.${handoff} (id uuid, envelope jsonb)`);
    const error = await rejection(provision("beta"));
    expect(error.code).toBe("handoff");

    await extension.query(`drop table plugin_beta.${handoff}`);
    await extension.query(`create view plugin_beta.${handoff} as select 1 as id`);
    expect((await rejection(provision("beta"))).code).toBe("handoff");

    await extension.query(`drop view plugin_beta.${handoff}`);
    const recreated = await provision("beta");
    expect(recreated).toMatchObject({ changed: true, handoff: { owner: "capybara_provisioner" } });
    expect(recreated.handoff.oid).not.toBe(first.handoff.oid);
    await extension.query(
      `insert into plugin_beta.${handoff} (id, envelope) values (gen_random_uuid(), $1)`,
      [envelope],
    );
    await expect(extension.query(`delete from plugin_beta.${handoff}`)).rejects.toThrow(
      "permission denied",
    );

    // index names can be pre-empted in the extension-owned schema: when verifying a table
    await extension.query(`drop index plugin_beta._capybara_effect_due;
      create table plugin_beta._capybara_effect_due (id int)`);
    expect((await rejection(provision("beta"))).code).toBe("handoff");
    await extension.query("drop table plugin_beta._capybara_effect_due");
    expect(await provision("beta")).toMatchObject({ changed: true });
    // and when creating one
    await admin.query(`delete from plugin_beta.${handoff}`);
    await extension.query(`drop table plugin_beta.${handoff};
      create table plugin_beta._capybara_effect_key (id int)`);
    expect((await rejection(provision("beta"))).code).toBe("handoff");
    await extension.query("drop table plugin_beta._capybara_effect_key");
    expect(await provision("beta")).toMatchObject({ changed: true });
    const { rows: indexes } = await admin.query(
      `select c.relname from pg_index i join pg_class c on c.oid = i.indexrelid
       where i.indrelid = $1::regclass order by 1`,
      [`plugin_beta.${handoff}`],
    );
    expect(indexes.map((row) => row.relname)).toEqual([
      "_capybara_effect_due",
      "_capybara_effect_handoff_pkey",
      "_capybara_effect_key",
      "_capybara_effect_parked",
    ]);
    await extension.end();
  });

  it("refuses roles it did not create for this extension and roles it cannot administer", async () => {
    const forged = loginOf("gamma");
    const id = pg.escapeIdentifier(forged);
    // a role with this login's name but another marker, even when administered
    await admin.query(`create role ${id} nologin;
      comment on role ${id} is 'Capybara extension login for elsewhere/gamma';
      grant ${id} to capybara_provisioner with admin true, inherit false, set false`);
    try {
      expect((await rejection(provision("gamma"))).code).toBe("role_marker");
      expect((await rejection(disableExtensionLogin(provisioner, { name: "gamma" }))).code).toBe(
        "role_marker",
      );
      expect((await rejection(purgeExtensionLogin(provisioner, { name: "gamma" }))).code).toBe(
        "role_marker",
      );
    } finally {
      await admin.query(`drop role ${id}`);
    }

    // the right marker on a role the provisioner does not administer
    await admin.query(`create role ${id} nologin;
      comment on role ${id} is ${pg.escapeLiteral(extensionLoginMarker(database, "gamma"))}`);
    try {
      expect((await rejection(provision("gamma"))).code).toBe("role_unadopted");
      await expect(provisioner.query(`alter role ${id} login`)).rejects.toThrow(
        "permission denied",
      );
      await expect(provisioner.query(`grant ${id} to capybara_provisioner`)).rejects.toThrow(
        "permission denied",
      );
    } finally {
      await admin.query(`drop role ${id}`);
    }

    // attributes only a superuser can set are verified, not silently kept
    await provision("gamma");
    await admin.query(`alter role ${id} createdb`);
    try {
      expect((await rejection(provision("gamma"))).code).toBe("role_attributes");
    } finally {
      await admin.query(`alter role ${id} nocreatedb`);
    }
    await expect(provision("gamma")).resolves.toMatchObject({ created: false });
    // a login is a member of no role
    await admin.query(`create role probe_group nologin; grant probe_group to ${id}`);
    try {
      expect((await rejection(provision("gamma"))).code).toBe("role_attributes");
    } finally {
      await admin.query("drop role probe_group");
    }
    await expect(provision("gamma")).resolves.toMatchObject({ changed: false });

    // a schema that belongs to another role; the refusal rolls the whole run back
    await admin.query("create schema plugin_iota");
    try {
      expect((await rejection(provision("iota"))).code).toBe("schema_owner");
      expect(await roleState(loginOf("iota"))).toBeUndefined();
    } finally {
      await admin.query("drop schema plugin_iota");
    }
  });

  it("cannot reach the kernel roles, kernel data or predefined roles", async () => {
    const own = pg.escapeIdentifier(loginOf("alpha"));
    for (const statement of [
      "select * from capybara.database_mode",
      "select * from capybara._migrations",
      "alter role capybara_runtime connection limit 1",
      "alter role capybara_runtime nologin",
      "alter role capybara_owner password 'stolen'",
      "alter role capybara_owner set search_path = public",
      "drop role capybara_runtime",
      "grant capybara_runtime to capybara_provisioner",
      `grant capybara_owner to ${own}`,
      `grant pg_read_all_data to ${own}`,
      `grant pg_signal_backend to ${own}`,
      "grant pg_write_all_data to capybara_provisioner",
      "set role capybara_runtime",
      "create role provisioner_probe superuser",
      "create role provisioner_probe bypassrls",
      "create role provisioner_probe replication",
      "create role provisioner_probe createdb",
      `alter role ${own} superuser`,
      `alter role ${own} bypassrls`,
      `alter role ${own} replication`,
    ]) {
      await expect(provisioner.query(statement), statement).rejects.toThrow(
        /permission denied|must have|only roles with/i,
      );
    }
    // PostgreSQL 16+ lets a CREATEROLE role create a CREATEROLE child, but the child reaches only
    // the roles it administers itself, and db-roles.sql refuses the provisioner's membership in it
    await provisioner.query(`create role provisioner_child nologin createrole;
      grant provisioner_child to capybara_provisioner with set true, inherit false`);
    try {
      await provisioner.query("begin");
      await provisioner.query("set local role provisioner_child");
      for (const statement of [
        "alter role capybara_runtime connection limit 1",
        `alter role ${own} connection limit 1`,
      ]) {
        await provisioner.query("savepoint probe");
        await expect(provisioner.query(statement), statement).rejects.toThrow(/permission denied/);
        await provisioner.query("rollback to savepoint probe");
      }
      await provisioner.query("rollback");
      await expect(configure()).rejects.toThrow(
        "Unexpected memberships for capybara_provisioner: provisioner_child",
      );
    } finally {
      await provisioner.query("rollback").catch(() => {});
      await provisioner.query("drop role provisioner_child");
    }
  });

  it("purges only after owed rows settle, then drops the schema, the role and its CONNECT", async () => {
    await provision("zeta");
    const login = loginOf("zeta");
    // db-roles.sql reruns accept the provisioned logins, leave their CONNECT to the provisioner
    // and the relay's grants on the schema and its handoff table: the next run changes nothing.
    await configure();
    expect(await provision("zeta")).toMatchObject({ changed: false });
    const extension = await connect(login, "zeta-password");
    await extension.query(`create table plugin_zeta.data (id int);
      insert into plugin_zeta.data values (1);
      insert into plugin_zeta.${handoff} (id, envelope) values (gen_random_uuid(), '${envelope}');
      revoke usage, create on schema plugin_zeta from capybara_provisioner`);

    // the provisioner's revoked USAGE is re-asserted before the settle count
    const settling = await purgeExtensionLogin(provisioner, { name: "zeta" });
    expect(settling).toEqual({ outcome: "settling", login, schema: "plugin_zeta", owedRows: 1 });
    // nothing dropped, but the login is disabled and its sessions ended
    expect((await admin.query("select count(*)::int as n from plugin_zeta.data")).rows).toEqual([
      { n: 1 },
    ]);
    expect(await sessions(login)).toBe(0);
    await expect(connect(login, "zeta-password")).rejects.toThrow("not permitted to log in");

    const runtime = await connect("capybara_runtime");
    await runtime.query(`delete from plugin_zeta.${handoff}`);
    await runtime.end();
    expect(await purgeExtensionLogin(provisioner, { name: "zeta" })).toEqual({
      outcome: "purged",
      login,
      schema: "plugin_zeta",
    });
    expect(
      (
        await admin.query(
          `select (select count(*)::int from pg_roles where rolname = $1) as roles,
             (select count(*)::int from pg_namespace where nspname = 'plugin_zeta') as schemas,
             (select count(*)::int from pg_database d, aclexplode(d.datacl) a
               where d.datname = current_database() and pg_get_userbyid(a.grantee) = $1) as grants`,
          [login],
        )
      ).rows,
    ).toEqual([{ roles: 0, schemas: 0, grants: 0 }]);
    expect(await purgeExtensionLogin(provisioner, { name: "zeta" })).toEqual({
      outcome: "absent",
      login,
      schema: "plugin_zeta",
    });
    // db-roles.sql still validates the provisioner afterwards
    await configure();
  });

  it("refuses to purge a login that owns objects outside its schema", async () => {
    await provision("eta");
    const login = loginOf("eta");
    const extension = await connect(login, "eta-password");
    const {
      rows: [large],
    } = await extension.query<{ oid: number }>("select lo_create(0)::int as oid");
    await extension.end();
    const error = await rejection(purgeExtensionLogin(provisioner, { name: "eta" }));
    expect(error.code).toBe("owned_outside_schema");
    expect(error.message).toContain(`large object ${large?.oid}`);
    expect(
      (
        await admin.query(
          "select count(*)::int as n from pg_namespace where nspname = 'plugin_eta'",
        )
      ).rows,
    ).toEqual([{ n: 1 }]);

    await admin.query("select lo_unlink($1)", [large?.oid]);
    expect(await purgeExtensionLogin(provisioner, { name: "eta" })).toMatchObject({
      outcome: "purged",
    });
  });

  it("refuses a purge whose DROP ROLE is blocked and leaves the schema in place", async () => {
    await provision("theta");
    const login = pg.escapeIdentifier(loginOf("theta"));
    // a grant the provisioner did not make and cannot revoke
    await admin.query(`grant connect on database ${pg.escapeIdentifier(database)} to ${login}`);
    try {
      // provisioning surfaces the foreign grant before a purge would trip over it
      expect((await rejection(provision("theta"))).code).toBe("connect_foreign");
      const error = await rejection(purgeExtensionLogin(provisioner, { name: "theta" }));
      expect(error.code).toBe("role_dependencies");
      expect(
        (
          await admin.query(
            "select count(*)::int as n from pg_namespace where nspname = 'plugin_theta'",
          )
        ).rows,
      ).toEqual([{ n: 1 }]);
    } finally {
      await admin.query(
        `revoke connect on database ${pg.escapeIdentifier(database)} from ${login}`,
      );
    }
    expect(await purgeExtensionLogin(provisioner, { name: "theta" })).toMatchObject({
      outcome: "purged",
    });
  });
});
