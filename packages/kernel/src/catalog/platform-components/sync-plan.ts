import { randomUUID } from "node:crypto";
import type { PluginManifest } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { packagePath } from "../../packages/tgz.js";
import { skillManifest } from "../../skills/package.js";
import type { PrefixedStorage } from "../../storage/storage.service.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import {
  type CatalogVersionFiles,
  readCatalogAgentTemplates,
  readCatalogFiles,
  readCatalogTemplates,
  readCatalogThemes,
  skillFilesDigest,
  skillOf,
  themeAssetsDigest,
} from "../catalog-content.js";
import { putCatalogFiles } from "../catalog-items.js";
import {
  type ConnectorTemplateStep,
  contentPrefix,
  type SkillStep,
  type SyncPlan,
  type SyncSource,
  type TemplateStep,
  type ThemeStep,
} from "./types.js";

/** Reads the stored version of a live catalog item. */
export async function readSyncSource(
  db: KernelSchemaDb,
  itemId: string,
  version: string,
): Promise<SyncSource> {
  const item = await db
    .selectFrom("catalog_items")
    .select("name")
    .where("id", "=", itemId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  const row = item
    ? await db
        .selectFrom("catalog_item_versions")
        .select(["manifest", "object_prefix", "files", "source_format"])
        .where("item_id", "=", itemId)
        .where("version", "=", version)
        .executeTakeFirst()
    : undefined;
  if (!item || !row) {
    throw new ApiError("catalog.item_not_found", `Catalog item ${itemId}@${version} not found`);
  }
  return {
    itemId,
    plugin: item.name,
    version,
    manifest: row.manifest as PluginManifest,
    objectPrefix: row.object_prefix,
    files: row.files,
    sourceFormat: row.source_format,
  };
}

async function planSkillSteps(
  db: KernelSchemaDb,
  storage: PrefixedStorage,
  plugin: string,
  v: CatalogVersionFiles,
): Promise<SkillStep[]> {
  const steps: SkillStep[] = [];
  for (const s of (v.manifest as PluginManifest).skills ?? []) {
    const files = await readCatalogFiles(storage, v.object_prefix, v.files, packagePath(s.path));
    const pkg = { ...skillOf(files), files };
    const live = await db
      .selectFrom("platform_skills as p")
      .innerJoin("platform_skill_versions as pv", (j) =>
        j.onRef("pv.skill_id", "=", "p.id").onRef("pv.version", "=", "p.current_version"),
      )
      .select(["p.id", "p.current_version", "pv.manifest"])
      .where("p.plugin_name", "=", plugin)
      .where("p.name", "=", pkg.name)
      .where("p.deleted_at", "is", null)
      .executeTakeFirst();
    if (live && skillFilesDigest(live.manifest.files) === skillFilesDigest(files)) continue;
    const id = live?.id ?? randomUUID();
    const to = (live?.current_version ?? 0) + 1;
    steps.push({
      name: pkg.name,
      base: live && { id: live.id, version: live.current_version },
      id,
      to,
      prefix: contentPrefix("skills", files),
      files,
      manifest: skillManifest(pkg),
    });
  }
  return steps;
}

async function planAgentTemplateSteps(
  db: KernelSchemaDb,
  storage: PrefixedStorage,
  plugin: string,
  v: CatalogVersionFiles,
): Promise<TemplateStep[]> {
  const steps: TemplateStep[] = [];
  const agents = await readCatalogAgentTemplates(storage, v);
  for (const a of agents) {
    const live = await db
      .selectFrom("platform_agent_templates as p")
      .innerJoin("platform_agent_template_versions as pv", (j) =>
        j.onRef("pv.template_id", "=", "p.id").onRef("pv.version", "=", "p.current_version"),
      )
      .select(["p.id", "p.current_version", "pv.definition"])
      .where("p.plugin_name", "=", plugin)
      .where("p.name", "=", a.template.name)
      .where("p.deleted_at", "is", null)
      // never an org's own template it promoted under the same roster type (ruling P3-3)
      .where((eb) =>
        eb.or([eb("p.catalog_item_id", "is not", null), eb("p.origin_org_id", "is", null)]),
      )
      .executeTakeFirst();
    if (live && canonicalJson(live.definition) === canonicalJson(a.template)) continue;
    const [file] = await readCatalogFiles(
      storage,
      v.object_prefix,
      v.files.filter((f) => f.path === a.path),
    );
    if (!file) throw new ApiError("internal", `Stored agent template ${a.path} is missing`);
    const id = live?.id ?? randomUUID();
    const to = (live?.current_version ?? 0) + 1;
    const name = file.path.split("/").pop() as string;
    steps.push({
      name: a.template.name,
      base: live && { id: live.id, version: live.current_version },
      id,
      to,
      prefix: contentPrefix("agent-templates", [{ path: name, sha256: file.sha256 }]),
      file: { ...file, path: name },
      template: a.template,
    });
  }
  return steps;
}

async function planConnectorTemplateSteps(
  db: KernelSchemaDb,
  storage: PrefixedStorage,
  itemId: string,
  v: CatalogVersionFiles,
): Promise<ConnectorTemplateStep[]> {
  const steps: ConnectorTemplateStep[] = [];
  const templates = await readCatalogTemplates(storage, v);
  for (const t of templates) {
    const live = await db
      .selectFrom("platform_connector_templates")
      .select(["id", "current_version", "file"])
      .where("catalog_item_id", "=", itemId)
      .where("template_id", "=", t.id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (live && canonicalJson(live.file) === canonicalJson(t.file)) continue;
    steps.push({
      name: t.id,
      base: live && { id: live.id, version: live.current_version },
      id: live?.id ?? randomUUID(),
      file: t.file,
    });
  }
  return steps;
}

async function planThemeSteps(
  db: KernelSchemaDb,
  storage: PrefixedStorage,
  plugin: string,
  v: CatalogVersionFiles,
): Promise<ThemeStep[]> {
  const steps: ThemeStep[] = [];
  // Themes (by plugin and id): changed when the definition or an asset changed
  for (const t of await readCatalogThemes(storage, v)) {
    const live = await db
      .selectFrom("platform_themes as p")
      .innerJoin("platform_theme_versions as pv", (j) =>
        j.onRef("pv.theme_id", "=", "p.id").onRef("pv.version", "=", "p.current_version"),
      )
      .leftJoin("catalog_item_versions as cv", (j) =>
        j
          .onRef("cv.item_id", "=", "p.catalog_item_id")
          .onRef("cv.version", "=", "pv.catalog_version"),
      )
      .select(["p.id", "p.current_version", "pv.definition", "cv.files"])
      .where("p.plugin_name", "=", plugin)
      .where("p.name", "=", t.id)
      .where("p.deleted_at", "is", null)
      .executeTakeFirst();
    if (
      live &&
      canonicalJson(live.definition) === canonicalJson(t.theme) &&
      live.files !== null &&
      themeAssetsDigest(live.files, live.definition) === t.assetsDigest
    ) {
      continue;
    }
    const id = live?.id ?? randomUUID();
    const to = (live?.current_version ?? 0) + 1;
    steps.push({
      name: t.id,
      base: live && { id: live.id, version: live.current_version },
      id,
      to,
      prefix: t.assets.length > 0 ? contentPrefix("themes", t.assets) : null,
      files: t.assets,
      theme: t.theme,
    });
  }
  return steps;
}

/** Reads the version's components and the live platform rows; keeps only what changed. */
export async function planSyncFrom(
  db: KernelSchemaDb,
  storage: PrefixedStorage,
  src: SyncSource,
): Promise<SyncPlan> {
  const { itemId, plugin, version, manifest } = src;
  const v: CatalogVersionFiles = {
    manifest,
    object_prefix: src.objectPrefix,
    files: src.files,
  };
  return {
    itemId,
    plugin,
    version,
    sourceFormat: src.sourceFormat,
    skills: await planSkillSteps(db, storage, plugin, v),
    agentTemplates: await planAgentTemplateSteps(db, storage, plugin, v),
    connectorTemplates: await planConnectorTemplateSteps(db, storage, itemId, v),
    themes: await planThemeSteps(db, storage, plugin, v),
  };
}

/** Copies the planned versions' files to their platform prefixes. */
export async function writePlanFiles(storage: PrefixedStorage, plan: SyncPlan): Promise<void> {
  const themes = plan.themes.filter((t) => t.prefix !== null);
  if (plan.skills.length === 0 && plan.agentTemplates.length === 0 && themes.length === 0) return;
  storage.assertAvailable();
  for (const s of plan.skills) await putCatalogFiles(storage, s.prefix, s.files);
  for (const a of plan.agentTemplates) await putCatalogFiles(storage, a.prefix, [a.file]);
  for (const t of themes) await putCatalogFiles(storage, t.prefix as string, t.files);
}
