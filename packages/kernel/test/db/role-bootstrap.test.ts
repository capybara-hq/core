import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFreshDatabase, startPostgresContainer, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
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

function configure(admin: Database, legacyRole: string) {
  return admin.transaction().execute(async (tx) => {
    await sql`select set_config('capybara.bootstrap_owner_password', ${password}, true),
      set_config('capybara.bootstrap_runtime_password', ${password}, true),
      set_config('capybara.bootstrap_extensions_password', ${password}, true),
      set_config('capybara.bootstrap_legacy_role', ${legacyRole}, true)`.execute(tx);
    await sql.raw(bootstrap).execute(tx);
  });
}

describe.each([
  { image: "postgres:15", populated: false, vector: false },
  { image: "postgres:15", populated: true, vector: false },
  { image: "pgvector/pgvector:pg17", populated: false, vector: true },
  { image: "pgvector/pgvector:pg17", populated: true, vector: true },
])("database roles on $image (populated: $populated)", ({ image, populated, vector }) => {
  let pg: Awaited<ReturnType<typeof startPostgresContainer>>;
  let admin: Database;
  let owner: Database;
  let runtime: Database;
  let extension: Database;
  let ownerUrl: string;
  let runtimeUrl: string;
  let extensionsUrl: string;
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
    extensionsUrl = identity(pg.url, "capybara_extensions");
    admin = createDb(pg.url, 2);
    owner = createDb(ownerUrl, 2);
    runtime = createDb(runtimeUrl, 2);
    extension = createDb(extensionsUrl, 2);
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

    await configure(admin, legacyRole);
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
    await configure(admin, legacyRole);
    await expect(migrateAll(config({ url: pg.url }))).rejects.toThrow("CAPYBARA_DB__MIGRATION_URL");
    await migrateAll(config({ url: runtimeUrl, migrationUrl: ownerUrl }));
  });

  afterAll(async () => {
    await Promise.all([
      admin?.destroy(),
      owner?.destroy(),
      runtime?.destroy(),
      extension?.destroy(),
    ]);
    await pg?.stop();
  });

  it("checks readiness with the runtime login and rejects owner configuration in a serving process", async () => {
    const extensionCredentialsDir = await mkdtemp(join(tmpdir(), "capybara-role-bootstrap-"));
    try {
      await expect(
        prepareKernelDatabase(
          config({ url: runtimeUrl, extensionsUrl, extensionCredentialsDir }).db,
        ),
      ).resolves.toBeUndefined();
    } finally {
      await rm(extensionCredentialsDir, { recursive: true, force: true });
    }
    await expect(
      prepareKernelDatabase(config({ url: runtimeUrl, migrationUrl: ownerUrl }).db),
    ).rejects.toThrow("only be set for capybara migrate");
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

      await sql`ALTER SCHEMA capybara OWNER TO capybara_extensions`.execute(admin);
      try {
        expect(await rlsEnforceProblem(runtime, "capybara_owner")).toMatch(
          /unexpected owner capybara_extensions/,
        );
      } finally {
        await sql`ALTER SCHEMA capybara OWNER TO capybara_owner`.execute(admin);
      }

      const redis = await startTestRedis();
      await sql`ALTER TABLE capybara.memberships NO FORCE ROW LEVEL SECURITY`.execute(owner);
      try {
        const kernel = await buildKernelWithConfig(
          runConfig(
            { pg: runtimeUrl, redis: redis.url },
            {
              db: { url: runtimeUrl, extensionsUrl, rls: "enforce" },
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
  });

  it("preserves existing core and plugin data", async () => {
    if (populated)
      expect(
        (await sql`SELECT id FROM capybara.orgs WHERE id = 'old'`.execute(runtime)).rows,
      ).toEqual([{ id: "old" }]);
    expect((await sql`SELECT id, fallback FROM plugin_legacy.items`.execute(admin)).rows).toEqual([
      { id: 1, fallback: [1, 2, 3] },
    ]);
    if (populated && vector)
      expect(
        (
          await sql`SELECT indexed <=> '[1,2,3]' AS distance FROM plugin_legacy.items`.execute(
            admin,
          )
        ).rows,
      ).toEqual([{ distance: 0 }]);
  });

  it("lets the extension login create its own schema and store embeddings", async () => {
    for (const statement of [
      "SELECT * FROM capybara.orgs",
      "SELECT capybara.rls_admits('old')",
      "SELECT nextval('capybara.org_tool_policy_row_revision_seq')",
      "SELECT * FROM capybara._migrations",
    ]) {
      await expect(sql.raw(statement).execute(extension)).rejects.toThrow("permission denied");
    }
    expect((await sql`SHOW search_path`.execute(extension)).rows).toEqual([
      { search_path: "public" },
    ]);
    expect((await sql`SHOW search_path`.execute(runtime)).rows).toEqual([
      { search_path: "capybara, public" },
    ]);
    await expect(sql`CREATE TABLE public.forbidden (x int)`.execute(extension)).rejects.toThrow(
      "permission denied",
    );
    await sql`CREATE SCHEMA plugin_future;
      CREATE TABLE plugin_future.embeddings (embedding real[]);
      INSERT INTO plugin_future.embeddings VALUES (ARRAY[1, 2, 3]::real[])`.execute(extension);
    expect(
      (await sql`SELECT embedding FROM plugin_future.embeddings`.execute(extension)).rows,
    ).toEqual([{ embedding: [1, 2, 3] }]);
    if (vector) {
      await sql`ALTER TABLE plugin_future.embeddings ADD COLUMN indexed public.vector(3);
        UPDATE plugin_future.embeddings SET indexed = '[1,2,3]'`.execute(extension);
      expect(
        (
          await sql`SELECT indexed <=> '[1,2,3]' AS distance FROM plugin_future.embeddings`.execute(
            extension,
          )
        ).rows,
      ).toEqual([{ distance: 0 }]);
    }
  });

  it("rejects unsupported independently owned objects in capybara", async () => {
    await sql`CREATE TYPE capybara.unexpected_status AS ENUM ('new');
      CREATE DOMAIN capybara.unexpected_domain AS integer;
      CREATE COLLATION capybara.unexpected_collation FROM pg_catalog."C"`.execute(admin);
    try {
      await expect(configure(admin, legacyRole)).rejects.toThrow(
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
      await expect(configure(admin, legacyRole)).rejects.toThrow(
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
    await expect(configure(admin, legacyRole)).rejects.toThrow("public.operator_table");
    await sql`DROP TABLE public.operator_table;
      CREATE TABLE public.column_grant_table (id integer);
      ALTER EXTENSION plpgsql ADD TABLE public.column_grant_table;
      GRANT SELECT (id) ON public.column_grant_table TO PUBLIC`.execute(admin);
    await expect(configure(admin, legacyRole)).rejects.toThrow("public.column_grant_table");
    await sql`ALTER EXTENSION plpgsql DROP TABLE public.column_grant_table;
      DROP TABLE public.column_grant_table;
      CREATE EXTENSION pgcrypto SCHEMA public`.execute(admin);
    await expect(configure(admin, legacyRole)).rejects.toThrow(/public\.digest/);
  });
});
