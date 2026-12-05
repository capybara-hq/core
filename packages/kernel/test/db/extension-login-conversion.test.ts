import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createFreshDatabase,
  startPostgresContainer,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KERNEL_FIXTURE_TRUST } from "../../src/app.js";
import type { KernelConfig } from "../../src/config/schema.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { assertDatabaseMode, readDatabaseMode } from "../../src/db/database-mode.js";
import { extensionDbIdentity, extensionDbLoginReader } from "../../src/db/extension-db.js";
import { createHandoffTable } from "../../src/db/extension-handoff-ddl.js";
import { ensureLocalExtensionHandoff } from "../../src/db/extension-handoff-schema.js";
import { extensionLoginName } from "../../src/db/extension-login-name.js";
import { extensionLoginMarker } from "../../src/db/extension-login-provisioner.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import {
  ExtensionDbLoginReconcileModule,
  ExtensionDbLoginReconciler,
  type InitReconcileResult,
} from "../../src/extensions/db-login-reconcile.js";
import { EXTENSION_EFFECT_HANDOFF } from "../../src/infra/database/extension-handoff.js";
import { KERNEL_MIGRATIONS_DIR, migrateAll } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import {
  declaredFixtureFacts,
  grantDeclaredRevision,
} from "../helpers/approve-configured-fixture.js";
import { runConfig } from "../helpers/runs.js";

// The one-shot conversion from one login to split roles (provisioning spec, "Conversion: single
// login to split mode, including prod"), init's reconcile pass over every active login, and the
// split-mode cluster preflight. Each case converts a database of its own on one server and drops
// it at the end: `capybara_provisioner` may own handoff tables in one database at a time.

const rolesSql = await readFile(
  new URL("../../../../docker/db-roles.sql", import.meta.url),
  "utf8",
);
const fixture = fileURLToPath(new URL("../fixtures/plugins/db-identity/index.ts", import.meta.url));
const fixtureMigrations = fileURLToPath(
  new URL("../fixtures/plugins/db-identity/migrations", import.meta.url),
);
const PASSWORD = "disposable-conversion-test";
// runConfig's master key: the reconcile seals the new passwords with it
const keyring = createKeyring(Buffer.alloc(32, 7), []);
const trust = { [KERNEL_FIXTURE_TRUST]: true } as const;
const quiet = () => createLogger("error");

let server: TestContainer;
let redis: TestContainer;

beforeAll(async () => {
  [server, redis] = await Promise.all([startPostgresContainer(), startTestRedis()]);
});

afterAll(async () => {
  await Promise.all([server?.stop(), redis?.stop()]);
});

/** One database of the server and the URLs of its logins. */
interface Database {
  name: string;
  admin: string;
  adminDb: ReturnType<typeof createDb>;
  as(role: string, password?: string): string;
  drop(): Promise<void>;
}

async function freshDatabase(): Promise<Database> {
  const created = await createFreshDatabase(server.url);
  const name = new URL(created.url).pathname.slice(1);
  const adminDb = createDb(created.url, 2);
  return {
    name,
    admin: created.url,
    adminDb,
    as(role, password = PASSWORD) {
      const url = new URL(created.url);
      url.username = role;
      url.password = password;
      return url.toString();
    },
    async drop() {
      await adminDb.destroy();
      await created.drop();
    },
  };
}

/** docker/db-roles.sql as the bootstrap administrator, naming the previous application login. */
async function runRolesSql(db: Database, legacyRole: string): Promise<void> {
  await db.adminDb.transaction().execute(async (tx) => {
    await sql`select set_config('capybara.bootstrap_owner_password', ${PASSWORD}, true),
      set_config('capybara.bootstrap_runtime_password', ${PASSWORD}, true),
      set_config('capybara.bootstrap_provisioner_password', ${PASSWORD}, true),
      set_config('capybara.bootstrap_legacy_role', ${legacyRole}, true)`.execute(tx);
    await sql.raw(rolesSql).execute(tx);
  });
}

const superuser = () => decodeURIComponent(new URL(server.url).username);

/** The split config init runs with; `convert` adds the bootstrap administrator URL. */
function splitConfig(db: Database, opts: { convert?: boolean; legacy?: string } = {}) {
  const admin = new URL(db.admin);
  if (opts.legacy)
    admin.searchParams.set("options", `-c capybara.bootstrap_legacy_role=${opts.legacy}`);
  return runConfig(
    { pg: db.as("capybara_runtime"), redis: redis.url },
    {
      db: {
        url: db.as("capybara_runtime"),
        migrationUrl: db.as("capybara_owner"),
        mode: "split",
        rls: "enforce",
        provisionerUrl: db.as("capybara_provisioner"),
        extensionConnectionLimit: 4,
        ...(opts.convert && { extensionProvisioningUrl: admin.toString() }),
      },
      extensions: [fixture],
    },
  );
}

