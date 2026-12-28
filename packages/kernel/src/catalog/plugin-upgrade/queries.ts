import type { ConnectorTemplateFile, ParsedTheme, PluginManifest } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { SkillManifest } from "../../db/kernel-schema.js";
import { type ThemePreview, themesPreview } from "../../themes/theme-usage.js";
import {
  readCatalogAgentTemplates,
  readCatalogTemplates,
  readCatalogThemes,
  themeAssetsDigest,
} from "../catalog-content.js";
import {
  componentOn,
  listedIn,
  loadComponents,
  loadScopeState,
  pluginFactsOf,
  switchOf,
} from "../component-state.js";
import { orgPluginEffectIntent, orgUsable } from "../org-intent.js";
import { isUsable } from "../ownership.js";
import { catalogSkillNames } from "../plugin-install.js";
import type { PluginScope } from "../scope.js";
import { satisfiesRange } from "../versions.js";
import { itemNotFound, targetInvalid } from "./helpers.js";
import type { PlatformUpgradeHost } from "./host.js";
import type {
  ExtensionStep,
  LiveComponents,
  PlatformUpdatePreview,
  TargetContents,
  VersionRow,
} from "./types.js";

/** Check ownership before widening the preview or update. The diff checks it again. */
export async function assertOrgOwnedItem(
  host: PlatformUpgradeHost,
  orgId: string,
  itemId: string,
): Promise<void> {
  const item = await host.db
    .selectFrom("catalog_items")
    .select("id")
    .where("id", "=", itemId)
    .where("owner_org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!item) throw itemNotFound();
}

/** The names of the orgs a preview mentions, by id (an owner's preview, see `orgNames`). */
export async function queryOrgNamesOf(
  host: PlatformUpgradeHost,
  p: PlatformUpdatePreview,
): Promise<Record<string, string>> {
  const ids = new Set<string>([
    ...(p.extension?.orgs ?? []),
    ...p.connectorOrgs.map((c) => c.orgId),
    ...p.scopeInstalls.map((o) => o.orgId),
    ...p.components.flatMap((c) => [...c.pinnedOrgs, ...(c.kept ?? []).map((k) => k.orgId)]),
    ...(p.themes ?? []).flatMap((t) => t.orgDefaults.map((o) => o.orgId)),
  ]);
  if (ids.size === 0) return {};
  const rows = await host.db
    .selectFrom("orgs")
    .select(["id", "name"])
    .where("id", "in", [...ids])
    .where("deleted_at", "is", null)
    .execute();
  return Object.fromEntries(rows.map((r) => [r.id, r.name]));
}

/**
 * The target's skill names, agent templates, connector templates and themes, from object storage
 * (a theme failing its checks -> 400 `theme.invalid`, themes spec §6).
 */
export async function readTargetContents(
  host: PlatformUpgradeHost,
  to: VersionRow,
): Promise<TargetContents> {
  return {
    skillNames: await catalogSkillNames(host.storage, to, to.manifest),
    agents: await readCatalogAgentTemplates(host.storage, to),
    templates: await readCatalogTemplates(host.storage, to),
    themes: await readCatalogThemes(host.storage, to),
  };
}

/**
 * The deployment's extension step: none when the target carries the extension the deployment
 * runs; a version without the extension the deployment runs for the plugin is refused, except
 * for an owner update (`allowRemove`, ruling P3-12': removing code runs none), which removes an
 * installed one; a move of a config-declared extension is refused.
 */
export async function resolveExtensionTarget(
  host: PlatformUpgradeHost,
  name: string,
  from: VersionRow | undefined,
  to: VersionRow,
  allowRemove = false,
): Promise<Omit<ExtensionStep, "needsApproval" | "orgs"> | null> {
  const want = to.manifest.extension;
  const row = await host.db
    .selectFrom("extension_installs")
    .select(["sha256", "version", "source", "catalog_item_id"])
    .where("name", "=", name)
    .executeTakeFirst();
  // Only an extension declared in the startup config runs without an install record; one this
  // replica still has loaded after its uninstall (until its reconcile) does not count
  const declared = host.registry.declared().get(name) === "config";
  const loaded = declared ? host.registry.manifests().find((m) => m.name === name) : undefined;
  if (!want) {
    if (allowRemove && from?.manifest.extension && row && !declared) {
      return { from: row.version, to: null, sha256: null, previous: row };
    }
    if (from?.manifest.extension && (row || declared)) {
      throw targetInvalid(
        `Version ${to.version} of plugin ${name} has no extension, but the deployment runs it; uninstall the extension first`,
        [{ reason: "extension_removed", version: to.version }],
      );
    }
    return null;
  }
  if (row) {
    if (row.sha256 === to.extension_sha256) return null;
  } else if (declared) {
    if (loaded?.version === want.manifest.version) return null;
    throw targetInvalid(
      `The extension of plugin ${name} is declared in the startup config at version ${loaded?.version ?? "(not loaded)"}; it cannot be moved to ${want.manifest.version} by an update`,
      [{ reason: "config_extension", deploymentVersion: loaded?.version ?? null }],
    );
  }
  if (to.extension_sha256 === null) {
    throw targetInvalid(`Version ${to.version} of plugin ${name} has no extension package`, [
      { reason: "extension_package", version: to.version },
    ]);
  }
  return {
    from: row?.version ?? null,
    to: want.manifest.version,
    sha256: to.extension_sha256,
    previous: row ?? null,
  };
}

/**
 * Other platform plugins depending on this one must accept the target (their platform version's
 * dependency range); returns the catalog items of the target's own dependencies (their scope
 * sync is owed with the update: rule 9).
 */
export async function checkPluginDependents(
  host: PlatformUpgradeHost,
  name: string,
  to: VersionRow,
): Promise<string[]> {
  const rows = await host.db
    .selectFrom("catalog_items as i")
    .innerJoin("catalog_item_versions as v", (j) =>
      j
        .onRef("v.item_id", "=", "i.id")
        .on(
          sql<string>`v.version`,
          "=",
          sql<string>`coalesce(i.platform_synced_version, i.latest_version)`,
        ),
    )
    .select(["i.id", "i.name", "v.manifest"])
    .where("i.deleted_at", "is", null)
    .execute();
  for (const r of rows) {
    if (r.name === name) continue;
    const range = (r.manifest as PluginManifest).dependencies?.find(
      (d) => d.name === name,
    )?.version;
    if (range !== undefined && !satisfiesRange(to.version, range)) {
      throw targetInvalid(
        `Plugin ${r.name} depends on ${name}@${range}, which version ${to.version} does not satisfy`,
        [{ reason: "dependent_range", dependent: r.name, range, version: to.version }],
      );
    }
  }
  const wanted = new Set((to.manifest.dependencies ?? []).map((d) => d.name));
  return rows.filter((r) => wanted.has(r.name)).map((r) => r.id);
}

/** The plugin's live platform components with their current versions. */
export async function loadLiveComponents(
  host: PlatformUpgradeHost,
  itemId: string,
): Promise<LiveComponents> {
  const db = host.db;
  const skills = (
    await db
      .selectFrom("platform_skills as p")
      .innerJoin("platform_skill_versions as v", (j) =>
        j.onRef("v.skill_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
      )
      .select([
        "p.id",
        "p.name",
        "p.scope_mode",
        "p.scope",
        "p.disabled",
        "v.manifest",
        "v.catalog_version",
        "v.updated_on_own",
      ])
      .where("p.catalog_item_id", "=", itemId)
      .where("p.deleted_at", "is", null)
      .execute()
  ).map((r) => ({
    id: r.id,
    name: r.name,
    scopeMode: r.scope_mode,
    scope: r.scope,
    disabled: r.disabled,
    manifest: r.manifest as SkillManifest,
    catalogVersion: r.catalog_version,
    updatedOnOwn: r.updated_on_own,
    ownScope: r.scope_mode === "own",
  }));
  const agentTemplates = (
    await db
      .selectFrom("platform_agent_templates as p")
      .innerJoin("platform_agent_template_versions as v", (j) =>
        j.onRef("v.template_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
      )
      .select([
        "p.id",
        "p.name",
        "p.scope_mode",
        "p.scope",
        "p.disabled",
        "v.definition",
        "v.catalog_version",
        "v.updated_on_own",
      ])
      .where("p.catalog_item_id", "=", itemId)
      .where("p.deleted_at", "is", null)
      .execute()
  ).map((r) => ({
    id: r.id,
    name: r.name,
    scopeMode: r.scope_mode,
    scope: r.scope,
    disabled: r.disabled,
    definition: r.definition,
    catalogVersion: r.catalog_version,
    updatedOnOwn: r.updated_on_own,
    ownScope: r.scope_mode === "own",
  }));
  const templates = (
    await db
      .selectFrom("platform_connector_templates")
      .select(["id", "template_id", "current_version", "file", "scope_mode"])
      .where("catalog_item_id", "=", itemId)
      .where("deleted_at", "is", null)
      .execute()
  ).map((r) => ({
    id: r.id,
    name: r.template_id,
    version: r.current_version,
    file: r.file as ConnectorTemplateFile,
    ownScope: r.scope_mode === "own",
  }));
  const themes = (
    await db
      .selectFrom("platform_themes as p")
      .innerJoin("platform_theme_versions as v", (j) =>
        j.onRef("v.theme_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
      )
      .leftJoin("catalog_item_versions as cv", (j) =>
        j
          .onRef("cv.item_id", "=", "p.catalog_item_id")
          .onRef("cv.version", "=", "v.catalog_version"),
      )
      .select(["p.id", "p.name", "p.scope_mode", "v.definition", "v.catalog_version", "cv.files"])
      .where("p.catalog_item_id", "=", itemId)
      .where("p.deleted_at", "is", null)
      .execute()
  ).map((r) => ({
    id: r.id,
    name: r.name,
    definition: r.definition as ParsedTheme,
    catalogVersion: r.catalog_version,
    // no recorded files (should not happen): never equal, the update writes a new version
    assetsDigest: r.files === null ? null : themeAssetsDigest(r.files, r.definition),
    ownScope: r.scope_mode === "own",
  }));
  return { skills, agentTemplates, templates, themes };
}

/** The `themes` block of the preview: the orgs each of the removed themes `ids` is on in. */
export async function queryThemesLost(
  host: PlatformUpgradeHost,
  ids: string[],
): Promise<ThemePreview[] | undefined> {
  if (ids.length === 0) return undefined;
  const comps = await loadComponents(host.db, "theme", { ids });
  const st = await loadScopeState(host.db, "theme", comps);
  const orgs = await host.liveOrgs();
  const lost = new Map<string, Set<string>>();
  for (const c of comps) {
    const on = orgs.filter((orgId) =>
      componentOn(
        c,
        pluginFactsOf(st, c.itemId, orgId),
        listedIn(st, c.id, orgId),
        switchOf(st, c.id, orgId),
      ),
    );
    lost.set(c.id, new Set(on));
  }
  return themesPreview(host.db, lost);
}

/**
 * {@link PlatformUpdatePreview.scopeInstalls}: the live orgs without a live install (`onOrgs`
 * are those with one) that owe setup under the scope worker's intent predicate.
 * Builtin or unavailable plugins have no org setup plan.
 */
// org-filter: the platform plugin update previews pending scope installs and prior failures across
// every org for this platform catalog item, keyed by item_id
export async function queryScopeInstalls(
  host: PlatformUpgradeHost,
  item: {
    id: string;
    scope: PluginScope;
    disabled: boolean;
    builtin: boolean;
    deleted_at: Date | null;
  },
  onOrgs: readonly string[],
): Promise<PlatformUpdatePreview["scopeInstalls"]> {
  if (item.builtin || !isUsable(item)) return [];
  const [orgs, failures] = await Promise.all([
    host.db
      .selectFrom("orgs")
      .select(["id", "name"])
      .where("deleted_at", "is", null)
      .where(({ ref }) => orgPluginEffectIntent(host.db, ref("orgs.id"), item.id))
      .orderBy("id")
      .execute(),
    host.db
      .selectFrom("plugin_installs")
      .select(["org_id", "error"])
      .where("status", "=", "install_failed")
      .where("item_id", "=", item.id)
      .execute(),
  ]);
  const failed = new Map(failures.map((r) => [r.org_id, r.error?.message]));
  const on = new Set(onOrgs);
  return orgs
    .filter((o) => !on.has(o.id))
    .map((o) => {
      const lastFailure = failed.get(o.id);
      return {
        orgId: o.id,
        orgName: o.name,
        ...(lastFailure !== undefined && { failing: true as const, lastFailure }),
      };
    });
}

export async function queryPluginOrgs(
  host: PlatformUpgradeHost,
  itemId: string,
): Promise<string[]> {
  const rows = await host.db
    .selectFrom("orgs")
    .select("id")
    .where("deleted_at", "is", null)
    .where(({ ref }) => orgUsable(host.db, ref("orgs.id"), itemId))
    .orderBy("id")
    .execute();
  return rows.map((row) => row.id);
}

/** Applied org resources that the platform update must move with the catalog version. */
export async function queryAppliedPluginOrgs(
  host: PlatformUpgradeHost,
  itemId: string,
): Promise<string[]> {
  const rows = await host.db
    .selectFrom("plugin_installs as a")
    .innerJoin("orgs as o", "o.id", "a.org_id")
    .select("a.org_id")
    .distinct()
    .where("a.item_id", "=", itemId)
    .where("a.version", "is not", null)
    .where("o.deleted_at", "is", null)
    .orderBy("a.org_id")
    .execute();
  return rows.map((r) => r.org_id);
}

export async function queryLiveOrgs(host: PlatformUpgradeHost): Promise<string[]> {
  const rows = await host.db
    .selectFrom("orgs")
    .select("id")
    .where("deleted_at", "is", null)
    .orderBy("id")
    .execute();
  return rows.map((r) => r.id);
}
