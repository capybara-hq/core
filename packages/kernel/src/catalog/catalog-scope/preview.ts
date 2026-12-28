import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { themesPreview } from "../../themes/theme-usage.js";
import {
  agentsUsing,
  COMPONENT_KINDS,
  type ComponentKind,
  type ComponentRow,
  componentOffered,
  componentOn,
  listedIn,
  loadComponents,
  loadScopeState,
  type PluginFacts,
  pluginFactsOf,
  skillNameClashes,
  switchOf,
  themeIdClashes,
} from "../component-state.js";
import { orgUsable } from "../org-intent.js";
import type { PluginInstaller } from "../plugin-install.js";
import type { PluginScopeSync } from "../scope-sync.js";
import {
  type ScopeComputedTarget,
  type ScopeItemRow,
  type ScopePreview,
  scopeHash,
} from "./types.js";

interface ComponentChangeAccumulator {
  replaced: ScopePreview["replaced"];
  conflicts: ScopePreview["conflicts"];
  themesLost: Map<string, Set<string>>;
  lose: Map<string, Map<string, string>>;
}

async function evaluateThemeOrgChange(
  db: KernelSchemaDb,
  org: { id: string; name: string },
  comp: ComponentRow,
  onNow: boolean,
  onAfterChange: boolean,
  acc: ComponentChangeAccumulator,
): Promise<void> {
  if (onNow && !onAfterChange) {
    const set = acc.themesLost.get(comp.id) ?? new Set<string>();
    set.add(org.id);
    acc.themesLost.set(comp.id, set);
  }
  if (onAfterChange && !onNow) {
    const clash = await themeIdClashes(db, org.id, comp, comp.name);
    if (clash.length > 0) {
      acc.conflicts.push({
        orgId: org.id,
        orgName: org.name,
        name: comp.name,
        skills: [],
        themes: clash.map((x) => x.id),
        plugins: clash.map((x) => x.plugin ?? "platform"),
        kind: "theme",
      });
    }
  }
}

async function evaluateNonThemeOrgChange(
  db: KernelSchemaDb,
  kind: Exclude<ComponentKind, "theme" | "connector_template">,
  org: { id: string; name: string },
  comp: ComponentRow,
  compAfter: ComponentRow,
  pNow: PluginFacts | null,
  pAfter: PluginFacts | null,
  listed: boolean,
  onNow: boolean,
  onAfterChange: boolean,
  acc: ComponentChangeAccumulator,
): Promise<void> {
  if (onNow && !onAfterChange) {
    for (const a of await agentsUsing(db, org.id, kind, [comp.id])) {
      const m = acc.lose.get(org.id) ?? new Map<string, string>();
      m.set(a.id, a.name);
      acc.lose.set(org.id, m);
    }
    if (!acc.lose.has(org.id)) acc.lose.set(org.id, new Map());
  }
  if (
    kind === "skill" &&
    componentOffered(compAfter, pAfter, listed) &&
    !componentOffered(comp, pNow, listed)
  ) {
    const clash = await skillNameClashes(db, org.id, comp, comp.name);
    if (clash.skills.length > 0) {
      acc.conflicts.push({ orgId: org.id, orgName: org.name, name: comp.name, ...clash });
    }
  }
}

async function evaluateComponentKind(
  db: KernelSchemaDb,
  kind: ComponentKind,
  item: ScopeItemRow,
  target: ScopeComputedTarget,
  orgs: { id: string; name: string }[],
  onAfter: Set<string>,
  acc: ComponentChangeAccumulator,
): Promise<void> {
  const comps = await loadComponents(db, kind, { itemId: item.id });
  if (comps.length === 0) return;
  if (target.scopeChange) {
    for (const c of comps) {
      if (c.scopeMode === "own") acc.replaced.push({ kind, id: c.id, name: c.name });
    }
  }
  if (kind === "connector_template") return;
  const st = await loadScopeState(db, kind, comps);
  for (const c of comps) {
    const cAfter = target.scopeChange ? { ...c, scopeMode: "follow" as const } : c;
    for (const org of orgs) {
      const pNow = pluginFactsOf(st, c.itemId, org.id);
      const pAfter = pNow && {
        ...pNow,
        scope: target.scope,
        disabled: target.disabled,
        listed: target.orgs.includes(org.id),
        usable: onAfter.has(org.id),
      };
      const listed = listedIn(st, c.id, org.id);
      const s = switchOf(st, c.id, org.id);
      const onNow = componentOn(c, pNow, listed, s);
      const onAfterChange = componentOn(cAfter, pAfter, listed, s);
      if (kind === "theme") {
        await evaluateThemeOrgChange(db, org, c, onNow, onAfterChange, acc);
      } else {
        await evaluateNonThemeOrgChange(
          db,
          kind,
          org,
          c,
          cAfter,
          pNow,
          pAfter,
          listed,
          onNow,
          onAfterChange,
          acc,
        );
      }
    }
  }
}