/** Init's reconcile pass (`capybara extensions db-login reconcile`) in a CLI context. */
async function reconcileAll(
  config: KernelConfig,
  wrap?: (reconciler: ExtensionDbLoginReconciler) => void,
): Promise<InitReconcileResult[]> {
  const { extensionProvisioningUrl: _, migrationUrl: __, ...db } = config.db;
  const cli = await openExtensionCli({ ...config, db, extensions: [] }, quiet(), {
    modules: [ExtensionDbLoginReconcileModule],
  });
  try {
    const reconciler = cli.app.get(ExtensionDbLoginReconciler);
    wrap?.(reconciler);
    return await reconciler.reconcileAllActive({ backoffMs: 1 });
  } finally {
    await cli.close();
  }
}

/** One extension's reconcile (the worker's job) in a CLI context. */
async function reconcileOne(config: KernelConfig, name: string) {
  const { extensionProvisioningUrl: _, migrationUrl: __, ...db } = config.db;
  const cli = await openExtensionCli({ ...config, db, extensions: [] }, quiet(), {
    modules: [ExtensionDbLoginReconcileModule],
  });
  try {
    return await cli.app.get(ExtensionDbLoginReconciler).reconcile(name, { lastAttempt: true });
  } finally {
    await cli.close();
  }
}

/** What the relay (the runtime login) may do in `schema` and on its handoff table. */
async function relayAccess(db: Database, schema: string) {
  const handoff = `${schema}.${EXTENSION_EFFECT_HANDOFF}`;
  const { rows } = await sql<Record<string, boolean>>`select
      has_schema_privilege('capybara_runtime', ${schema}, 'USAGE') as usage,
      has_schema_privilege('capybara_runtime', ${schema}, 'CREATE') as create,
      has_table_privilege('capybara_runtime', ${handoff}, 'SELECT') as select,
      has_table_privilege('capybara_runtime', ${handoff}, 'DELETE') as delete,
      has_column_privilege('capybara_runtime', ${handoff}, 'attempts', 'UPDATE') as update`.execute(
    db.adminDb,
  );
  return rows[0];
}
const RELAYED = { usage: true, create: false, select: true, delete: true, update: true };

const identityOf = (config: KernelConfig) => {
  const rows = createDb(config.db.url, 1);
  return {
    identity: extensionDbIdentity(config.db, { rows: extensionDbLoginReader(rows), keyring }),
    close: () => rows.destroy(),
  };
};

