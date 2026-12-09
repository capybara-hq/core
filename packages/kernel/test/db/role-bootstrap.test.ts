import { readFile } from "node:fs/promises";
import {
  createFreshDatabase,
  startPostgresContainer,
  startTestRedis,
  TEST_PG_IMAGE,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import postgres from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { extensionConnectionUrl } from "../../src/db/extension-db.js";
import { extensionLoginName } from "../../src/db/extension-login-name.js";
import {
  provisionExtensionLogin,
  purgeExtensionLogin,
} from "../../src/db/extension-login-provisioner.js";
import { createDb } from "../../src/db/pool.js";
import { AccountsModule, AccountsService } from "../../src/identity/accounts.js";
import { openKernelCli } from "../../src/infra/cli/kernel-cli.module.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { rlsEnforceProblem } from "../../src/infra/database/rls-role.js";
import { migrateAll, prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { buildKernelWithConfig, runConfig } from "../helpers/runs.js";

const bootstrap = await readFile(
  new URL("../../../../docker/db-roles.sql", import.meta.url),
  "utf8",
);
const password = "disposable-db-role-test";
type Database = ReturnType<typeof createDb>;

function identity(url: string, role: string) {
  const target = new URL(url);
  target.username = role;
  target.password = password;
  return target.toString();
}

/** Runs db-roles.sql; `provisioner`: also supply the provisioner password (PostgreSQL 16+). */
function configure(admin: Database, legacyRole: string, provisioner = true) {
  return admin.transaction().execute(async (tx) => {
    await sql`select set_config('capybara.bootstrap_owner_password', ${password}, true),
      set_config('capybara.bootstrap_runtime_password', ${password}, true),
      set_config('capybara.bootstrap_provisioner_password', ${provisioner ? password : ""}, true),
      set_config('capybara.bootstrap_legacy_role', ${legacyRole}, true)`.execute(tx);
    await sql.raw(bootstrap).execute(tx);
  });
}

// PostgreSQL 15 prepares the owner and runtime logins only; the provisioner and split extension
// logins need 16 or newer (the last describe block covers the refusals on 15).
describe.each([
  { image: "postgres:15", populated: false, vector: false, provisioned: false },
  { image: "postgres:15", populated: true, vector: false, provisioned: false },
  { image: TEST_PG_IMAGE, populated: false, vector: true, provisioned: true },
  { image: TEST_PG_IMAGE, populated: true, vector: true, provisioned: true },
])(
  "database roles on $image (populated: $populated)",
  ({ image, populated, vector, provisioned }) => {
    let pg: Awaited<ReturnType<typeof startPostgresContainer>>;
    let admin: Database;
    let owner: Database;
    let runtime: Database;
    let ownerUrl: string;
    let runtimeUrl: string;
    let legacyRole: string;
    const config = (db: object) =>
      KernelConfigSchema.parse({
        db,
        redis: { url: "redis://unused" },
        masterKey: Buffer.alloc(32, 5).toString("base64"),
      });

    beforeAll(async () => {
      pg = await startPostgresContainer({ image });
      legacyRole = decodeURIComponent(new URL(pg.url).username);
      ownerUrl = identity(pg.url, "capybara_owner");
      runtimeUrl = identity(pg.url, "capybara_runtime");
      admin = createDb(pg.url, 2);
      owner = createDb(ownerUrl, 2);
      runtime = createDb(runtimeUrl, 2);
      if (populated) {
        await migrateAll(config({ url: pg.url }));
        await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('old', 'old', 'Old')`.execute(
          admin,
        );
      }
      await sql`CREATE SCHEMA plugin_legacy; CREATE TABLE plugin_legacy.items (id integer, fallback real[]);
      INSERT INTO plugin_legacy.items VALUES (1, ARRAY[1,2,3]::real[]);
      GRANT USAGE ON SCHEMA plugin_legacy TO PUBLIC;
      GRANT SELECT ON plugin_legacy.items TO PUBLIC`.execute(admin);
      if (populated && vector)
        await sql`ALTER TABLE plugin_legacy.items ADD COLUMN indexed public.vector(3);
        UPDATE plugin_legacy.items SET indexed = '[1,2,3]'`.execute(admin);

      await configure(admin, legacyRole, provisioned);
      if (populated) {
        await sql`GRANT CREATE ON SCHEMA capybara, public TO capybara_runtime;
        GRANT TRUNCATE ON capybara._migrations TO capybara_runtime;
        GRANT UPDATE (checksum) ON capybara._migrations TO capybara_runtime`.execute(admin);
      } else {
        await expect(prepareKernelDatabase(config({ url: runtimeUrl }).db)).rejects.toThrow(
          /0001.*CAPYBARA_DB__MIGRATION_URL/,
        );
        await expect(prepareKernelDatabase(config({ url: pg.url }).db)).rejects.toThrow(
          /0001.*CAPYBARA_DB__MIGRATION_URL/,
        );
      }
      await configure(admin, legacyRole, provisioned);
      await expect(migrateAll(config({ url: pg.url }))).rejects.toThrow(
        "CAPYBARA_DB__MIGRATION_URL",
      );
      await migrateAll(config({ url: runtimeUrl, migrationUrl: ownerUrl }));
    });

    afterAll(async () => {
      await Promise.all([admin?.destroy(), owner?.destroy(), runtime?.destroy()]);
      await pg?.stop();
    });

    it("checks readiness with the runtime login, holds db.mode to the persisted mode and rejects owner configuration in a serving process", async () => {
      const split = config({ url: runtimeUrl, mode: "split" });
      const quiet = createLogger("error", { write: () => {} });
      await expect(
        prepareKernelDatabase(config({ url: runtimeUrl, migrationUrl: ownerUrl }).db),
      ).rejects.toThrow("only be set for capybara migrate");
      if (!provisioned) {
        await expect(prepareKernelDatabase(split.db)).rejects.toThrow(
          "Split database roles need PostgreSQL 16 or newer",
        );
        return;
      }
      // the database was never converted, so split mode is refused by every process
      await expect(prepareKernelDatabase(split.db)).rejects.toThrow(
        "db.mode is split but the database still uses one login",
      );
      await expect(
        openKernelCli(split, { logger: quiet, modules: [], redis: false }),
      ).rejects.toThrow("db.mode is split but the database still uses one login");
      await expect(migrateAll(config({ ...split.db, migrationUrl: ownerUrl }))).rejects.toThrow(
        "db.mode is split but the database still uses one login",
      );
      await sql`UPDATE capybara.database_mode SET mode = 'split'`.execute(admin);
      try {
        await expect(prepareKernelDatabase(split.db)).resolves.toBeUndefined();
        // there is no downgrade from split to single roles
        const downgrade = "no downgrade from split to single roles";
        await expect(prepareKernelDatabase(config({ url: runtimeUrl }).db)).rejects.toThrow(
          downgrade,
        );
        await expect(
          openKernelCli(config({ url: runtimeUrl }), {
            logger: quiet,
            modules: [],
            redis: false,
          }),
        ).rejects.toThrow(downgrade);
        await expect(
          migrateAll(config({ url: runtimeUrl, migrationUrl: ownerUrl })),
        ).rejects.toThrow(downgrade);
      } finally {
        await sql`UPDATE capybara.database_mode SET mode = 'single'`.execute(admin);
      }
    });

    if (populated && vector) {
      it("initializes a single-login database on a server with split roles", async () => {
        const sibling = await createFreshDatabase(pg.url);
        try {
          await expect(
            prepareKernelDatabase(config({ url: sibling.url }).db),
          ).resolves.toBeUndefined();
          await expect(migrateAll(config({ url: sibling.url }))).resolves.toEqual([
            { schema: "capybara", applied: [] },
          ]);
        } finally {
          await sibling.drop();
        }
      });

      it("rejects unsafe roles and refuses to start with incomplete RLS activation", async () => {
        expect(await rlsEnforceProblem(owner, "capybara_owner")).toMatch(
          /owns or is a member of the owner/,
        );
        await sql`ALTER ROLE capybara_runtime BYPASSRLS`.execute(admin);
        try {
          expect(await rlsEnforceProblem(runtime, "capybara_owner")).toBe(
            "the database role has BYPASSRLS",
          );
        } finally {
          await sql`ALTER ROLE capybara_runtime NOBYPASSRLS`.execute(admin);
        }

        await sql`CREATE ROLE foreign_schema_owner NOLOGIN;
          ALTER SCHEMA capybara OWNER TO foreign_schema_owner`.execute(admin);
        try {
          expect(await rlsEnforceProblem(runtime, "capybara_owner")).toMatch(
            /unexpected owner foreign_schema_owner/,
          );
        } finally {
          await sql`ALTER SCHEMA capybara OWNER TO capybara_owner;
            DROP ROLE foreign_schema_owner`.execute(admin);
        }

        const redis = await startTestRedis();
        await sql`ALTER TABLE capybara.memberships NO FORCE ROW LEVEL SECURITY`.execute(owner);
        try {
          const kernel = await buildKernelWithConfig(
            runConfig(
              { pg: runtimeUrl, redis: redis.url },
              {
                db: { url: runtimeUrl, rls: "enforce" },
                roles: ["api"],
                extensions: [],
              },
            ),
          );
          try {
            await expect(kernel.start()).rejects.toThrow(
              /Cannot start with db.rls=enforce: row level security is not enabled and forced on capybara.memberships/,
            );
            expect(kernel.port).toBeUndefined();
          } finally {
            await kernel.close();
          }
        } finally {
          await sql`ALTER TABLE capybara.memberships FORCE ROW LEVEL SECURITY`.execute(owner);
          await redis.stop();
        }
      });

      it("accepts a configured owner name and rejects org policy drift", async () => {
        await sql`ALTER ROLE capybara_owner RENAME TO fixture_kernel_owner`.execute(admin);
        try {
          expect(await rlsEnforceProblem(runtime, "fixture_kernel_owner")).toBeUndefined();
          expect(await rlsEnforceProblem(runtime, "capybara_owner")).toContain(
            "unexpected owner fixture_kernel_owner",
          );
        } finally {
          await sql`ALTER ROLE fixture_kernel_owner RENAME TO capybara_owner`.execute(admin);
        }

        try {
          await sql`
          DROP POLICY org_scope ON capybara.memberships;
          CREATE POLICY org_scope ON capybara.memberships FOR SELECT
            USING (capybara.rls_admits(org_id))
        `.execute(admin);
          const check = () => rlsEnforceProblem(runtime, "capybara_owner");
          expect(await check()).toContain("org_scope policy must apply to ALL commands");

          await sql`
          DROP POLICY org_scope ON capybara.memberships;
          CREATE POLICY org_scope ON capybara.memberships
            USING (capybara.rls_admits(org_id)) WITH CHECK (true)
        `.execute(admin);
          expect(await check()).toContain("org_scope policy must use the kernel rls_admits");

          await sql`
          ALTER POLICY org_scope ON capybara.memberships
            USING (true) WITH CHECK (capybara.rls_admits(org_id))
        `.execute(admin);
          expect(await check()).toContain("org_scope policy must use the kernel rls_admits");
        } finally {
          await sql`
          DROP POLICY IF EXISTS org_scope ON capybara.memberships;
          CREATE POLICY org_scope ON capybara.memberships
            USING (capybara.rls_admits(org_id)) WITH CHECK (capybara.rls_admits(org_id))
        `.execute(admin);
        }
      });

      it("starts the API and administrative context with the restricted runtime login", async () => {
        const redis = await startTestRedis();
        try {
          const cfg = runConfig(
            { pg: runtimeUrl, redis: redis.url },
            {
              db: { url: runtimeUrl, rls: "enforce" },
              roles: ["api"],
              extensions: [],
            },
          );
          const cli = await openKernelCli(cfg, {
            logger: createLogger("error", { write: () => {} }),
            modules: [AccountsModule],
            redis: false,
          });
          try {
            const account = await cli.get(AccountsService).createLocal({
              login: "role-smoke",
              displayName: "Role smoke",
              password: "role fixture password",
            });
            expect(account.id).toBeTruthy();
          } finally {
            await cli.close();
          }
          const kernel = await buildKernelWithConfig(cfg);
          try {
            await kernel.start();
            const query = sql`SELECT current_user AS role`;
            expect((await query.execute(kernel.app.get(KernelDb).db)).rows).toEqual([
              { role: "capybara_runtime" },
            ]);
          } finally {
            await kernel.close();
          }
        } finally {
          await redis.stop();
        }
      });
    }

    it("grants runtime DML, sequence usage and routine execution on future core objects", async () => {
      await sql`CREATE TABLE capybara.future (id serial PRIMARY KEY, title text);
      CREATE FUNCTION capybara.future_value() RETURNS integer LANGUAGE sql AS 'SELECT 7'`.execute(
        owner,
      );
      await sql`INSERT INTO capybara.future (title) VALUES ('test'); UPDATE capybara.future SET title = 'changed'`.execute(
        runtime,
      );
      expect(
        (
          await sql`SELECT id, title, capybara.future_value() AS value FROM capybara.future`.execute(
            runtime,
          )
        ).rows,
      ).toEqual([{ id: 1, title: "changed", value: 7 }]);
      await sql`DELETE FROM capybara.future`.execute(runtime);
    });

    it("denies runtime DDL, migration journal writes and plugin table access", async () => {
      for (const statement of [
        "CREATE TABLE capybara.forbidden (x int)",
        "CREATE TABLE public.forbidden (x int)",
        "CREATE TEMP TABLE forbidden (x int)",
        "CREATE SCHEMA forbidden",
        "ALTER TABLE capybara.orgs ADD COLUMN forbidden int",
        "DELETE FROM capybara._migrations",
        "TRUNCATE capybara._migrations",
        "UPDATE capybara._migrations SET checksum = 'invalid'",
        "UPDATE capybara.database_mode SET mode = 'split'",
        "DELETE FROM capybara.database_mode",
        "INSERT INTO capybara.database_mode (singleton, mode) VALUES (true, 'split')",
        "SELECT * FROM plugin_legacy.items",
      ]) {
        await expect(sql.raw(statement).execute(runtime)).rejects.toThrow(
          /permission denied|must be owner/,
        );
      }
      expect(
        (
          await sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`.execute(
            runtime,
          )
        ).rows,
      ).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      expect((await sql`SELECT mode FROM capybara.database_mode`.execute(runtime)).rows).toEqual([
        { mode: "single" },
      ]);
    });

    if (provisioned) {
      it("creates the provisioner with restricted attributes, grantable CONNECT, CREATE and SET on temp_file_limit, and no kernel access", async () => {
        expect(
          (
            await sql`SELECT rolcanlogin, rolcreaterole, rolsuper, rolcreatedb, rolreplication,
          rolbypassrls, rolinherit, rolconnlimit,
          has_database_privilege(oid, current_database(), 'CONNECT') AS connect,
          has_database_privilege(oid, current_database(), 'CREATE') AS create,
          has_database_privilege(oid, current_database(), 'TEMPORARY') AS temporary,
          has_database_privilege(oid, current_database(), 'CONNECT WITH GRANT OPTION')
            AS connect_grantable,
          has_parameter_privilege(oid, 'temp_file_limit', 'SET') AS temp_file_limit,
          has_schema_privilege(oid, 'capybara', 'USAGE') AS kernel_usage,
          EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid) AS member,
          (SELECT setconfig FROM pg_db_role_setting WHERE setrole = r.oid AND setdatabase = 0)
            AS defaults
          FROM pg_roles r WHERE rolname = 'capybara_provisioner'`.execute(admin)
          ).rows,
        ).toEqual([
          {
            rolcanlogin: true,
            rolcreaterole: true,
            rolsuper: false,
            rolcreatedb: false,
            rolreplication: false,
            rolbypassrls: false,
            rolinherit: false,
            rolconnlimit: 16,
            connect: true,
            create: true,
            temporary: false,
            connect_grantable: true,
            temp_file_limit: true,
            kernel_usage: false,
            member: false,
            defaults: ["search_path=pg_catalog, pg_temp"],
          },
        ]);
        const provisioner = createDb(identity(pg.url, "capybara_provisioner"), 1);
        try {
          await expect(sql`SELECT * FROM capybara.orgs`.execute(provisioner)).rejects.toThrow(
            "permission denied",
          );
          await sql`CREATE SCHEMA plugin_provisioner_probe; DROP SCHEMA plugin_provisioner_probe`.execute(
            provisioner,
          );
          // PG16 CREATEROLE reaches only roles the provisioner administers
          for (const statement of [
            "ALTER ROLE capybara_runtime CONNECTION LIMIT 1",
            "ALTER ROLE capybara_owner PASSWORD 'stolen'",
            "GRANT capybara_runtime TO capybara_provisioner",
            "GRANT pg_read_all_data TO capybara_provisioner",
            "CREATE ROLE provisioner_probe SUPERUSER",
            "CREATE ROLE provisioner_probe BYPASSRLS",
            "CREATE ROLE provisioner_probe REPLICATION",
          ]) {
            await expect(sql.raw(statement).execute(provisioner)).rejects.toThrow(
              /permission denied|must have|only roles with/,
            );
          }
        } finally {
          await provisioner.destroy();
        }
      });

      it("refuses a provisioner with widened attributes, foreign memberships or foreign objects", async () => {
        await sql`ALTER ROLE capybara_provisioner INHERIT`.execute(admin);
        try {
          await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
            "Unexpected attributes for capybara_provisioner",
          );
        } finally {
          await sql`ALTER ROLE capybara_provisioner NOINHERIT`.execute(admin);
        }
        await sql`ALTER ROLE capybara_provisioner CONNECTION LIMIT -1`.execute(admin);
        try {
          await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
            "capybara_provisioner has connection limit -1 (rolconnlimit), expected 1 to 16 (capybara.bootstrap_provisioner_connection_limit)",
          );
        } finally {
          await sql`ALTER ROLE capybara_provisioner CONNECTION LIMIT 16`.execute(admin);
        }
        await sql`GRANT pg_read_all_data TO capybara_provisioner`.execute(admin);
        try {
          await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
            "Unexpected memberships for capybara_provisioner: pg_read_all_data",
          );
        } finally {
          await sql`REVOKE pg_read_all_data FROM capybara_provisioner`.execute(admin);
        }
        await sql`CREATE ROLE provisioner_member NOLOGIN; GRANT capybara_provisioner TO provisioner_member`.execute(
          admin,
        );
        try {
          await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
            "Unexpected members of capybara_provisioner: provisioner_member",
          );
        } finally {
          await sql`DROP ROLE provisioner_member`.execute(admin);
        }
        await sql`CREATE TABLE plugin_legacy.provisioner_owned (id int);
      ALTER TABLE plugin_legacy.provisioner_owned OWNER TO capybara_provisioner`.execute(admin);
        try {
          await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
            "Unexpected objects owned by capybara_provisioner: table plugin_legacy.provisioner_owned",
          );
        } finally {
          await sql`DROP TABLE plugin_legacy.provisioner_owned`.execute(admin);
        }
        // memberships only in restricted, marked dedicated extension logins
        const login = `cap_ext_${"0".repeat(40)}`;
        await sql`CREATE ROLE ${sql.id(login)} NOLOGIN;
      GRANT ${sql.id(login)} TO capybara_provisioner WITH INHERIT FALSE`.execute(admin);
        try {
          await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
            `Unexpected memberships for capybara_provisioner: ${login}`,
          );
          await sql`COMMENT ON ROLE ${sql.id(login)} IS 'Capybara extension login for fixture/db-probe';
        ALTER ROLE ${sql.id(login)} CREATEDB`.execute(admin);
          await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
            `Unexpected memberships for capybara_provisioner: ${login}`,
          );
          await sql`ALTER ROLE ${sql.id(login)} NOCREATEDB`.execute(admin);
          await configure(admin, legacyRole, provisioned);
        } finally {
          await sql`DROP ROLE ${sql.id(login)}`.execute(admin);
        }
        // nothing owned in another database
        const sibling = await createFreshDatabase(pg.url);
        const other = createDb(sibling.url, 1);
        try {
          await sql`CREATE TABLE provisioner_elsewhere (id int);
        ALTER TABLE provisioner_elsewhere OWNER TO capybara_provisioner`.execute(other);
          await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
            /Unexpected objects owned by capybara_provisioner: objects in database /,
          );
          await sql`DROP TABLE provisioner_elsewhere`.execute(other);
        } finally {
          await other.destroy();
          await sibling.drop();
        }
        await configure(admin, legacyRole, provisioned);
      });
    }

    it("revokes PUBLIC's CONNECT, so only the explicitly granted logins reach the database", async () => {
      const { rows } = await sql<{ grantee: string }>`
      SELECT CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END AS grantee
      FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) acl
      WHERE d.datname = current_database() AND acl.privilege_type = 'CONNECT'
    `.execute(admin);
      expect(rows.map((row) => row.grantee)).not.toContain("PUBLIC");
      expect(rows.map((row) => row.grantee)).toEqual(
        expect.arrayContaining([
          "capybara_owner",
          "capybara_runtime",
          ...(provisioned ? ["capybara_provisioner"] : []),
          legacyRole,
        ]),
      );
      await sql`CREATE ROLE connect_probe LOGIN PASSWORD ${sql.lit(password)}`.execute(admin);
      const probe = createDb(identity(pg.url, "connect_probe"), 1);
      try {
        await expect(sql`SELECT 1`.execute(probe)).rejects.toThrow(
          "permission denied for database",
        );
        // a rerun takes a CONNECT granted back to PUBLIC away again
        const { rows: database } = await sql<{
          name: string;
        }>`SELECT current_database() AS name`.execute(admin);
        await sql`GRANT CONNECT ON DATABASE ${sql.id(database[0]?.name as string)} TO PUBLIC`.execute(
          admin,
        );
        await configure(admin, legacyRole, provisioned);
        await expect(sql`SELECT 1`.execute(probe)).rejects.toThrow(
          "permission denied for database",
        );
      } finally {
        await probe.destroy();
        await sql`DROP ROLE connect_probe`.execute(admin);
      }
    });

    it("preserves existing core and plugin data", async () => {
      if (populated)
        expect(
          (await sql`SELECT id FROM capybara.orgs WHERE id = 'old'`.execute(runtime)).rows,
        ).toEqual([{ id: "old" }]);
      expect((await sql`SELECT id, fallback FROM plugin_legacy.items`.execute(admin)).rows).toEqual(
        [{ id: 1, fallback: [1, 2, 3] }],
      );
      if (populated && vector)
        expect(
          (
            await sql`SELECT indexed <=> '[1,2,3]' AS distance FROM plugin_legacy.items`.execute(
              admin,
            )
          ).rows,
        ).toEqual([{ distance: 0 }]);
    });

    // Dedicated extension logins exist only in split mode, which needs PostgreSQL 16.
    (provisioned ? it : it.skip)(
      "lets a dedicated extension login use its own schema and store embeddings",
      async () => {
        const name = "db-future";
        const {
          rows: [current],
        } = await sql<{ database: string }>`SELECT current_database() AS database`.execute(admin);
        if (!current) throw new Error("No fixture database");
        const login = extensionLoginName(current.database, name);
        const secret = `${password}-${name}`;
        const loginUrl = extensionConnectionUrl(runtimeUrl, login, secret);
        // the non-superuser provisioner creates the login, its schema and handoff
        const provisioner = new postgres.Client({
          connectionString: identity(pg.url, "capybara_provisioner"),
        });
        try {
          await provisioner.connect();
          await provisionExtensionLogin(provisioner, {
            name,
            password: secret,
            limits: config({ url: runtimeUrl }).db,
            relayLogin: "capybara_runtime",
          });
        } finally {
          await provisioner.end();
        }
        const extension = createDb(loginUrl, 1);
        try {
          for (const statement of [
            "SELECT * FROM capybara.orgs",
            "SELECT capybara.rls_admits('old')",
            "SELECT nextval('capybara.org_tool_policy_row_revision_seq')",
            "SELECT * FROM capybara._migrations",
            "CREATE SCHEMA plugin_other",
          ]) {
            await expect(sql.raw(statement).execute(extension)).rejects.toThrow(
              "permission denied",
            );
          }
          expect((await sql`SHOW search_path`.execute(extension)).rows).toEqual([
            { search_path: "public" },
          ]);
          expect((await sql`SHOW search_path`.execute(runtime)).rows).toEqual([
            { search_path: "capybara, public" },
          ]);
          await expect(
            sql`CREATE TABLE public.forbidden (x int)`.execute(extension),
          ).rejects.toThrow("permission denied");
          await sql`CREATE TABLE plugin_db_future.embeddings (embedding real[]);
        INSERT INTO plugin_db_future.embeddings VALUES (ARRAY[1, 2, 3]::real[])`.execute(extension);
          expect(
            (await sql`SELECT embedding FROM plugin_db_future.embeddings`.execute(extension)).rows,
          ).toEqual([{ embedding: [1, 2, 3] }]);
          if (vector) {
            await sql`ALTER TABLE plugin_db_future.embeddings ADD COLUMN indexed public.vector(3);
          UPDATE plugin_db_future.embeddings SET indexed = '[1,2,3]'`.execute(extension);
            expect(
              (
                await sql`SELECT indexed <=> '[1,2,3]' AS distance FROM plugin_db_future.embeddings`.execute(
                  extension,
                )
              ).rows,
            ).toEqual([{ distance: 0 }]);
          }
        } finally {
          await extension.destroy();
          // the provisioner removes what it provisioned (its CONNECT grant included)
          const cleanup = new postgres.Client({
            connectionString: identity(pg.url, "capybara_provisioner"),
          });
          try {
            await cleanup.connect();
            await purgeExtensionLogin(cleanup, { name });
          } finally {
            await cleanup.end();
          }
        }
      },
    );

    it("rejects unsupported independently owned objects in capybara", async () => {
      await sql`CREATE TYPE capybara.unexpected_status AS ENUM ('new');
      CREATE DOMAIN capybara.unexpected_domain AS integer;
      CREATE COLLATION capybara.unexpected_collation FROM pg_catalog."C"`.execute(admin);
      try {
        await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
          /capybara\.unexpected_collation.*capybara\.unexpected_domain.*capybara\.unexpected_status/,
        );
      } finally {
        await sql`DROP TYPE capybara.unexpected_status;
        DROP DOMAIN capybara.unexpected_domain;
        DROP COLLATION capybara.unexpected_collation`.execute(admin);
      }
    });

    it("rejects core relations and routines owned by an unexpected login", async () => {
      await sql`CREATE ROLE foreign_owner NOLOGIN;
      CREATE TABLE capybara.foreign_table (id int);
      CREATE SEQUENCE capybara.foreign_sequence;
      CREATE FUNCTION capybara.foreign_value() RETURNS integer LANGUAGE sql AS 'SELECT 7';
      ALTER TABLE capybara.foreign_table OWNER TO foreign_owner;
      ALTER SEQUENCE capybara.foreign_sequence OWNER TO foreign_owner;
      ALTER FUNCTION capybara.foreign_value() OWNER TO foreign_owner`.execute(admin);
      try {
        await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
          /capybara\.foreign_sequence.*foreign_owner.*capybara\.foreign_table.*foreign_owner.*capybara\.foreign_value.*foreign_owner/,
        );
      } finally {
        await sql`DROP TABLE capybara.foreign_table;
        DROP SEQUENCE capybara.foreign_sequence;
        DROP FUNCTION capybara.foreign_value();
        DROP ROLE foreign_owner`.execute(admin);
      }
    });

    it("rejects non-extension objects and effective non-vector privileges in public", async () => {
      await sql`CREATE TABLE public.operator_table (id integer)`.execute(admin);
      await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
        "public.operator_table",
      );
      await sql`DROP TABLE public.operator_table;
      CREATE TABLE public.column_grant_table (id integer);
      ALTER EXTENSION plpgsql ADD TABLE public.column_grant_table;
      GRANT SELECT (id) ON public.column_grant_table TO PUBLIC`.execute(admin);
      await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(
        "public.column_grant_table",
      );
      await sql`ALTER EXTENSION plpgsql DROP TABLE public.column_grant_table;
      DROP TABLE public.column_grant_table;
      CREATE EXTENSION pgcrypto SCHEMA public`.execute(admin);
      await expect(configure(admin, legacyRole, provisioned)).rejects.toThrow(/public\.digest/);
    });
  },
);

