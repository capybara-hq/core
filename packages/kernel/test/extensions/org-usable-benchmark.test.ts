import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { CompiledQuery, sql } from "kysely";
import { expect, it } from "vitest";
import { EXTENSION_ORG_COUNT_PAGE_SIZE } from "../../src/admin/extensions.schemas.js";
import { initializeCatalogDependencyEdges } from "../../src/catalog/dependency-edges.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  enabledExtensionsQuery,
  extensionOrgCountsQuery,
  isExtensionEnabled,
} from "../../src/extensions/enabled.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { accountsFor } from "../helpers/identity.js";
import { PW, runConfig, session, startKernel } from "../helpers/runs.js";

// This benchmark prints plans and timings for review. The normal suite checks shape and results.
it.runIf(process.env.CAPYBARA_BENCH_ORG_USABLE === "1")("measures extension intent", async () => {
  const [pg, redis, fixtureDir] = await Promise.all([
    startTestPostgres(),
    startTestRedis(),
    mkdtemp(join(tmpdir(), "capybara-org-counts-")),
  ]);
  const db = createDb(pg.url, 1);
  let kernel: Awaited<ReturnType<typeof startKernel>> | undefined;
  try {
    await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
    await sql`
      INSERT INTO capybara.orgs (id, slug, name)
      SELECT 'bench-org-' || n, 'bench-org-' || n, 'Bench Org ' || n
      FROM generate_series(1, 1000) AS n;
      INSERT INTO capybara.catalog_items
        (id, name, publisher, description, latest_version, platform_synced_version, scope)
      SELECT gen_random_uuid(), 'bench-plugin-' || n, 'Benchmark', '', '1.0.0', '1.0.0',
        CASE WHEN n % 5 = 0 THEN 'optional' WHEN n % 5 = 1 THEN 'named' ELSE 'all' END
      FROM generate_series(1, 500) AS n;
      INSERT INTO capybara.catalog_item_versions
        (item_id, version, manifest, source, source_ref, files, size)
      SELECT item.id, '1.0.0',
        CASE WHEN n > 5 AND n % 5 = 2 THEN
          jsonb_build_object('dependencies', jsonb_build_array(jsonb_build_object(
            'name', 'bench-plugin-' || (n - 2), 'version', '^1.0.0'
          ))) ELSE '{}'::jsonb END,
        'file', 'benchmark', '[]', 1
      FROM generate_series(1, 500) AS n
      JOIN capybara.catalog_items AS item ON item.name = 'bench-plugin-' || n;
      INSERT INTO capybara.extension_catalog_sources (plugin, item_id)
        SELECT name, id FROM capybara.catalog_items WHERE name LIKE 'bench-plugin-%';
      INSERT INTO capybara.catalog_item_scope_orgs (item_id, org_id)
        SELECT item.id, 'bench-org-' || n FROM generate_series(1, 100, 2) AS n
        CROSS JOIN capybara.catalog_items AS item WHERE item.scope = 'named';
      INSERT INTO capybara.catalog_item_org_switches (item_id, org_id, enabled)
        SELECT item.id, 'bench-org-' || n, item.scope = 'optional'
        FROM generate_series(1, 1000, 10) AS n
        CROSS JOIN capybara.catalog_items AS item WHERE item.scope <> 'named';
      INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
        SELECT 'extension', 'bench-plugin-' || n, 'bench-org-1', false
        FROM generate_series(3, 500, 10) AS n;
    `.execute(db);
    await db.transaction().execute((trx) => initializeCatalogDependencyEdges(kernelDb(trx)));
    await sql`ANALYZE`.execute(db);
    const names = Array.from(
      { length: EXTENSION_ORG_COUNT_PAGE_SIZE },
      (_, index) => `bench-plugin-${index + 1}`,
    );
    const configFixture = fileURLToPath(
      new URL("../fixtures/plugins/orgcfg/index.ts", import.meta.url),
    );
    const extensions = await Promise.all(
      names.map(async (name) => {
        const path = join(fixtureDir, `${name}.ts`);
        await writeFile(
          path,
          `import base from ${JSON.stringify(configFixture)};
export default { ...base, name: ${JSON.stringify(name)} };
`,
        );
        return path;
      }),
    );
    kernel = await startKernel(
      runConfig(
        { pg: pg.url, redis: redis.url },
        { extensions, roles: ["api"], extensionHost: { dir: join(fixtureDir, "cache") } },
      ),
    );
    await accountsFor(kernelDb(db)).createLocal({
      login: "bench-admin",
      displayName: "Benchmark Admin",
      password: PW,
      superAdmin: true,
    });
    const request = await session(kernel, "bench-admin");
    const endpoint = `/api/v1/admin/extensions/counts/orgs?names=${names.join(",")}`;
    const getCounts = async () => {
      const start = performance.now();
      const response = await request({ method: "GET", url: endpoint });
      const body = response.json<{
        counts: { enabledOrgs: number; orgsNeedingConfig: number }[];
      }>();
      const duration = performance.now() - start;
      expect(response.statusCode, response.body).toBe(200);
      expect(body.counts).toHaveLength(names.length);
      expect(body.counts.every((count) => count.orgsNeedingConfig === count.enabledOrgs)).toBe(
        true,
      );
      expect(body.counts.some((count) => count.orgsNeedingConfig > 0)).toBe(true);
      return duration;
    };
    await db.connection().execute(async (conn) => {
      const typed = kernelDb(conn);
      await sql`SET jit = off`.execute(conn);
      const explain = async (query: CompiledQuery) => {
        const plan = await conn.executeQuery<{ "QUERY PLAN": string }>(
          CompiledQuery.raw(`EXPLAIN (ANALYZE, BUFFERS) ${query.sql}`, [...query.parameters]),
        );
        console.log(plan.rows.map((row) => row["QUERY PLAN"]).join("\n"));
      };
      const pointTimings: number[] = [];
      for (let i = 0; i < 1200; i++) {
        const org = `bench-org-${1 + ((i * 17) % 1000)}`;
        const plugin = `bench-plugin-${1 + ((i * 31) % 500)}`;
        const start = performance.now();
        await isExtensionEnabled(typed, org, plugin);
        if (i >= 200) pointTimings.push(performance.now() - start);
      }
      pointTimings.sort((a, b) => a - b);
      console.log({ pointP95Ms: pointTimings[949], pointP99Ms: pointTimings[989] });
      await explain(enabledExtensionsQuery(typed, "bench-org-4", "bench-plugin-10").compile());

      const counts = extensionOrgCountsQuery(typed, names);
      for (const catalog of [500, EXTENSION_ORG_COUNT_PAGE_SIZE]) {
        if (catalog !== 500) {
          await sql`DELETE FROM capybara.catalog_items
            WHERE name LIKE 'bench-plugin-%' AND NOT (name = ANY(${names}::text[]))`.execute(conn);
          await sql`ANALYZE`.execute(conn);
        }
        await counts.execute();
        const times: number[] = [];
        for (let run = 0; run < 7; run++) {
          const start = performance.now();
          await counts.execute();
          times.push(performance.now() - start);
        }
        times.sort((a, b) => a - b);
        console.log({ orgs: 1000, catalog, requestedNames: names.length, medianMs: times[3] });
        await explain(counts.compile());
        await getCounts();
        const httpTimes: number[] = [];
        for (let run = 0; run < 7; run++) httpTimes.push(await getCounts());
        httpTimes.sort((a, b) => a - b);
        console.log({
          orgs: 1000,
          catalog,
          requestedNames: names.length,
          httpMedianMs: httpTimes[3],
        });
      }
    });
  } finally {
    await kernel?.close();
    await db.destroy();
    await Promise.all([pg.stop(), redis.stop(), rm(fixtureDir, { recursive: true, force: true })]);
  }
});
