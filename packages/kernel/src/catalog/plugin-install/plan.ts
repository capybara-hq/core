import type { ConnectorTemplateFile, PluginManifest } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { isExtensionEnabled } from "../../extensions/enabled.js";
import type { OrgAction } from "../../orgs/roles.js";
import { skillConflictError } from "../../skills/skills.service.js";
import type { CreateConnectorInput } from "../../tools/connectors.service.js";
import {
  findConnectorIn,
  readCatalogAgentTemplates,
  readCatalogTemplates,
  type TemplateDeps,
  templateConnectorInput,
  templatePluginProblem,
} from "../catalog-content.js";
import {
  componentOn,
  connectorTemplateChoice,
  connectorTemplatesOn,
  listedIn,
  loadComponents,
  loadScopeState,
  pluginFactsOf,
  switchOf,
  type TemplateSwitch,
  themeIdClashes,
} from "../component-state.js";
import { disabledPluginItems, pluginItemDisabled } from "../request-rules.js";
import { resolveDependencies } from "./dependencies.js";
import { catalogSkillNames, fail, planActions, planSkillConflicts, under } from "./helpers.js";
import type { PluginInstallHost } from "./host.js";
import { type InstallPlan, type PluginInstallInput, UUID_RE } from "./types.js";

/** The connector checks of templates against what this replica loads right now. */
export function buildTemplateDeps(host: PluginInstallHost): TemplateDeps {
  const versions = new Map(host.registry.manifests().map((m) => [m.name, m.version]));
  return {
    findConnector: (plugin, kind) => findConnectorIn(host.registry, plugin, kind),
    pluginVersion: (n) => versions.get(n),
  };
}

/**
 * The checks an install runs before it creates anything, without the org's input (for the org
 * catalog to run before a request is created): dependency resolution, the extensions deployed and
 * the template connectors available. Returns the org actions the whole install needs.
 */
export async function preflightPlan(
  host: PluginInstallHost,
  orgId: string,
  actor: string,
  itemId: string,
  version: string,
): Promise<{ actions: OrgAction[] }> {
  const plan = await host.plan(orgId, actor, itemId, version, null, "", undefined);
  await host.assertNoSkillConflicts(orgId, plan);
  await host.assertNoThemeClashes(orgId, itemId);
  return { actions: planActions(plan) };
}

/**
 * Refuses a plan whose skills would overwrite a skill of other provenance (spec §9.2, Decision
 * 8) with 409 `plugin.skill_conflict`, before anything is written.
 */
export async function checkNoSkillConflicts(
  host: PluginInstallHost,
  orgId: string,
  plan: InstallPlan,
): Promise<void> {
  const conflicts = await planSkillConflicts(host.db, orgId, plan);
  if (conflicts.length > 0) throw skillConflictError(conflicts);
}

/**
 * Refuses installing a plugin whose themes would come on in the org (they follow it) while
 * another theme with the same id is on there (themes spec §6, rule 10): 409 `theme.id_taken`,
 * details `[{ theme, orgId, themes, plugins }]`, before anything is written.
 */
export async function checkNoThemeClashes(
  host: PluginInstallHost,
  orgId: string,
  itemId: string,
): Promise<void> {
  const themes = await loadComponents(host.db, "theme", { itemId });
  if (themes.length === 0) return;
  const st = await loadScopeState(host.db, "theme", themes);
  const conflicts: { theme: string; orgId: string; themes: string[]; plugins: string[] }[] = [];
  for (const c of themes) {
    const p = pluginFactsOf(st, c.itemId, orgId);
    const listed = listedIn(st, c.id, orgId);
    const sw = switchOf(st, c.id, orgId);
    if (componentOn(c, p, listed, sw) || !componentOn(c, p && { ...p, usable: true }, listed, sw)) {
      continue;
    }
    const clash = await themeIdClashes(host.db, orgId, c, c.name);
    if (clash.length > 0) {
      conflicts.push({
        theme: c.name,
        orgId,
        themes: clash.map((x) => x.id),
        plugins: clash.map((x) => x.plugin ?? "platform"),
      });
    }
  }
  if (conflicts.length > 0) {
    throw new ApiError(
      "theme.id_taken",
      `The plugin's themes would come on next to themes with the same id already on in this organization (${conflicts.map((c) => c.theme).join(", ")}); switch those themes off first`,
      conflicts,
    );
  }
}

