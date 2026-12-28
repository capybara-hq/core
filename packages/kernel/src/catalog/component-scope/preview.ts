import { templateTypeClashes, templateTypeOf } from "../../agents/templates.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { themesPreview } from "../../themes/theme-usage.js";
import { assertOrgsExist } from "../catalog-items.js";
import {
  agentsUsing,
  type ComponentKind,
  type ComponentRow,
  type ComponentScopeFacts,
  componentOffered,
  componentOn,
  connectorsMadeFrom,
  listedIn,
  loadScopeState,
  type PluginFacts,
  pluginFactsOf,
  skillNameClashes,
  switchOf,
  themeIdClashes,
} from "../component-state.js";
import { loadListedOrgs, loadLiveOrgs, notFound, previewHash, virtualOf } from "./helpers.js";
import type { ComponentScopeHost } from "./host.js";
import type { ComponentScopePreview, ComponentTarget, Target } from "./types.js";

/** The preview of a scope change, a disable or a return to following the plugin (nothing written). */
export async function previewComponentScope(
  host: ComponentScopeHost,
  kind: ComponentKind,
  id: string,
  target: ComponentTarget,
): Promise<ComponentScopePreview> {
  const r = await host.resolve(kind, id);
  if ("c" in r) {
    const c = await host.component(kind, r.c.id, false);
    return host.compute(c, await host.targetOf(c, target), { hashId: id });
  }
  // an org row not promoted yet (P3-23): as the platform row it would become, `named: [owner]`;
  // a disable is platform-only
  if ("disabled" in target) throw notFound();
  const v = virtualOf(r.org);
  const listed = [r.org.orgId];
  return host.compute(v, await host.targetOf(v, target, listed), { hashId: id, listed });
}

/**
 * The state after the change: `orgs` only with `named`, each a live org. `listed`: the list now
 * (an org row not promoted yet: `[owner]`), else read.
 */
export async function resolveTarget(
  host: ComponentScopeHost,
  c: ComponentRow,
  target: ComponentTarget,
  listed?: string[],
): Promise<Target> {
  const now = {
    scopeMode: c.scopeMode,
    scope: c.scope,
    orgs: listed ?? (await loadListedOrgs(host.db, c.kind, c.id)),
    disabled: c.disabled,
  };
  if ("disabled" in target) return { ...now, disabled: target.disabled };
  if ("follow" in target) {
    if (c.itemId === null) {
      throw new ApiError("validation_failed", "follow: this component has no plugin to follow", [
        { path: "follow", message: "the component has no plugin" },
      ]);
    }
    return { ...now, scopeMode: "follow", orgs: [] };
  }
  if (target.orgs !== undefined && target.scope !== "named") {
    throw new ApiError("validation_failed", "orgs: only allowed with scope named", [
      { path: "orgs", message: "only allowed with scope named" },
    ]);
  }
  const orgs = [...new Set(target.orgs ?? [])].sort();
  await assertOrgsExist(host.db, orgs);
  return { scopeMode: "own", scope: target.scope, orgs, disabled: c.disabled };
}

/** Checks for a name/id clash introduced in `org` when `c` moves to `after`. */
async function findOrgConflict(
  db: KernelSchemaDb,
  c: ComponentRow,
  after: ComponentScopeFacts,
  org: { id: string; name: string },
  p: PluginFacts | null,
  listed: boolean,
  listedAfterOrg: boolean,
  onNow: boolean,
  onAfter: boolean,
): Promise<ComponentScopePreview["conflicts"][number] | null> {
  if (c.kind === "theme") {
    // theme ids are unique among the themes on in an org (themes spec §6)
    if (!onAfter || onNow) return null;
    const clash = await themeIdClashes(db, org.id, c, c.name);
    if (clash.length === 0) return null;
    return {
      orgId: org.id,
      orgName: org.name,
      name: c.name,
      skills: [],
      themes: clash.map((x) => x.id),
      plugins: clash.map((x) => x.plugin ?? "platform"),
    };
  }
  if (c.kind === "connector_template") return null;
  if (!componentOffered(after, p, listedAfterOrg) || componentOffered(c, p, listed)) return null;
  // rule 10: a skill by its name, an agent template by its roster type (ruling P4-13)
  const clash =
    c.kind === "skill"
      ? await skillNameClashes(db, org.id, c, c.name)
      : await templateTypeClashes(db, org.id, c);
  if (clash.skills.length === 0) return null;
  const name = c.kind === "skill" ? c.name : templateTypeOf(c.plugin, c.name);
  return { orgId: org.id, orgName: org.name, name, ...clash };
}

/**
 * The preview of moving `c` to `target` (read through the current context). `x.hashId`: the id
 * the hash names (the one the preview was asked for); `x.listed`: the list now of an org row not
 * promoted yet (`[owner]`).
 */
export async function computeScopePreview(
  host: ComponentScopeHost,
  c: ComponentRow,
  target: Target,
  x: { hashId?: string; listed?: string[] } = {},
): Promise<ComponentScopePreview> {
  const st = await loadScopeState(host.db, c.kind, [c]);
  if (x.listed !== undefined) st.listed.set(c.id, new Set(x.listed));
  const after: ComponentScopeFacts = {
    scopeMode: target.scopeMode,
    scope: target.scope,
    disabled: target.disabled,
    itemId: c.itemId,
    // a template shipped off stays so: following its plugin again, it is off without a switch
    ...(c.defaultOff === true && { defaultOff: true }),
  };
  const listedAfter = new Set(target.orgs);
  const affected: ComponentScopePreview["affected"] = [];
  const conflicts: ComponentScopePreview["conflicts"] = [];
  /** A theme: the orgs it is on in now and would be off in. */
  const lost = new Set<string>();
  for (const org of await loadLiveOrgs(host.db)) {
    const p: PluginFacts | null = pluginFactsOf(st, c.itemId, org.id);
    const listed = listedIn(st, c.id, org.id);
    const sw = switchOf(st, c.id, org.id);
    const onNow = componentOn(c, p, listed, sw);
    const listedAfterOrg = listedAfter.has(org.id);
    const onAfter = componentOn(after, p, listedAfterOrg, sw);
    if (onNow && !onAfter) {
      lost.add(org.id);
      const agents = await agentsUsing(host.db, org.id, c.kind, [c.id]);
      affected.push({
        orgId: org.id,
        orgName: org.name,
        agents: agents.map((a) => ({ id: a.id, name: a.name })),
        connectorsKept:
          c.kind === "connector_template" ? await connectorsMadeFrom(host.db, org.id, c.id) : 0,
      });
    }
    const conflict = await findOrgConflict(
      host.db,
      c,
      after,
      org,
      p,
      listed,
      listedAfterOrg,
      onNow,
      onAfter,
    );
    if (conflict !== null) conflicts.push(conflict);
  }
  const themes =
    c.kind === "theme" ? await themesPreview(host.db, new Map([[c.id, lost]])) : undefined;
  const p = { affected, conflicts, ...(themes !== undefined && { themes }) };
  return { ...p, scopeHash: previewHash({ kind: c.kind, id: x.hashId ?? c.id }, target, p) };
}
