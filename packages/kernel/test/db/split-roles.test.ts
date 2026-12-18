import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createFreshDatabase,
  startPostgresContainer,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KERNEL_FIXTURE_TRUST } from "../../src/app.js";
import type { KernelConfig } from "../../src/config/schema.js";
import { assertSplitRolesServer } from "../../src/db/database-roles.js";
import { extensionLoginName } from "../../src/db/extension-login-name.js";
import { extensionLoginMarker } from "../../src/db/extension-login-provisioner.js";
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
import { runConfig } from "../helpers/runs.js";

// Init's reconcile pass over every active login and the split roles' cluster preflight. Each case
// prepares a database of its own on one server and drops it at the end: `capybara_provisioner`
// may own handoff tables in one database at a time.

const rolesSql = await readFile(
  new URL("../../../../docker/db-roles.sql", import.meta.url),
  "utf8",
);
const fixture = fileURLToPath(new URL("../fixtures/plugins/db-identity/index.ts", import.meta.url));
const PASSWORD = "disposable-split-roles-test";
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

/** The config init runs with. */
function splitConfig(db: Database) {
  return runConfig(
    { pg: db.as("capybara_runtime"), redis: redis.url },
    {
      db: {
        url: db.as("capybara_runtime"),
        migrationUrl: db.as("capybara_owner"),
        rls: "enforce",
        provisionerUrl: db.as("capybara_provisioner"),
        extensionConnectionLimit: 4,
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
  const { migrationUrl: _, ...db } = config.db;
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
  const { migrationUrl: _, ...db } = config.db;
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

describe("init's reconcile pass", () => {
  it("reconciles every active login one at a time at init and reports a failed one without stopping", async () => {
    const db = await freshDatabase();
    try {
      await runRolesSql(db, superuser());
      await migrate(db.as("capybara_owner"), { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
      const config = splitConfig(db);
      // approvals made three logins active (written as the reconcile expects them); a first pass
      // provisions them
      await sql`insert into capybara.extension_db_logins (name, desired)
        values ('db-a-broken', 'active'), ('db-identity', 'active'), ('db-zeta', 'active')`.execute(
        db.adminDb,
      );
      expect((await reconcileAll(config)).map(({ outcome }) => outcome)).toEqual([
        "ready",
        "ready",
        "ready",
      ]);
      await migrateAll(config, trust);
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
      const member = `split_member_${db.name}`;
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

describe("the split roles' cluster preflight", () => {
  it("refuses databases that admit PUBLIC, names each with the exact statements, and passes once revoked", async () => {
    const db = await freshDatabase();
    const other = await freshDatabase();
    const root = createDb(server.url, 1);
    try {
      await runRolesSql(db, superuser());
      const pool = createDb(db.admin, 1);
      try {
        await assertSplitRolesServer(pool);
        // another database of the cluster open to PUBLIC, the maintenance database included
        await sql`grant connect on database ${sql.id(other.name)} to public;
          grant connect on database postgres to public`.execute(root);
        const refusal = await assertSplitRolesServer(pool).then(
          () => "passed",
          (error: Error) => error.message,
        );
        expect(refusal).toContain(`REVOKE CONNECT ON DATABASE "${other.name}" FROM PUBLIC;`);
        expect(refusal).toContain('REVOKE CONNECT ON DATABASE "postgres" FROM PUBLIC;');
        expect(refusal).toContain("pg_hba.conf rules are additional hardening");
        expect(refusal).not.toContain(`"${db.name}"`);
        // migrate (init) refuses before migrating anything
        await expect(migrateAll(splitConfig(db), trust)).rejects.toThrow(
          `REVOKE CONNECT ON DATABASE "${other.name}" FROM PUBLIC;`,
        );
        await sql`revoke connect on database ${sql.id(other.name)} from public`.execute(root);
        await expect(assertSplitRolesServer(pool)).rejects.toThrow(
          'Other databases grant CONNECT to PUBLIC; as their administrator, grant CONNECT explicitly to the roles that use them, then run: REVOKE CONNECT ON DATABASE "postgres" FROM PUBLIC; pg_hba.conf',
        );
        await sql`revoke connect on database postgres from public`.execute(root);
        await assertSplitRolesServer(pool);
        // the Capybara database itself: run db-roles.sql, or the statements it would run
        await sql`grant connect on database ${sql.id(db.name)} to public`.execute(root);
        await expect(assertSplitRolesServer(pool)).rejects.toThrow(
          `The Capybara database "${db.name}" still grants CONNECT to PUBLIC: run docker/db-roles.sql as the bootstrap administrator, or run REVOKE CONNECT ON DATABASE "${db.name}" FROM PUBLIC; GRANT CONNECT ON DATABASE "${db.name}" TO "capybara_owner", "capybara_runtime"; GRANT CONNECT ON DATABASE "${db.name}" TO "capybara_provisioner" WITH GRANT OPTION;`,
        );
        // a database created plainly (NULL ACL: the default one admits PUBLIC) and a PUBLIC grant
        // made by a role other than the owner both count
        const plain = `split_plain_${db.name}`;
        const grantorRole = `split_public_grantor_${db.name}`;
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
          await expect(assertSplitRolesServer(pool)).rejects.toThrow(
            `REVOKE CONNECT ON DATABASE "${plain}" FROM PUBLIC;`,
          );
          await sql`revoke connect on database ${sql.id(plain)} from public`.execute(root);
          await assertSplitRolesServer(pool);
          await sql`create role ${sql.id(grantorRole)} nologin;
            grant connect on database ${sql.id(plain)} to ${sql.id(grantorRole)} with grant option;
            set role ${sql.id(grantorRole)};
            grant connect on database ${sql.id(plain)} to public;
            reset role`.execute(root);
          // named with its grantor: a plain REVOKE as the owner would leave this grant
          await expect(assertSplitRolesServer(pool)).rejects.toThrow(
            `SET ROLE "${grantorRole}"; REVOKE CONNECT ON DATABASE "${plain}" FROM PUBLIC; RESET ROLE;`,
          );
          await sql`set role ${sql.id(grantorRole)};
            revoke connect on database ${sql.id(plain)} from public;
            reset role`.execute(root);
          await assertSplitRolesServer(pool);
        } finally {
          await sql`drop database if exists ${sql.id(plain)} with (force)`.execute(root);
          await sql`drop role if exists ${sql.id(grantorRole)}`.execute(root);
        }
        await assertSplitRolesServer(pool);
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
