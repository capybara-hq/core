import { readFile } from "node:fs/promises";
import { startPostgresContainer, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { createDb } from "../../src/db/pool.js";
import { AccountsModule, AccountsService } from "../../src/identity/accounts.js";
import { openKernelCli } from "../../src/infra/cli/kernel-cli.module.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { migrateAll, prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { runConfig, startKernel } from "../helpers/runs.js";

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

function configure(admin: Database) {
  return admin.transaction().execute(async (tx) => {
    await sql`select set_config('capybara.bootstrap_owner_password', ${password}, true),
      set_config('capybara.bootstrap_runtime_password', ${password}, true),
      set_config('capybara.bootstrap_extensions_password', ${password}, true)`.execute(tx);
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
  const config = (db: object) =>
    KernelConfigSchema.parse({
      db,
      redis: { url: "redis://unused" },
      masterKey: Buffer.alloc(32, 5).toString("base64"),
    });

  beforeAll(async () => {
    pg = await startPostgresContainer({ image });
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

    await configure(admin);
    if (populated) {
      await sql`GRANT CREATE ON SCHEMA capybara, public TO capybara_runtime;
        GRANT TRUNCATE ON capybara._migrations TO capybara_runtime;
        GRANT UPDATE (checksum) ON capybara._migrations TO capybara_runtime`.execute(admin);
    } else {
      await expect(
        prepareKernelDatabase(config({ url: runtimeUrl, extensionsUrl }).db),
      ).rejects.toThrow(/0001/);
    }
    await configure(admin);
    await migrateAll(config({ url: runtimeUrl, migrationUrl: ownerUrl, extensionsUrl }));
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
    await expect(
      prepareKernelDatabase(config({ url: runtimeUrl, extensionsUrl }).db),
    ).resolves.toBeUndefined();
    await expect(
      prepareKernelDatabase(config({ url: runtimeUrl, migrationUrl: ownerUrl, extensionsUrl }).db),
    ).rejects.toThrow("only be set for capybara migrate");
  });

  if (!populated && !vector) {
    it("starts the API and administrative context with the restricted runtime login", async () => {
      const redis = await startTestRedis();
      try {
        const cfg = runConfig(
          { pg: runtimeUrl, redis: redis.url },
          {
            db: { url: runtimeUrl, extensionsUrl },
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
        const kernel = await startKernel(cfg);
        try {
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
    await expect(sql`SELECT * FROM capybara.orgs`.execute(extension)).rejects.toThrow(
      "permission denied",
    );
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

  it("rejects non-extension objects and effective non-vector privileges in public", async () => {
    await sql`CREATE TABLE public.operator_table (id integer)`.execute(admin);
    await expect(configure(admin)).rejects.toThrow("public.operator_table");
    await sql`DROP TABLE public.operator_table;
      CREATE TABLE public.column_grant_table (id integer);
      ALTER EXTENSION plpgsql ADD TABLE public.column_grant_table;
      GRANT SELECT (id) ON public.column_grant_table TO PUBLIC`.execute(admin);
    await expect(configure(admin)).rejects.toThrow("public.column_grant_table");
    await sql`ALTER EXTENSION plpgsql DROP TABLE public.column_grant_table;
      DROP TABLE public.column_grant_table;
      CREATE EXTENSION pgcrypto SCHEMA public`.execute(admin);
    await expect(configure(admin)).rejects.toThrow(/public\.digest/);
  });
});
