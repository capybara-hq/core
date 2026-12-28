import type { ConnectorTemplateFile } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { packagePath } from "../../packages/tgz.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import type { ConnectorAuth } from "../../tools/credentials.js";
import { dirDigest, skillFilesDigest, templatePluginProblem } from "../catalog-content.js";
import {
  agentsUsing,
  type ComponentKind,
  clashingOrgSkills,
  clashingPlatformSkills,
  componentOn,
  listedIn,
  loadScopeState,
  pluginFactsOf,
  switchOf,
  themeIdClashes,
} from "../component-state.js";
import { credentialKey } from "../credential-key.js";
import { shippedOff, targetInvalid } from "./helpers.js";
import type { PlatformUpgradeHost } from "./host.js";
import type {
  ConnectorChange,
  LiveComponents,
  PlatformUpdateComponent,
  TargetContents,
  UpdateChange,
  VersionRow,
} from "./types.js";

export type DirectionFn = (fromVersion: string | null) => UpdateChange;

function makeAdded(kind: ComponentKind, name: string, toVersion: string): PlatformUpdateComponent {
  return {
    kind,
    id: null,
    name,
    change: "added",
    from: null,
    to: toVersion,
    updatedOnOwn: false,
    ownScope: false,
    pinnedOrgs: [],
  };
}

/** Diffs skills by name and files' digest. */
export function diffSkills(
  to: VersionRow,
  contents: TargetContents,
  live: LiveComponents,
  direction: DirectionFn,
): PlatformUpdateComponent[] {
  const components: PlatformUpdateComponent[] = [];
  const toSkills = contents.skillNames.map((n, i) => {
    const entry = (to.manifest.skills ?? [])[i];
    return {
      name: n,
      digest: dirDigest(to, packagePath(entry?.path as string)),
    };
  });
  for (const s of toSkills) {
    const l = live.skills.find((x) => x.name === s.name);
    if (!l) {
      components.push(makeAdded("skill", s.name, to.version));
      continue;
    }
    const same = skillFilesDigest(l.manifest.files) === s.digest;
    components.push({
      kind: "skill",
      id: l.id,
      name: s.name,
      change: same ? "same" : direction(l.catalogVersion),
      from: l.catalogVersion,
      to: to.version,
      updatedOnOwn: l.updatedOnOwn,
      ownScope: l.ownScope,
      pinnedOrgs: [],
    });
  }
  for (const l of live.skills) {
    if (toSkills.some((s) => s.name === l.name)) continue;
    components.push({
      kind: "skill",
      id: l.id,
      name: l.name,
      change: "removed",
      from: l.catalogVersion,
      to: null,
      updatedOnOwn: l.updatedOnOwn,
      ownScope: l.ownScope,
      pinnedOrgs: [],
    });
  }
  return components;
}

/** Diffs agent templates by name and canonical definition. */
export function diffAgentTemplates(
  to: VersionRow,
  contents: TargetContents,
  live: LiveComponents,
  direction: DirectionFn,
): PlatformUpdateComponent[] {
  const components: PlatformUpdateComponent[] = [];
  const toAgents = contents.agents;
  for (const a of toAgents) {
    const l = live.agentTemplates.find((x) => x.name === a.template.name);
    if (!l) {
      components.push(makeAdded("agent_template", a.template.name, to.version));
      continue;
    }
    const same = canonicalJson(l.definition) === canonicalJson(a.template);
    components.push({
      kind: "agent_template",
      id: l.id,
      name: l.name,
      change: same ? "same" : direction(l.catalogVersion),
      from: l.catalogVersion,
      to: to.version,
      updatedOnOwn: l.updatedOnOwn,
      ownScope: l.ownScope,
      pinnedOrgs: [],
    });
  }
  for (const l of live.agentTemplates) {
    if (toAgents.some((a) => a.template.name === l.name)) continue;
    components.push({
      kind: "agent_template",
      id: l.id,
      name: l.name,
      change: "removed",
      from: l.catalogVersion,
      to: null,
      updatedOnOwn: l.updatedOnOwn,
      ownScope: l.ownScope,
      pinnedOrgs: [],
    });
  }
  return components;
}

// org-filter: the platform plugin update fans changed connector templates out to every org's
// connectors made from that platform template, keyed by platform_template_id
async function loadTemplateConnectors(
  db: KernelSchemaDb,
  platformTemplateId: string,
  templateId: string,
  file: ConnectorTemplateFile,
  deps: ReturnType<PlatformUpgradeHost["installer"]["templateDeps"]>,
): Promise<ConnectorChange[]> {
  const made = await db
    .selectFrom("connectors")
    .select(["id", "org_id", "name", "connector", "endpoint", "auth"])
    .where("platform_template_id", "=", platformTemplateId)
    .where("deleted_at", "is", null)
    .orderBy("org_id")
    .orderBy("id")
    .execute();
  const after = file.template;
  if (made.length > 0) {
    const problem = templatePluginProblem(deps, after);
    if (problem !== undefined) throw new ApiError("catalog.not_deployed", problem);
  }
  return made.map((c) => ({
    orgId: c.org_id,
    id: c.id,
    name: c.name,
    connector: c.connector,
    endpoint: c.endpoint,
    templateId,
    file,
    credentialsReset:
      credentialKey(c.auth as ConnectorAuth) !==
      credentialKey(after.auth as unknown as ConnectorAuth),
  }));
}