describe("split roles on postgres:15", () => {
  let pg: Awaited<ReturnType<typeof startPostgresContainer>>;
  let redis: Awaited<ReturnType<typeof startTestRedis>>;
  let admin: Database;
  const config = (db: object) =>
    KernelConfigSchema.parse({
      db,
      redis: { url: "redis://unused" },
      masterKey: Buffer.alloc(32, 5).toString("base64"),
    });

  beforeAll(async () => {
    [pg, redis] = await Promise.all([
      startPostgresContainer({ image: "postgres:15" }),
      startTestRedis(),
    ]);
    admin = createDb(pg.url, 1);
  });

  afterAll(async () => {
    await admin?.destroy();
    await Promise.all([redis?.stop(), pg?.stop()]);
  });

  it("prepares owner and runtime without a provisioner, and the kernel refuses split mode", async () => {
    const legacyRole = decodeURIComponent(new URL(pg.url).username);
    const roles = async () =>
      (
        await sql<{ rolname: string }>`SELECT rolname FROM pg_roles
          WHERE rolname IN ('capybara_owner', 'capybara_runtime', 'capybara_extensions', 'capybara_provisioner')
          ORDER BY rolname`.execute(admin)
      ).rows.map((row) => row.rolname);
    await expect(configure(admin, legacyRole, true)).rejects.toThrow(
      /^capybara_provisioner and split extension logins need PostgreSQL 16 or newer \(server is 15\./,
    );
    expect(await roles()).toEqual([]);
    await configure(admin, legacyRole, false);
    // the shared extension login is gone: extensions get dedicated logins in split mode only
    expect(await roles()).toEqual(["capybara_owner", "capybara_runtime"]);

    const runtimeUrl = identity(pg.url, "capybara_runtime");
    const ownerUrl = identity(pg.url, "capybara_owner");
    {
      const split = config({ url: runtimeUrl, mode: "split" });
      const refusal =
        /^Split database roles need PostgreSQL 16 or newer \(server is 15\..*\); upgrade PostgreSQL or set db\.mode to single to run with one login$/;
      await expect(migrateAll(config({ ...split.db, migrationUrl: ownerUrl }))).rejects.toThrow(
        refusal,
      );
      await expect(prepareKernelDatabase(split.db)).rejects.toThrow(refusal);
      await expect(
        openKernelCli(split, {
          logger: createLogger("error", { write: () => {} }),
          modules: [],
          redis: false,
        }),
      ).rejects.toThrow(refusal);
      // refused before anything was migrated
      expect(
        (await sql`SELECT count(*)::int AS applied FROM capybara._migrations`.execute(admin)).rows,
      ).toEqual([{ applied: 0 }]);
    }

    // one login for extensions, with the owner and runtime logins
    await migrateAll(config({ url: runtimeUrl, migrationUrl: ownerUrl }));
    const kernel = await buildKernelWithConfig(
      runConfig(
        { pg: runtimeUrl, redis: redis.url },
        { db: { url: runtimeUrl, rls: "enforce" }, roles: ["api"], extensions: [] },
      ),
    );
    try {
      await kernel.start();
      expect(kernel.port).toBeGreaterThan(0);
    } finally {
      await kernel.close();
    }
  });
});