/**
 * Checks the org's choice of connector templates (`templatesOn`): every id is one of the
 * plugin's templates and can come on in the org, and no template of a builtin plugin is left
 * out (`validation_failed` at `templatesOn`). Returns the chosen ids and the switches to write.
 */
export async function planTemplateChoice(
  host: PluginInstallHost,
  orgId: string,
  itemId: string,
  allTemplates: { id: string }[],
  chosen: string[],
  at: string,
): Promise<{ on: Set<string>; switches: TemplateSwitch[] }> {
  const ids = new Set(allTemplates.map((t) => t.id));
  for (const id of chosen) {
    if (!ids.has(id)) {
      throw fail(`${at}templatesOn`, `No such connector template in this plugin: ${id}`);
    }
  }
  const choice = await connectorTemplateChoice(host.db, orgId, itemId, new Set(chosen));
  if (choice.refused.length > 0) {
    throw fail(
      `${at}templatesOn`,
      `These connector templates cannot be chosen in this organization (disabled, not offered, or built in): ${choice.refused.join(", ")}`,
    );
  }
  return { on: choice.on, switches: choice.switches };
}

/**
 * The connector of one template as an install creates it (plugin pages spec §5.2.2), checked
 * without a connection: the template's connector extension deployed and its preset valid. No
 * input is asked for: a template that needs an org credential or OAuth client becomes a
 * `needs_config` connector, one that needs none `ready`. The name and slug are the first free
 * defaults, chosen under the org lock (`slugDefault`).
 */
export function planConnectorInput(
  host: PluginInstallHost,
  actor: string | null,
  plugin: { itemId: string; version: string },
  ct: { id: string; file: ConnectorTemplateFile },
  at: string,
  approvedBy: string | undefined,
): CreateConnectorInput {
  const path = `${at}connectors.${ct.id}`;
  const display = ct.file.displayName.en;
  const ci = templateConnectorInput(
    host.templateDeps(),
    ct.file.template,
    {
      itemId: plugin.itemId,
      version: plugin.version,
      templateId: ct.id,
      ...(approvedBy !== undefined && { approvedBy }),
    },
    undefined,
    display,
    path,
  );
  try {
    host.connectors.checkCreateInput(actor, ci, { deferred: true });
  } catch (e) {
    throw under(e, path);
  }
  return { ...ci, slugDefault: { display } };
}

/**
 * The extension to enable: the plugin's own, when it has one. Not loaded on this replica ->
 * `catalog.not_deployed`; not yet enabled in this org while its own catalog item is disabled ->
 * `catalog.item_disabled` (a disabled item is a master switch, Ruling M-5); already enabled is
 * unaffected.
 */
export async function planExtensionForOrg(
  host: PluginInstallHost,
  orgId: string,
  manifest: PluginManifest,
): Promise<string | null> {
  if (!manifest.extension) return null;
  const name = manifest.name;
  if (!host.registry.manifests().some((m) => m.name === name)) {
    throw new ApiError(
      "catalog.not_deployed",
      `The extension of plugin ${name} is not running on the platform (not installed, waiting for its deployment config or permission approval, disabled, or failed to load); the org cannot switch it on until it runs`,
    );
  }
  const enabled = await isExtensionEnabled(host.db, orgId, name);
  if (!enabled && (await disabledPluginItems(host.db, [name])).length > 0) {
    throw pluginItemDisabled([name]);
  }
  return name;
}

