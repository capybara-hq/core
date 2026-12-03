import type { ConnectorTemplateFile, PluginManifest } from "@capybara-hq/plugin-sdk";
import { type Insertable, sql } from "kysely";
import type { CatalogDependencyEdgesTable, KernelSchemaDb } from "../db/kernel-schema.js";
import { satisfiesRange } from "./versions.js";

interface SelectedVersion {
  id: string;
  name: string;
  version: string;
  manifest: PluginManifest;
}

interface TemplateDependency {
  id: string;
  itemId: string;
  plugin: string;
  range: string;
}

type Edge = Insertable<CatalogDependencyEdgesTable>;

/** Resolve catalog SemVer once when the selected versions change. Missing edges are explicit. */
export function resolveCatalogEdges(
  versions: readonly SelectedVersion[],
  templates: readonly TemplateDependency[],
): Edge[] {
  const byName = new Map(versions.map((version) => [version.name, version]));
  const byId = new Map(versions.map((version) => [version.id, version]));
  const edges: Edge[] = [];
  const add = (source: SelectedVersion, name: string, range: string, templateId: string) => {
    const target = byName.get(name);
    const resolved = target !== undefined && satisfiesRange(target.version, range) ? target : null;
    edges.push({
      item_id: source.id,
      item_version: source.version,
      dependency_name: name,
      template_id: templateId,
      dependency_item_id: resolved?.id ?? null,
      dependency_version: resolved?.version ?? null,
    });
  };
  for (const source of versions) {
    for (const dependency of source.manifest.dependencies ?? []) {
      add(source, dependency.name, dependency.version, "");
    }
  }
  for (const template of templates) {
    const source = byId.get(template.itemId);
    if (
      source === undefined ||
      template.plugin === source.name ||
      !byName.has(template.plugin) ||
      source.manifest.dependencies?.some((dependency) => dependency.name === template.plugin)
    )
      continue;
    add(source, template.plugin, template.range, template.id);
  }
  return edges;
}

const initializedKey = "catalogDependencyEdgesInitialized";

async function lockCatalogDependencyEdges(db: KernelSchemaDb): Promise<void> {
  await sql`LOCK TABLE capybara.catalog_dependency_edges IN SHARE ROW EXCLUSIVE MODE`.execute(db);
}

/** Remove the retired source's edges and make incoming requirements unresolved. */
export async function retireCatalogDependencyEdges(
  db: KernelSchemaDb,
  itemId: string,
): Promise<void> {
  await lockCatalogDependencyEdges(db);
  await db.deleteFrom("catalog_dependency_edges").where("item_id", "=", itemId).execute();
  await db
    .updateTable("catalog_dependency_edges")
    .set({ dependency_item_id: null, dependency_version: null })
    .where("dependency_item_id", "=", itemId)
    .execute();
}

/** Complete the cutover once, including after an interruption before the projection committed. */
export async function initializeCatalogDependencyEdges(db: KernelSchemaDb): Promise<void> {
  const initialized = () =>
    db
      .selectFrom("deployment_settings")
      .select("key")
      .where("key", "=", initializedKey)
      .executeTakeFirst();
  if (await initialized()) return;
  await lockCatalogDependencyEdges(db);
  if (await initialized()) return;
  await writeCatalogDependencyEdges(db);
  await db
    .insertInto("deployment_settings")
    .values({ key: initializedKey, value: "true", updated_by: null })
    .execute();
}

/** Serialize publication in the caller's transaction without taking locks on other catalog items. */
export async function refreshCatalogDependencyEdges(db: KernelSchemaDb): Promise<void> {
  await lockCatalogDependencyEdges(db);
  await writeCatalogDependencyEdges(db);
}

async function writeCatalogDependencyEdges(db: KernelSchemaDb): Promise<void> {
  const versions = await db
    .selectFrom("catalog_items as item")
    .innerJoin("catalog_item_versions as version", (join) =>
      join
        .onRef("version.item_id", "=", "item.id")
        .on(
          "version.version",
          "=",
          sql<string>`coalesce(item.platform_synced_version, item.latest_version)`,
        ),
    )
    .select(["item.id", "item.name", "version.version", "version.manifest"])
    .where("item.deleted_at", "is", null)
    .execute();
  const templates = await db
    .selectFrom("platform_connector_templates")
    .select(["id", "catalog_item_id", "file"])
    .where("deleted_at", "is", null)
    .execute();
  const edges = resolveCatalogEdges(
    versions.map((version) => ({ ...version, manifest: version.manifest as PluginManifest })),
    templates.flatMap((row) => {
      const template = (row.file as ConnectorTemplateFile).template;
      if (template === undefined) return [];
      return [
        {
          id: row.id,
          itemId: row.catalog_item_id,
          plugin: template.plugin,
          range: template.pluginVersion ?? "*",
        },
      ];
    }),
  );
  await sql`
    WITH next_edges AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(edges)}::jsonb) AS edge(
        item_id uuid, item_version text, dependency_name text, template_id text,
        dependency_item_id uuid, dependency_version text
      )
    ), removed AS (
      DELETE FROM capybara.catalog_dependency_edges AS old
      WHERE NOT EXISTS (
        SELECT 1 FROM next_edges AS edge
        WHERE (edge.item_id, edge.dependency_name, edge.template_id)
          = (old.item_id, old.dependency_name, old.template_id)
      )
    )
    INSERT INTO capybara.catalog_dependency_edges AS old
      (item_id, item_version, dependency_name, template_id, dependency_item_id, dependency_version)
    SELECT item_id, item_version, dependency_name, template_id, dependency_item_id, dependency_version
    FROM next_edges
    ON CONFLICT (item_id, dependency_name, template_id) DO UPDATE
      SET item_version = excluded.item_version,
          dependency_item_id = excluded.dependency_item_id,
          dependency_version = excluded.dependency_version
    WHERE (old.item_version, old.dependency_item_id, old.dependency_version) IS DISTINCT FROM
          (excluded.item_version, excluded.dependency_item_id, excluded.dependency_version)
  `.execute(db);
}