/** Diffs connector templates by id and canonical file, collecting changed connectors and flips. */
export async function diffConnectorTemplates(
  host: PlatformUpgradeHost,
  to: VersionRow,
  contents: TargetContents,
  live: LiveComponents,
  direction: DirectionFn,
): Promise<{
  components: PlatformUpdateComponent[];
  connectors: ConnectorChange[];
  flipped: Map<string, boolean>;
  flippedIds: Map<string, string>;
}> {
  const components: PlatformUpdateComponent[] = [];
  const toTemplates = contents.templates;
  const deps = host.installer.templateDeps();
  const connectors: ConnectorChange[] = [];
  /** Templates whose `defaultEnabled` the target flips: id -> shipped off, and the platform id. */
  const flipped = new Map<string, boolean>();
  const flippedIds = new Map<string, string>();

  for (const ct of toTemplates) {
    const l = live.templates.find((x) => x.name === ct.id);
    if (!l) {
      const problem = templatePluginProblem(deps, ct.file.template);
      if (problem !== undefined) throw new ApiError("catalog.not_deployed", problem);
      components.push(makeAdded("connector_template", ct.id, to.version));
      continue;
    }
    const same = canonicalJson(l.file) === canonicalJson(ct.file);
    components.push({
      kind: "connector_template",
      id: l.id,
      name: ct.id,
      change: same ? "same" : direction(l.version),
      from: l.version,
      to: to.version,
      updatedOnOwn: false,
      ownScope: l.ownScope,
      pinnedOrgs: [],
    });
    if (same) continue;
    if (shippedOff(l.file) !== shippedOff(ct.file)) {
      flipped.set(ct.id, shippedOff(ct.file));
      flippedIds.set(ct.id, l.id);
    }
    const before = l.file.template;
    const after = ct.file.template;
    if (before.plugin !== after.plugin || before.connector !== after.connector) {
      throw targetInvalid(
        `Connector template ${ct.id} moves to another connector (${after.plugin} "${after.connector}"); remove the plugin and import the new version as a new plugin instead`,
        [
          {
            reason: "template_connector",
            template: ct.id,
            plugin: after.plugin,
            connector: after.connector,
          },
        ],
      );
    }
    connectors.push(...(await loadTemplateConnectors(host.db, l.id, ct.id, ct.file, deps)));
  }

  for (const l of live.templates) {
    if (toTemplates.some((x) => x.id === l.name)) continue;
    components.push({
      kind: "connector_template",
      id: l.id,
      name: l.name,
      change: "removed",
      from: l.version,
      to: null,
      updatedOnOwn: false,
      ownScope: l.ownScope,
      pinnedOrgs: [],
    });
  }

  return { components, connectors, flipped, flippedIds };
}

/** Diffs themes by id, canonical definition and their assets' digest. */
export function diffThemes(
  to: VersionRow,
  contents: TargetContents,
  live: LiveComponents,
  direction: DirectionFn,
): PlatformUpdateComponent[] {
  const components: PlatformUpdateComponent[] = [];
  const toThemes = contents.themes;
  for (const th of toThemes) {
    const l = live.themes.find((x) => x.name === th.id);
    if (!l) {
      components.push(makeAdded("theme", th.id, to.version));
      continue;
    }
    const same =
      canonicalJson(l.definition) === canonicalJson(th.theme) && l.assetsDigest === th.assetsDigest;
    components.push({
      kind: "theme",
      id: l.id,
      name: th.id,
      change: same ? "same" : direction(l.catalogVersion),
      from: l.catalogVersion,
      to: to.version,
      updatedOnOwn: false,
      ownScope: l.ownScope,
      pinnedOrgs: [],
    });
  }
  for (const l of live.themes) {
    if (toThemes.some((x) => x.id === l.name)) continue;
    components.push({
      kind: "theme",
      id: l.id,
      name: l.name,
      change: "removed",
      from: l.catalogVersion,
      to: null,
      updatedOnOwn: false,
      ownScope: l.ownScope,
      pinnedOrgs: [],
    });
  }
  return components;
}