async function canLogin(url: string): Promise<boolean | string> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  try {
    await client.connect();
    return true;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Database privileges on `db` granted to `login`, as `grantor privilege`. */
async function databaseGrants(db: Database, login: string): Promise<string[]> {
  const { rows } = await sql<{ grant: string }>`
    select pg_catalog.pg_get_userbyid(a.grantor) || ' ' || a.privilege_type as grant
    from pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
    where d.datname = current_database() and a.grantee = to_regrole(${login})
    order by 1`.execute(db.adminDb);
  return rows.map((row) => row.grant);
}

async function handoffOwner(db: Database, schema: string): Promise<string | undefined> {
  const { rows } = await sql<{ owner: string }>`
    select pg_catalog.pg_get_userbyid(c.relowner) as owner from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = ${schema} and c.relname = ${EXTENSION_EFFECT_HANDOFF}`.execute(db.adminDb);
  return rows[0]?.owner;
}

const PENDING_ID = "11111111-1111-4111-8111-111111111111";

/**
 * After a case dropped its database: drops the logins it made. Roles are cluster-wide, and a
 * tampered marker would fail the next case's db-roles.sql validator.
 */
async function dropLogins(database: string, names: string[]): Promise<void> {
  const root = createDb(server.url, 1);
  try {
    for (const name of names) {
      await sql`drop role if exists ${sql.id(extensionLoginName(database, name))}`.execute(root);
    }
  } finally {
    await root.destroy();
  }
}

describe("the conversion to split roles", () => {
  it("converts a single-login database: logins, schemas, handoffs, rows, marker, then init makes every login ready", async () => {
    const db = await freshDatabase();
    try {
      // A single-login deployment: the kernel and its extensions ran as one superuser login.
      await migrateAll(
        runConfig({ pg: db.admin, redis: redis.url }, { db: { url: db.admin }, extensions: [] }),
        trust,
      );
      await sql`create schema plugin_db_identity;
        create table plugin_db_identity.items (id serial primary key, note text);
        insert into plugin_db_identity.items (note) values ('kept across the split')`.execute(
        db.adminDb,
      );
      await ensureLocalExtensionHandoff(db.adminDb, db.admin, "plugin_db_identity", undefined);
      await sql`insert into plugin_db_identity._capybara_effect_handoff (id, envelope, attempts)
        values (${PENDING_ID}, '{"keyId":"k","payload":"owed before the split"}', 1)`.execute(
        db.adminDb,
      );
      await sql`create sequence plugin_db_identity.counter;
        create function plugin_db_identity.answer() returns integer language sql as 'select 42';
        create schema plugin_db_retained;
        create table plugin_db_retained.items (id int);
        insert into capybara.extension_name_owners (name, package_name)
          values ('db-retained', '@test/db-retained')`.execute(db.adminDb);
      await grantDeclaredRevision(kernelDb(db.adminDb), await declaredFixtureFacts(fixture));
      await runRolesSql(db, superuser());
      // a grant on the extension's schema to another login, which the conversion revokes
      await sql`grant usage on schema plugin_db_identity to capybara_owner`.execute(db.adminDb);
      const config = splitConfig(db, { convert: true });
      const conversions: unknown[] = [];
      const waiting: string[][] = [];
      await migrateAll(config, {
        ...trust,
        onConversion: (report) => conversions.push(report),
        onLoginPending: (plugins) => waiting.push(plugins),
      });

      const identityLogin = extensionLoginName(db.name, "db-identity");
      const retainedLogin = extensionLoginName(db.name, "db-retained");
      expect(conversions).toEqual([
        {
          alreadySplit: false,
          extensions: [
            { name: "db-identity", login: identityLogin, desired: "active", adopted: false },
            { name: "db-retained", login: retainedLogin, desired: "disabled", adopted: false },
          ],
          revokedForeignGrants: [],
          revokedSchemaGrants: [
            'Revoked foreign USAGE on schema "plugin_db_identity" from "capybara_owner"',
          ],
          revokedMembers: [],
        },
      ]);
      // the login has no password yet: the migration waits for the reconcile
      expect(waiting).toEqual([["db-identity"]]);
      expect(await readDatabaseMode(db.adminDb)).toBe("split");
      const kdb = db.adminDb;
      expect(
        (
          await sql`select name, desired, state, password_sealed is null as unsealed
            from capybara.extension_db_logins order by name`.execute(kdb)
        ).rows,
      ).toEqual([
        { name: "db-identity", desired: "active", state: "pending", unsealed: true },
        { name: "db-retained", desired: "disabled", state: "pending", unsealed: true },
      ]);
      expect(
        (
          await sql`select job_id, data from capybara.outbox
            where queue = 'cap-extension-db-reconcile' order by job_id`.execute(kdb)
        ).rows,
      ).toEqual([
        { job_id: "extension-db-reconcile-db-identity-1", data: { name: "db-identity" } },
        { job_id: "extension-db-reconcile-db-retained-1", data: { name: "db-retained" } },
      ]);
      // schemas and every object in them belong to the logins; the handoff to the provisioner
      expect(
        (
          await sql`select nspname, pg_get_userbyid(nspowner) as owner from pg_namespace
            where nspname in ('plugin_db_identity', 'plugin_db_retained') order by 1`.execute(kdb)
        ).rows,
      ).toEqual([
        { nspname: "plugin_db_identity", owner: identityLogin },
        { nspname: "plugin_db_retained", owner: retainedLogin },
      ]);
      expect(
        (
          await sql`select distinct pg_get_userbyid(coalesce(c.relowner, p.proowner)) as owner
            from pg_namespace n
            left join pg_class c on c.relnamespace = n.oid and c.relname <> ${EXTENSION_EFFECT_HANDOFF}
              and c.relkind in ('r', 'S')
            left join pg_proc p on p.pronamespace = n.oid
            where n.nspname = 'plugin_db_identity'`.execute(kdb)
        ).rows,
      ).toEqual([{ owner: identityLogin }]);
      expect(await handoffOwner(db, "plugin_db_identity")).toBe("capybara_provisioner");
      // the provisioner administers the login and may act as it, without inheriting it
      expect(
        (
          await sql`select m.admin_option, m.inherit_option, m.set_option from pg_auth_members m
            where m.roleid = to_regrole(${identityLogin})
              and m.member = to_regrole('capybara_provisioner')`.execute(kdb)
        ).rows,
      ).toEqual([{ admin_option: true, inherit_option: false, set_option: true }]);

      // init's pass reconciles the active login only; the retained one is the worker's job
      const results = await reconcileAll(config);
      expect(results.map(({ name, outcome }) => ({ name, outcome }))).toEqual([
        { name: "db-identity", outcome: "ready" },
      ]);
      expect(await databaseGrants(db, identityLogin)).toEqual(["capybara_provisioner CONNECT"]);
      const { identity, close } = identityOf(config);
      try {
        const login = await identity.resolve("db-identity");
        expect(login.revision).toBe(1);
        const extension = createDb(login.url, 1);
        try {
          expect(
            (
              await sql`select current_user as login, plugin_db_identity.answer() as answer,
                (select note from plugin_db_identity.items) as note,
                nextval('plugin_db_identity.items_id_seq') as next`.execute(extension)
            ).rows,
          ).toEqual([
            { login: identityLogin, answer: 42, note: "kept across the split", next: "2" },
          ]);
          // append-only: the extension inserts, never reads, updates or deletes owed rows
          await sql`insert into plugin_db_identity._capybara_effect_handoff (id, envelope)
            values (gen_random_uuid(), '{}')`.execute(extension);
          await expect(
            sql`select id from plugin_db_identity._capybara_effect_handoff`.execute(extension),
          ).rejects.toHaveProperty("code", "42501");
        } finally {
          await extension.destroy();
        }
        // the relay claims the row owed before the split
        const runtime = createDb(config.db.url, 1);
        try {
          expect(
            (
              await sql`delete from plugin_db_identity._capybara_effect_handoff
                where id = ${PENDING_ID} returning attempts`.execute(runtime)
            ).rows,
          ).toEqual([{ attempts: 1 }]);
        } finally {
          await runtime.destroy();
        }
      } finally {
        await close();
      }
      // the extension migrates on the next migrate (the host does it at load as well)
      waiting.length = 0;
      await migrateAll(splitConfig(db), { ...trust, onLoginPending: (p) => waiting.push(p) });
      expect(waiting).toEqual([]);

      // a second init: the conversion does nothing, the pass leaves every login ready
      const again: unknown[] = [];
      await migrateAll(config, { ...trust, onConversion: (report) => again.push(report) });
      // a converted database never connects with the administrator URL: an unreachable one (a
      // stale or default value that does not reach this cluster) changes nothing
      await migrateAll(
        {
          ...config,
          db: {
            ...config.db,
            extensionProvisioningUrl: "postgres://nobody:wrong@127.0.0.1:1/none",
          },
        },
        { ...trust, onConversion: (report) => again.push(report) },
      );
      const skipped = {
        alreadySplit: true,
        extensions: [],
        revokedForeignGrants: [],
        revokedSchemaGrants: [],
        revokedMembers: [],
      };
      expect(again).toEqual([skipped, skipped]);
      const before = (
        await sql`select name, generation, password_revision from capybara.extension_db_logins
          order by name`.execute(kdb)
      ).rows;
      expect((await reconcileAll(config)).map((r) => r.outcome)).toEqual(["ready"]);
      expect(
        (
          await sql`select name, generation, password_revision from capybara.extension_db_logins
            order by name`.execute(kdb)
        ).rows,
      ).toEqual(before);
    } finally {
      await db.drop();
      await dropLogins(db.name, ["db-identity", "db-retained"]);
    }
  });

  it("adopts file-era logins, revokes foreign CONNECT grants and rotates them to sealed passwords", async () => {
    const db = await freshDatabase();
    const login = extensionLoginName(db.name, "db-identity");
    const grantor = `conversion_grantor_${db.name}`;
    try {
      // The deployment before this release: split roles with an operator-made login whose password
      // lived in a file, and a handoff table the superuser operator owned.
      await runRolesSql(db, superuser());
      await migrate(db.as("capybara_owner"), { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
      const filePassword = "file-era-password";
      await sql`create role ${sql.id(login)} login password ${sql.lit(filePassword)}
          nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit connection limit 4;
        comment on role ${sql.id(login)} is ${sql.lit(extensionLoginMarker(db.name, "db-identity"))};
        grant connect on database ${sql.id(db.name)} to ${sql.id(login)};
        create schema plugin_db_identity authorization ${sql.id(login)}`.execute(db.adminDb);
      await migrate(
        db.as(login, filePassword),
        { schema: "plugin_db_identity", dir: fixtureMigrations },
        { extensionLogin: login, extensionDedicated: true },
      );
      const table = `plugin_db_identity.${EXTENSION_EFFECT_HANDOFF}`;
      await sql
        .raw(`set search_path = pg_catalog; ${createHandoffTable(table)};
          revoke all on table ${table} from public;
          grant insert (id, envelope) on table ${table} to ${login};
          grant usage on schema plugin_db_identity to capybara_runtime;
          grant select, delete on table ${table} to capybara_runtime;
          insert into ${table} (id, envelope) values ('${PENDING_ID}', '{}');
          insert into capybara.extension_handoff_tables (schema_name) values ('plugin_db_identity');
          reset search_path`)
        .execute(db.adminDb);
      // a second grantor of the login's CONNECT, and a role that may act as the login
      await sql`create role ${sql.id(grantor)} nologin;
        grant connect on database ${sql.id(db.name)} to ${sql.id(grantor)} with grant option;
        set role ${sql.id(grantor)};
        grant connect on database ${sql.id(db.name)} to ${sql.id(login)};
        reset role;
        grant ${sql.id(login)} to ${sql.id(grantor)}`.execute(db.adminDb);
      // the runbook's db-roles.sql rerun leaves extension logins' CONNECT alone
      await runRolesSql(db, superuser());
      expect(await databaseGrants(db, login)).toEqual([
        `${grantor} CONNECT`,
        `${superuser()} CONNECT`,
      ]);
      expect(await canLogin(db.as(login, filePassword))).toBe(true);

      const config = splitConfig(db, { convert: true });
      const reports: {
        revokedForeignGrants: unknown[];
        extensions: unknown[];
        revokedMembers: unknown[];
      }[] = [];
      await migrateAll(config, { ...trust, onConversion: (report) => reports.push(report) });
      expect(reports[0]?.extensions).toEqual([
        { name: "db-identity", login, desired: "active", adopted: true },
      ]);
      expect(reports[0]?.revokedForeignGrants).toEqual([
        { login, grantor },
        { login, grantor: superuser() },
      ]);
      expect(reports[0]?.revokedMembers).toEqual([{ login, member: grantor }]);
      expect(await databaseGrants(db, login)).toEqual([]);
      expect(
        (
          await sql`select pg_get_userbyid(member) as member from pg_auth_members
            where roleid = to_regrole(${login})`.execute(db.adminDb)
        ).rows,
      ).toEqual([{ member: "capybara_provisioner" }]);
      expect(await handoffOwner(db, "plugin_db_identity")).toBe("capybara_provisioner");

      expect((await reconcileAll(config)).map(({ name, outcome }) => ({ name, outcome }))).toEqual([
        { name: "db-identity", outcome: "ready" },
      ]);
      expect(await databaseGrants(db, login)).toEqual(["capybara_provisioner CONNECT"]);
      // rotated: the file's password no longer authenticates, the sealed one does
      expect(await canLogin(db.as(login, filePassword))).toBe("28P01");
      const { identity, close } = identityOf(config);
      try {
        const sealed = await identity.resolve("db-identity");
        expect(new URL(sealed.url).password).not.toBe(filePassword);
        expect(await canLogin(sealed.url)).toBe(true);
        const runtime = createDb(config.db.url, 1);
        try {
          expect(
            (await sql`select id from plugin_db_identity._capybara_effect_handoff`.execute(runtime))
              .rows,
          ).toEqual([{ id: PENDING_ID }]);
        } finally {
          await runtime.destroy();
        }
      } finally {
        await close();
      }
      expect(
        (
          await sql`select handoff_owner from capybara.extension_handoff_tables
            where schema_name = 'plugin_db_identity'`.execute(db.adminDb)
        ).rows,
      ).toEqual([{ handoff_owner: "capybara_provisioner" }]);
    } finally {
      await db.drop();
      await dropLogins(db.name, ["db-identity"]);
      const root = createDb(server.url, 1);
      await sql`drop role if exists ${sql.id(grantor)}`.execute(root);
      await root.destroy();
    }
  });

  it("hands a renamed previous login's handoff table to the provisioner, its owed rows and no legacy grant", async () => {
    const db = await freshDatabase();
    const legacy = `conversion_legacy_${db.name}`;
    try {
      // The previous application login was renamed (capybara.bootstrap_legacy_role): it owns the
      // kernel schema, the extension schema and the handoff with an owed row and a column grant.
      await sql`create role ${sql.id(legacy)} login password ${sql.lit(PASSWORD)};
        grant connect, create on database ${sql.id(db.name)} to ${sql.id(legacy)}`.execute(
        db.adminDb,
      );
      const legacyDb = createDb(db.as(legacy), 1);
      try {
        await migrate(db.as(legacy), { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
        await ensureLocalExtensionHandoff(legacyDb, db.as(legacy), "plugin_db_identity", undefined);
        await sql`insert into plugin_db_identity._capybara_effect_handoff (id, envelope, attempts)
          values (${PENDING_ID}, '{"keyId":"legacy","payload":"owed"}', 2)`.execute(legacyDb);
        await sql`grant select (envelope) on plugin_db_identity._capybara_effect_handoff
          to public`.execute(legacyDb);
      } finally {
        await legacyDb.destroy();
      }
      await runRolesSql(db, legacy);
      const config = splitConfig(db, { convert: true, legacy });
      await migrateAll(config, trust);
      expect(await handoffOwner(db, "plugin_db_identity")).toBe("capybara_provisioner");
      expect(
        (
          await sql`select pg_get_userbyid(nspowner) as owner from pg_namespace
            where nspname = 'plugin_db_identity'`.execute(db.adminDb)
        ).rows,
      ).toEqual([{ owner: extensionLoginName(db.name, "db-identity") }]);
      // only the append-only grants are left on the table, column ACLs included
      const identityLogin = extensionLoginName(db.name, "db-identity");
      expect(
        (
          await sql`select distinct
              case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as grantee,
              a.privilege_type as privilege
            from (
              select c.relacl as acl from pg_class c
              where c.oid = 'plugin_db_identity._capybara_effect_handoff'::regclass
              union all
              select att.attacl from pg_attribute att
              where att.attrelid = 'plugin_db_identity._capybara_effect_handoff'::regclass
            ) x, aclexplode(x.acl) a
            where a.grantee <> to_regrole('capybara_provisioner')
            order by 1, 2`.execute(db.adminDb)
        ).rows,
      ).toEqual(
        [
          { grantee: "capybara_runtime", privilege: "DELETE" },
          { grantee: "capybara_runtime", privilege: "SELECT" },
          { grantee: "capybara_runtime", privilege: "UPDATE" },
          { grantee: identityLogin, privilege: "INSERT" },
        ].sort((a, b) => (a.grantee + a.privilege).localeCompare(b.grantee + b.privilege)),
      );
      expect((await reconcileAll(config)).map((r) => r.outcome)).toEqual(["ready"]);
      const runtime = createDb(config.db.url, 1);
      try {
        expect(
          (
            await sql`select id, attempts from plugin_db_identity._capybara_effect_handoff`.execute(
              runtime,
            )
          ).rows,
        ).toEqual([{ id: PENDING_ID, attempts: 2 }]);
      } finally {
        await runtime.destroy();
      }
    } finally {
      await db.drop();
      await dropLogins(db.name, ["db-identity"]);
      const root = createDb(server.url, 1);
      await sql`drop role if exists ${sql.id(legacy)}`.execute(root);
      await root.destroy();
    }
  });

  it("refuses a foreign role, foreign objects or a forged handoff and changes nothing", async () => {
    const db = await freshDatabase();
    const login = extensionLoginName(db.name, "db-identity");
    try {
      await runRolesSql(db, superuser());
      await migrate(db.as("capybara_owner"), { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
      const config = splitConfig(db, { convert: true });
      const unchanged = async () => {
        expect(await readDatabaseMode(db.adminDb)).toBe("single");
        expect(
          (
            await sql`select count(*)::int as n from capybara.extension_db_logins`.execute(
              db.adminDb,
            )
          ).rows,
        ).toEqual([{ n: 0 }]);
      };

      // a role of the derived name whose marker names another extension
      await sql`create role ${sql.id(login)} nologin;
        comment on role ${sql.id(login)} is 'Capybara extension login for elsewhere/db-identity'`.execute(
        db.adminDb,
      );
      await expect(migrateAll(config, trust)).rejects.toThrow(/Refusing to adopt the role/);
      await unchanged();
      await sql`drop role ${sql.id(login)}`.execute(db.adminDb);

      // an object of another login in the extension schema
      await sql`create schema plugin_db_identity;
        create table plugin_db_identity.intruder (id int);
        alter table plugin_db_identity.intruder owner to capybara_runtime`.execute(db.adminDb);
      await expect(migrateAll(config, trust)).rejects.toThrow(
        /plugin_db_identity\.intruder \(owner capybara_runtime\)/,
      );
      await unchanged();
      await sql`drop table plugin_db_identity.intruder`.execute(db.adminDb);

      // a handoff table the extension's side owns is never taken over
      await sql`create table plugin_db_identity._capybara_effect_handoff (id uuid);
        alter table plugin_db_identity._capybara_effect_handoff owner to capybara_runtime`.execute(
        db.adminDb,
      );
      await expect(migrateAll(config, trust)).rejects.toThrow(
        "Invalid handoff owner or type for plugin_db_identity",
      );
      await unchanged();
      expect(
        (
          await sql`select count(*)::int as n from pg_roles where rolname = ${login}`.execute(
            db.adminDb,
          )
        ).rows,
      ).toEqual([{ n: 0 }]);
      // the administrator URL must be a superuser, and the provisioner URL is required
      const notSuper = splitConfig(db);
      await expect(
        migrateAll(
          {
            ...notSuper,
            db: { ...notSuper.db, extensionProvisioningUrl: db.as("capybara_owner") },
          },
          trust,
        ),
      ).rejects.toThrow(/must authenticate as a PostgreSQL superuser/);
      const { provisionerUrl: _, ...noProvisioner } = config.db;
      await expect(migrateAll({ ...config, db: noProvisioner }, trust)).rejects.toThrow(
        /also needs db.provisionerUrl/,
      );
      await unchanged();
    } finally {
      await db.drop();
      await dropLogins(db.name, ["db-identity"]);
    }
  });

  it("reconciles every active login one at a time at init and reports a failed one without stopping", async () => {
    const db = await freshDatabase();
    try {
      await runRolesSql(db, superuser());
      await migrate(db.as("capybara_owner"), { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
      const config = splitConfig(db, { convert: true });
      // the conversion knows the declared extension and the installs' names
      await sql`insert into capybara.extension_name_owners (name, package_name)
        values ('db-a-broken', '@test/db-a-broken'), ('db-zeta', '@test/db-zeta')`.execute(
        db.adminDb,
      );
      await migrateAll(config, trust);
      // approvals made the other two active meanwhile (written as the reconcile expects them)
      await sql`update capybara.extension_db_logins set desired = 'active'
        where name in ('db-a-broken', 'db-zeta')`.execute(db.adminDb);
      // a login whose marker another hand changed: its reconcile refuses it
      const broken = extensionLoginName(db.name, "db-a-broken");
      await sql`comment on role ${sql.id(broken)} is 'not ours'`.execute(db.adminDb);
      // an approval of an extension whose role does not exist yet
      await sql`insert into capybara.extension_db_logins (name, desired) values ('db-fresh', 'active')`.execute(
        db.adminDb,
      );
      let active = 0;
      let peak = 0;
      const probed: string[] = [];
      const results = await reconcileAll(config, (reconciler) => {
        // the pending-password login probe runs only for a role that exists
        const target = reconciler as unknown as {
          authenticates(name: string, password: string): Promise<boolean>;
        };
        const authenticates = target.authenticates.bind(reconciler);
        target.authenticates = (name, password) => {
          probed.push(name);
          return authenticates(name, password);
        };
        const reconcile = reconciler.reconcile.bind(reconciler);
        reconciler.reconcile = async (name, opts) => {
          active++;
          peak = Math.max(peak, active);
          try {
            return await reconcile(name, opts);
          } finally {
            active--;
          }
        };
      });
      expect(peak).toBe(1);
      expect(results.map(({ name, outcome, attempts }) => ({ name, outcome, attempts }))).toEqual([
        { name: "db-a-broken", outcome: "failed", attempts: 1 },
        { name: "db-fresh", outcome: "ready", attempts: 1 },
        { name: "db-identity", outcome: "ready", attempts: 1 },
        { name: "db-zeta", outcome: "ready", attempts: 1 },
      ]);
      expect(probed).not.toContain("db-fresh");
      expect(probed).toContain("db-identity");
      expect(results[0]).toMatchObject({ code: "role_marker" });
      expect(
        (
          await sql`select name, state, error_code from capybara.extension_db_logins
            order by name`.execute(db.adminDb)
        ).rows,
      ).toEqual([
        { name: "db-a-broken", state: "failed", error_code: "role_marker" },
        { name: "db-fresh", state: "ready", error_code: null },
        { name: "db-identity", state: "ready", error_code: null },
        { name: "db-zeta", state: "ready", error_code: null },
      ]);
      // a db-roles.sql rerun (Compose runs it on every up) leaves the relay's grants on plugin
      // schemas with a provisioner-owned handoff, and still revokes everything else from runtime
      // and PUBLIC (its validator refuses a membership in a login whose marker was changed:
      // restored first)
      await sql`comment on role ${sql.id(broken)} is ${sql.lit(
        extensionLoginMarker(db.name, "db-a-broken"),
      )}`.execute(db.adminDb);
      await sql`create table plugin_db_zeta.notes (id int);
        grant select on plugin_db_zeta.notes to capybara_runtime, public;
        grant insert on plugin_db_zeta._capybara_effect_handoff to public`.execute(db.adminDb);
      await runRolesSql(db, superuser());
      expect(await relayAccess(db, "plugin_db_zeta")).toEqual(RELAYED);
      expect(await relayAccess(db, "plugin_db_identity")).toEqual(RELAYED);
      expect(
        (
          await sql<{ runtime: boolean; everyone: boolean; handoff: boolean }>`select
            has_table_privilege('capybara_runtime', 'plugin_db_zeta.notes', 'SELECT') as runtime,
            exists (select from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
              where c.oid in ('plugin_db_zeta.notes'::regclass,
                'plugin_db_zeta._capybara_effect_handoff'::regclass)
              and a.grantee = 0) as everyone,
            has_table_privilege('capybara_runtime', 'plugin_db_zeta._capybara_effect_handoff',
              'INSERT') as handoff`.execute(db.adminDb)
        ).rows,
      ).toEqual([{ runtime: false, everyone: false, handoff: false }]);
      await sql`drop table plugin_db_zeta.notes`.execute(db.adminDb);
      // a role made a member of a login (it could act as it) makes its reconcile refuse
      const zeta = extensionLoginName(db.name, "db-zeta");
      const member = `conversion_member_${db.name}`;
      await sql`create role ${sql.id(member)} nologin;
        grant ${sql.id(zeta)} to ${sql.id(member)}`.execute(db.adminDb);
      try {
        const refused = await reconcileAll(config);
        expect(refused.find((r) => r.name === "db-zeta")).toMatchObject({
          outcome: "failed",
          code: "role_attributes",
        });
      } finally {
        await sql`drop role ${sql.id(member)}`.execute(db.adminDb);
      }
      expect((await reconcileAll(config)).find((r) => r.name === "db-zeta")?.outcome).toBe("ready");

      // a disabled extension: init's pass skips it, so only db-roles.sql leaving the grants keeps
      // its owed effects relayable
      await sql`update capybara.extension_db_logins set desired = 'disabled',
        generation = generation + 1 where name = 'db-zeta'`.execute(db.adminDb);
      expect(await reconcileOne(config, "db-zeta")).toMatchObject({ outcome: "disabled" });
      await runRolesSql(db, superuser());
      expect(await relayAccess(db, "plugin_db_zeta")).toEqual(RELAYED);
      expect((await reconcileAll(config)).map((r) => r.name)).not.toContain("db-zeta");
      expect(await relayAccess(db, "plugin_db_zeta")).toEqual(RELAYED);
    } finally {
      await db.drop();
      await dropLogins(db.name, ["db-a-broken", "db-fresh", "db-identity", "db-zeta"]);
    }
  });
});

describe("the split-mode cluster preflight", () => {
  it("refuses databases that admit PUBLIC, names each with the exact statements, and passes once revoked", async () => {
    const db = await freshDatabase();
    const other = await freshDatabase();
    const root = createDb(server.url, 1);
    try {
      await runRolesSql(db, superuser());
      const pool = createDb(db.admin, 1);
      try {
        const split = { mode: "split" as const };
        await assertDatabaseMode(pool, split, { converting: true });
        // another database of the cluster open to PUBLIC, the maintenance database included
        await sql`grant connect on database ${sql.id(other.name)} to public;
          grant connect on database postgres to public`.execute(root);
        const refusal = await assertDatabaseMode(pool, split, { converting: true }).then(
          () => "passed",
          (error: Error) => error.message,
        );
        expect(refusal).toContain(`REVOKE CONNECT ON DATABASE "${other.name}" FROM PUBLIC;`);
        expect(refusal).toContain('REVOKE CONNECT ON DATABASE "postgres" FROM PUBLIC;');
        expect(refusal).toContain("pg_hba.conf rules are additional hardening");
        expect(refusal).not.toContain(`"${db.name}"`);
        // migrate (init) refuses before converting anything
        await expect(migrateAll(splitConfig(db, { convert: true }), trust)).rejects.toThrow(
          `REVOKE CONNECT ON DATABASE "${other.name}" FROM PUBLIC;`,
        );
        await sql`revoke connect on database ${sql.id(other.name)} from public`.execute(root);
        await expect(assertDatabaseMode(pool, split, { converting: true })).rejects.toThrow(
          'Other databases grant CONNECT to PUBLIC; as their administrator, grant CONNECT explicitly to the roles that use them, then run: REVOKE CONNECT ON DATABASE "postgres" FROM PUBLIC; pg_hba.conf',
        );
        await sql`revoke connect on database postgres from public`.execute(root);
        await assertDatabaseMode(pool, split, { converting: true });
        // the Capybara database itself: run db-roles.sql, or the statements it would run
        await sql`grant connect on database ${sql.id(db.name)} to public`.execute(root);
        await expect(assertDatabaseMode(pool, split, { converting: true })).rejects.toThrow(
          `The Capybara database "${db.name}" still grants CONNECT to PUBLIC: run docker/db-roles.sql as the bootstrap administrator, or run REVOKE CONNECT ON DATABASE "${db.name}" FROM PUBLIC; GRANT CONNECT ON DATABASE "${db.name}" TO "capybara_owner", "capybara_runtime"; GRANT CONNECT ON DATABASE "${db.name}" TO "capybara_provisioner" WITH GRANT OPTION;`,
        );
        // a database created plainly (NULL ACL: the default one admits PUBLIC) and a PUBLIC grant
        // made by a role other than the owner both count
        const plain = `conversion_plain_${db.name}`;
        const grantorRole = `conversion_public_grantor_${db.name}`;
        await sql`revoke connect on database ${sql.id(db.name)} from public`.execute(root);
        await sql`create database ${sql.id(plain)}`.execute(root);
        try {
          expect(
            (
              await sql`select datacl is null as unset from pg_database where datname = ${plain}`.execute(
                root,
              )
            ).rows,
          ).toEqual([{ unset: true }]);
          await expect(assertDatabaseMode(pool, split, { converting: true })).rejects.toThrow(
            `REVOKE CONNECT ON DATABASE "${plain}" FROM PUBLIC;`,
          );
          await sql`revoke connect on database ${sql.id(plain)} from public`.execute(root);
          await assertDatabaseMode(pool, split, { converting: true });
          await sql`create role ${sql.id(grantorRole)} nologin;
            grant connect on database ${sql.id(plain)} to ${sql.id(grantorRole)} with grant option;
            set role ${sql.id(grantorRole)};
            grant connect on database ${sql.id(plain)} to public;
            reset role`.execute(root);
          // named with its grantor: a plain REVOKE as the owner would leave this grant
          await expect(assertDatabaseMode(pool, split, { converting: true })).rejects.toThrow(
            `SET ROLE "${grantorRole}"; REVOKE CONNECT ON DATABASE "${plain}" FROM PUBLIC; RESET ROLE;`,
          );
          await sql`set role ${sql.id(grantorRole)};
            revoke connect on database ${sql.id(plain)} from public;
            reset role`.execute(root);
          await assertDatabaseMode(pool, split, { converting: true });
        } finally {
          await sql`drop database if exists ${sql.id(plain)} with (force)`.execute(root);
          await sql`drop role if exists ${sql.id(grantorRole)}`.execute(root);
        }
        await assertDatabaseMode(pool, split, { converting: true });
        await sql`grant connect on database ${sql.id(db.name)} to public`.execute(root);
        // single mode never checks
        await assertDatabaseMode(pool, { mode: "single" });
        await sql`revoke connect on database ${sql.id(db.name)} from public`.execute(root);
      } finally {
        await pool.destroy();
      }
    } finally {
      await sql`revoke connect on database postgres from public`.execute(root);
      await root.destroy();
      await other.drop();
      await db.drop();
    }
  });
});
