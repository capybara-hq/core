import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Kysely, sql } from "kysely";
import { EXTENSION_ORG_COUNT_PAGE_SIZE } from "../../src/admin/extensions.schemas.js";
import { initializeCatalogDependencyEdges } from "../../src/catalog/dependency-edges.js";
import { kernelDb } from "../../src/db/kernel-schema.js";

export const benchmarkNames = Array.from(
  { length: EXTENSION_ORG_COUNT_PAGE_SIZE },
  (_, index) => `bench-plugin-${index + 1}`,
);

export async function benchmarkExtensions(fixtureDir: string): Promise<string[]> {
  const names = benchmarkNames;
  const configFixture = fileURLToPath(
    new URL("../fixtures/plugins/orgcfg/index.ts", import.meta.url),
  );
  return Promise.all(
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
}

export async function seedOrgUsableBenchmark(db: Kysely<unknown>): Promise<void> {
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
}

export async function shrinkOrgUsableBenchmark(db: Kysely<unknown>): Promise<void> {
  await sql`DELETE FROM capybara.catalog_items
    WHERE name LIKE 'bench-plugin-%' AND NOT (name = ANY(${benchmarkNames}::text[]))`.execute(db);
  await sql`ANALYZE`.execute(db);
}