/** Rule 10: an added skill must not take a name already used where the plugin is on. */
export async function assertNoAddedSkillConflicts(
  db: KernelSchemaDb,
  itemId: string,
  components: readonly PlatformUpdateComponent[],
  onOrgs: readonly string[],
): Promise<void> {
  const conflicts: { skill: string; orgId: string; conflicts: string[] }[] = [];
  for (const c of components) {
    if (c.kind !== "skill" || c.change !== "added") continue;
    for (const orgId of onOrgs) {
      const ids = [
        ...(await clashingOrgSkills(db, orgId, { id: "", itemId }, c.name)),
        ...(await clashingPlatformSkills(db, orgId, { id: "" }, c.name)).map((x) => x.id),
      ];
      if (ids.length > 0) conflicts.push({ skill: c.name, orgId, conflicts: ids.sort() });
    }
  }
  if (conflicts.length > 0) {
    throw new ApiError(
      "plugin.skill_conflict",
      `The update adds skills whose names organizations already use where the plugin is on (${[...new Set(conflicts.map((c) => c.skill))].join(", ")}); remove or rename those skills first`,
      conflicts,
    );
  }
}

/** Themes spec §6, rule 10: an added theme must not take an id already on where the plugin is on. */
export async function assertNoAddedThemeConflicts(
  db: KernelSchemaDb,
  components: readonly PlatformUpdateComponent[],
  onOrgs: readonly string[],
): Promise<void> {
  const themeConflicts: { theme: string; orgId: string; themes: string[]; plugins: string[] }[] =
    [];
  for (const c of components) {
    if (c.kind !== "theme" || c.change !== "added") continue;
    for (const orgId of onOrgs) {
      const clash = await themeIdClashes(db, orgId, null, c.name);
      if (clash.length > 0) {
        themeConflicts.push({
          theme: c.name,
          orgId,
          themes: clash.map((x) => x.id),
          plugins: clash.map((x) => x.plugin ?? "platform"),
        });
      }
    }
  }
  if (themeConflicts.length > 0) {
    throw new ApiError(
      "theme.id_taken",
      `The update adds themes whose ids are already on in organizations where the plugin is on (${[...new Set(themeConflicts.map((c) => c.theme))].join(", ")}); switch those themes off there first`,
      themeConflicts,
    );
  }
}

// org-filter: the platform plugin update locates pinned linked copies across every org by platform
// component id so preview and confirm clear pins where the component is on
async function loadPinnedCopies(
  db: KernelSchemaDb,
  kind: "skill" | "agent_template",
  ids: string[],
): Promise<{ org_id: string; platform_id: string | null }[]> {
  if (kind === "skill") {
    return db
      .selectFrom("skills")
      .select(["org_id", "platform_skill_id as platform_id"])
      .where("platform_skill_id", "in", ids)
      .where("pinned_version", "is not", null)
      .where("deleted_at", "is", null)
      .execute();
  }
  return db
    .selectFrom("agent_templates")
    .select(["org_id", "platform_template_id as platform_id"])
    .where("platform_template_id", "in", ids)
    .where("pinned_version", "is not", null)
    .where("deleted_at", "is", null)
    .execute();
}

async function annotateKindPinsAndKept(
  host: PlatformUpgradeHost,
  itemId: string,
  kind: "skill" | "agent_template",
  components: PlatformUpdateComponent[],
  live: LiveComponents,
): Promise<void> {
  const mine = components.filter((c) => c.kind === kind && c.id !== null);
  if (mine.length === 0) return;
  const pins = await loadPinnedCopies(
    host.db,
    kind,
    mine.map((c) => c.id as string),
  );
  const liveList = kind === "skill" ? live.skills : live.agentTemplates;
  const facts = mine.map((c) => {
    const l = liveList.find((x) => x.id === c.id);
    return {
      id: c.id as string,
      itemId,
      scopeMode: l?.scopeMode ?? "follow",
      scope: l?.scope ?? "optional",
      disabled: l?.disabled ?? false,
    };
  });
  const st = await loadScopeState(host.db, kind, facts);
  for (const c of mine) {
    const f = facts.find((x) => x.id === c.id);
    if (!f) continue;
    const orgsPinned = [
      ...new Set(pins.filter((p) => p.platform_id === c.id).map((p) => p.org_id)),
    ];
    c.pinnedOrgs = orgsPinned
      .filter((orgId) =>
        componentOn(
          f,
          pluginFactsOf(st, itemId, orgId),
          listedIn(st, f.id, orgId),
          switchOf(st, f.id, orgId),
        ),
      )
      .sort();
    if (c.change !== "removed") continue;
    const kept: NonNullable<PlatformUpdateComponent["kept"]> = [];
    for (const orgId of await host.liveOrgs()) {
      const agents = await agentsUsing(host.db, orgId, kind, [c.id as string]);
      if (agents.length > 0) {
        kept.push({ orgId, agents: agents.map((a) => ({ id: a.id, name: a.name })) });
      }
    }
    if (kept.length > 0) c.kept = kept;
  }
}

/** Annotates pinned copies (in orgs where the component is on) and removed components agents use. */
export async function annotatePinsAndKept(
  host: PlatformUpgradeHost,
  itemId: string,
  components: PlatformUpdateComponent[],
  live: LiveComponents,
): Promise<void> {
  for (const kind of ["skill", "agent_template"] as const) {
    await annotateKindPinsAndKept(host, itemId, kind, components, live);
  }
}