function mergeLostAgents(
  orgs: { id: string; name: string }[],
  lose: Map<string, Map<string, string>>,
  affected: ScopePreview["affected"],
): void {
  for (const org of orgs) {
    const m = lose.get(org.id);
    if (!m) continue;
    let e = affected.find((a) => a.orgId === org.id);
    if (!e) {
      e = { orgId: org.id, orgName: org.name, agents: [], connectorsKept: 0 };
      affected.push(e);
    }
    for (const [id, name] of m) {
      if (!e.agents.some((a) => a.id === id)) e.agents.push({ id, name });
    }
  }
}

/**
 * The component side of a plugin scope change or disable (spec §5 rules 2, 8, 10): the
 * components with their own scope a scope change replaces; the orgs where a skill or agent
 * template is on now and would be off after (agents merged into `affected`: a component with its
 * own scope that goes back to following the plugin, or one cut by the disable); and the orgs a
 * skill would newly be offered to whose own skills use its name, or a theme would come on in
 * where another theme with its id is on; and per theme the orgs it would go off in
 * (`themesLost`). `onAfter`: the orgs the plugin is on in after the change.
 */
async function computeComponentChanges(
  db: KernelSchemaDb,
  item: ScopeItemRow,
  target: ScopeComputedTarget,
  orgs: { id: string; name: string }[],
  onAfter: Set<string>,
  affected: ScopePreview["affected"],
): Promise<
  Pick<ScopePreview, "replaced" | "conflicts"> & { themesLost: Map<string, Set<string>> }
> {
  const acc: ComponentChangeAccumulator = {
    replaced: [],
    conflicts: [],
    themesLost: new Map<string, Set<string>>(),
    lose: new Map<string, Map<string, string>>(),
  };
  for (const kind of COMPONENT_KINDS) {
    await evaluateComponentKind(db, kind, item, target, orgs, onAfter, acc);
  }
  mergeLostAgents(orgs, acc.lose, affected);
  return { replaced: acc.replaced, conflicts: acc.conflicts, themesLost: acc.themesLost };
}

/** The preview of moving `item` to `target` (read through the current context). */
// org-filter: super admin's platform plugin scope preview: installs and orgs span every org by design
export async function computeScopePreview(
  db: KernelSchemaDb,
  installer: PluginInstaller,
  sync: PluginScopeSync,
  item: ScopeItemRow,
  target: ScopeComputedTarget,
): Promise<ScopePreview> {
  // one after the other: `db` may be a transaction's single connection
  const orgs = await db
    .selectFrom("orgs")
    .select(["id", "name"])
    .select(({ ref }) => [
      orgUsable(db, ref("orgs.id"), item.id).as("onNow"),
      orgUsable(db, ref("orgs.id"), item.id, {
        itemId: item.id,
        scope: target.scope,
        orgs: target.orgs,
        disabled: target.disabled,
        resetComponents: target.scopeChange,
      }).as("onAfter"),
    ])
    .where("deleted_at", "is", null)
    .orderBy("id")
    .execute();
  const installs = await db
    .selectFrom("plugin_installs")
    .select(["id", "org_id"])
    .where("item_id", "=", item.id)
    .where("version", "is not", null)
    .execute();
  const live = new Map(installs.map((install) => [install.org_id, install.id]));
  const affected: ScopePreview["affected"] = [];
  const needsConfig: string[] = [];
  const onAfter = new Set(orgs.filter((org) => org.onAfter).map((org) => org.id));
  for (const org of orgs) {
    const installId = live.get(org.id);
    if (installId !== undefined && !org.onAfter) {
      const p = await installer.previewUninstall(org.id, installId);
      affected.push({
        orgId: org.id,
        orgName: org.name,
        agents: p.agents.map((a) => ({ id: a.id, name: a.name })),
        // A switch-off keeps every connector recorded on the install but disables it with the
        // plugin (spec §5 rule 8); reused ones (created: false) are disabled too
        connectorsKept: p.components.filter((c) => c.kind === "connector").length,
      });
      continue;
    }
    if (!org.onAfter || org.onNow || installId !== undefined) continue;
    let needs = false;
    try {
      needs = await sync.needsConfig(org.id, item.id, item.latest_version);
    } catch (e) {
      // Not installable as it is (a dependency unresolved): the sync reports it. Anything else
      // (a database error) propagates: inside the write's transaction it is not recoverable
      if (!(e instanceof ApiError)) throw e;
    }
    // the sync installs it either way (no install asks for input, plugin pages spec §5.2.2);
    // `needsConfig` names the orgs where its extension waits for the org's config
    if (needs) needsConfig.push(org.id);
  }
  const { replaced, conflicts, themesLost } = await computeComponentChanges(
    db,
    item,
    target,
    orgs,
    onAfter,
    affected,
  );
  const themes = await themesPreview(db, themesLost);
  const p = {
    affected,
    needsConfig,
    replaced,
    conflicts,
    ...(themes !== undefined && { themes }),
  };
  return { ...p, scopeHash: scopeHash(target, p) };
}