async function resolveSelectedTemplates(
  host: PluginInstallHost,
  orgId: string,
  itemId: string,
  allTemplates: { id: string; file: ConnectorTemplateFile }[],
  input: PluginInstallInput | null,
  at: string,
): Promise<{
  templates: { id: string; file: ConnectorTemplateFile }[];
  templateSwitches: TemplateSwitch[];
}> {
  // Only the connector templates on in the org make connectors (ruling P2-6): one switched off
  // there, outside its own scope or disabled is skipped (input given for it is ignored)
  // The org's choice (`templatesOn`), else the templates on in the org now
  let on: Set<string>;
  let templateSwitches: TemplateSwitch[] = [];
  if (input?.templatesOn !== undefined) {
    const choice = await host.templateChoice(orgId, itemId, allTemplates, input.templatesOn, at);
    on = choice.on;
    templateSwitches = choice.switches;
  } else {
    on = await connectorTemplatesOn(
      host.db,
      orgId,
      itemId,
      allTemplates.map((t) => t.id),
    );
  }
  return { templates: allTemplates.filter((t) => on.has(t.id)), templateSwitches };
}

/**
 * Plans the install of one plugin version and, depth first, of its dependencies not yet
 * installed in the org. `input` null plans no connectors (preflight, the scope preview: only the
 * templates' connector extensions are checked); dependencies always get an empty input. `at`
 * prefixes validation paths (`dependencies.<name>.` for a dependency); `approvedBy` is the root
 * item for a dependency.
 */
export async function planInstall(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  itemId: string,
  version: string,
  input: PluginInstallInput | null,
  at: string,
  approvedBy: string | undefined,
): Promise<InstallPlan> {
  if (!UUID_RE.test(itemId)) throw new ApiError("catalog.item_not_found", "Plugin not found");
  const v = await host.db
    .selectFrom("catalog_item_versions as v")
    .innerJoin("catalog_items as i", "i.id", "v.item_id")
    .select(["i.name", "v.manifest", "v.object_prefix", "v.files", "v.version", "v.source_format"])
    .where("v.item_id", "=", itemId)
    .where("v.version", "=", version)
    .where("i.deleted_at", "is", null)
    .executeTakeFirst();
  if (!v) throw new ApiError("catalog.item_not_found", "Plugin version not found");
  const manifest = v.manifest as PluginManifest;
  const declared = await resolveDependencies(host.db, manifest);
  const extension = await host.planExtension(orgId, manifest);
  const allTemplates = await readCatalogTemplates(host.storage, v);
  const { templates, templateSwitches } = await resolveSelectedTemplates(
    host,
    orgId,
    itemId,
    allTemplates,
    input,
    at,
  );
  const deps = [
    ...declared,
    ...(await host.impliedProviders(orgId, manifest, templates, declared)),
  ];
  const skillNames = await catalogSkillNames(host.storage, v, manifest);
  const agentTemplates = await readCatalogAgentTemplates(host.storage, v);
  const connectors = new Map<string, CreateConnectorInput>();
  for (const ct of templates) {
    if (input === null) {
      const problem = templatePluginProblem(host.templateDeps(), ct.file.template);
      if (problem !== undefined) throw new ApiError("catalog.not_deployed", problem);
      continue;
    }
    // An earlier switch-off kept this template's connector: the install takes it back (the
    // connector keeps its endpoint and credentials)
    if ((await host.liveTemplateConnector(orgId, itemId, ct.id)) !== undefined) continue;
    connectors.set(ct.id, host.planConnector(actor, { itemId, version }, ct, at, approvedBy));
  }
  const dependencies: InstallPlan["dependencies"] = [];
  for (const dep of deps) {
    if (await host.liveDependency(host.db, orgId, dep)) {
      dependencies.push({ dep, plan: null });
      continue;
    }
    dependencies.push({
      dep,
      plan: await host.plan(
        orgId,
        actor,
        dep.itemId,
        dep.version,
        input === null ? null : {},
        `${at}dependencies.${dep.name}.`,
        approvedBy ?? itemId,
      ),
    });
  }
  return {
    itemId,
    name: v.name,
    version,
    manifest,
    row: v,
    sourceFormat: v.source_format,
    extension,
    templates,
    templateSwitches,
    connectors,
    skillNames,
    agentTemplates,
    dependencies,
  };
}
