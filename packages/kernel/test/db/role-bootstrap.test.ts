import { readFile } from "node:fs/promises";
import { startPostgresContainer, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { expect, it } from "vitest";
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

it.each([
  { image: "postgres:15", populated: false, vector: false },
  { image: "postgres:15", populated: true, vector: false },
  { image: "pgvector/pgvector:pg17", populated: false, vector: true },
  { image: "pgvector/pgvector:pg17", populated: true, vector: true },
])(
  "provisions database roles on $image (populated: $populated)",
  async ({ image, populated, vector }) => {
    const pg = await startPostgresContainer({ image });
    const admin = createDb(pg.url, 2);
    const runtimeUrl = identity(pg.url, "capybara_runtime");
    const ownerUrl = identity(pg.url, "capybara_owner");
    const extensionsUrl = identity(pg.url, "capybara_extensions");
    const runtime = createDb(runtimeUrl, 2);
    const owner = createDb(ownerUrl, 2);
    const extension = createDb(extensionsUrl, 2);
    const config = (db: object) =>
      KernelConfigSchema.parse({
        db,
        redis: { url: "redis://unused" },
        masterKey: Buffer.alloc(32, 5).toString("base64"),
      });
    const roles = config({ url: runtimeUrl, migrationUrl: ownerUrl, extensionsUrl });
    try {
      if (populated) {
        await migrateAll(config({ url: pg.url }));
        await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('old', 'old', 'Old')`.execute(
          admin,
        );
      }
      await sql`CREATE SCHEMA plugin_legacy; CREATE TABLE plugin_legacy.items (id integer);
      INSERT INTO plugin_legacy.items VALUES (1);
      GRANT USAGE ON SCHEMA plugin_legacy TO PUBLIC;
      GRANT SELECT ON plugin_legacy.items TO PUBLIC`.execute(admin);
      if (populated) {
        await sql`ALTER TABLE plugin_legacy.items ADD COLUMN fallback real[];
          UPDATE plugin_legacy.items SET fallback = ARRAY[1,2,3]::real[]`.execute(admin);
        if (vector)
          await sql`ALTER TABLE plugin_legacy.items ADD COLUMN indexed public.vector(3);
            UPDATE plugin_legacy.items SET indexed = '[1,2,3]'`.execute(admin);
      }

      await configure(admin);
      if (populated) {
        await sql`GRANT CREATE ON SCHEMA capybara, public TO capybara_runtime;
          GRANT TRUNCATE ON capybara._migrations TO capybara_runtime`.execute(admin);
      }
      await configure(admin);
      const runtimeConfig = config({ url: runtimeUrl, extensionsUrl });
      if (!populated) {
        await expect(prepareKernelDatabase(runtimeConfig.db)).rejects.toThrow(/0001/);
        await expect(sql`SELECT * FROM capybara.orgs`.execute(runtime)).rejects.toThrow();
      }
      await migrateAll(roles);
      await expect(prepareKernelDatabase(runtimeConfig.db)).resolves.toBeUndefined();
      await expect(prepareKernelDatabase(roles.db)).rejects.toThrow(
        "only be set for capybara migrate",
      );
      if (!populated && !vector) {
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
      }
      if (populated) {
        expect(
          (await sql`SELECT id FROM capybara.orgs WHERE id = 'old'`.execute(runtime)).rows,
        ).toEqual([{ id: "old" }]);
        expect((await sql`SELECT fallback FROM plugin_legacy.items`.execute(admin)).rows).toEqual([
          { fallback: [1, 2, 3] },
        ]);
        if (vector)
          expect(
            (
              await sql`SELECT indexed <=> '[1,2,3]' AS distance FROM plugin_legacy.items`.execute(
                admin,
              )
            ).rows,
          ).toEqual([{ distance: 0 }]);
      }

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
      for (const statement of [
        "CREATE TABLE capybara.forbidden (x int)",
        "CREATE TABLE public.forbidden (x int)",
        "CREATE TEMP TABLE forbidden (x int)",
        "CREATE SCHEMA forbidden",
        "ALTER TABLE capybara.future ADD COLUMN forbidden int",
        "DELETE FROM capybara._migrations",
        "TRUNCATE capybara._migrations",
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
      expect((await sql`SELECT id FROM plugin_legacy.items`.execute(admin)).rows).toEqual([
        { id: 1 },
      ]);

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
      // PostgreSQL's PUBLIC routine EXECUTE grant counts even without a direct grant.
      await expect(configure(admin)).rejects.toThrow(/public\.digest/);
    } finally {
      await Promise.all([admin.destroy(), runtime.destroy(), owner.destroy(), extension.destroy()]);
      await pg.stop();
    }
  },
);
