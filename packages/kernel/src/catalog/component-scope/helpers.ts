import { createHash } from "node:crypto";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { OrgAction } from "../../orgs/roles.js";
import { assertNotPlatformDefault, type ThemeAfter } from "../../themes/theme-usage.js";
import { notOwnedError, type OrgRow } from "../component-promotion.js";
import { type ComponentKind, type ComponentRow, loadComponents } from "../component-state.js";
import type { Owner } from "../ownership.js";
import type { PluginScope } from "../scope.js";
import type { ComponentScopePreview, Target } from "./types.js";

export const notFound = () => new ApiError("component.not_found", "Component not found");

export const builtinError = () =>
  new ApiError(
    "plugin.builtin",
    "This component belongs to a built-in plugin: it is on in every organization and its scope cannot be changed or disabled",
  );

/** The org action that manages a kind of component (the org admin's). */
export const ACTION: Record<ComponentKind, OrgAction> = {
  skill: "skills.manage",
  agent_template: "agents.manage",
  connector_template: "connectors.manage",
  theme: "org.update",
};

/** Owner wording matching save-as (ruling P4-9) for an agent template conflict. */
function templateOwnerLabel(o: Owner | undefined, orgId: string): string {
  if (o === undefined || o.kind === "platform") return "the platform's";
  if (o.orgId === orgId) return "its own";
  return `from organization ${o.name}`;
}

/**
 * 409 `plugin.skill_conflict` listing the orgs whose own skills use a component's name (rule 10);
 * for a theme 409 `theme.id_taken` listing the orgs where another theme with its id is on (details
 * `[{ theme, orgId, themes, plugins }]`);
 * for an agent template 409 `agent_template.name_taken` listing the orgs that already use its
 * roster type (ruling P4-13; details `[{ orgId, type, templateId, owner }]`, one per clashing
 * template, `owner` as save-as names it).
 */
export function nameConflictError(
  conflicts: ComponentScopePreview["conflicts"],
  kind: ComponentKind = "skill",
): ApiError {
  if (kind === "theme") {
    return new ApiError(
      "theme.id_taken",
      conflicts
        .map(
          (c) =>
            `A theme with id ${c.name} is already on in organization ${c.orgName} (plugin "${c.plugins.join('", "')}"); one theme id cannot be on there twice. Switch that theme off there first.`,
        )
        .join("\n"),
      conflicts.map((c) => ({
        theme: c.name,
        orgId: c.orgId,
        themes: c.themes ?? [],
        plugins: c.plugins,
      })),
    );
  }
  if (kind === "agent_template") {
    // the save-as wording (ruling P4-9), naming each clashing template's owner
    return new ApiError(
      "agent_template.name_taken",
      conflicts
        .map(
          (c) =>
            `An agent template named ${c.name} is already used in organization ${c.orgName} (${c.skills.map((_, i) => templateOwnerLabel(c.owners?.[i], c.orgId)).join(", ")}); one name cannot be offered there twice.`,
        )
        .join("\n"),
      conflicts.flatMap((c) =>
        c.skills.map((templateId, i) => ({
          orgId: c.orgId,
          type: c.name,
          templateId,
          owner: c.owners?.[i] ?? { kind: "platform" },
        })),
      ),
    );
  }
  return new ApiError(
    "plugin.skill_conflict",
    conflicts
      .map(
        (c) =>
          `Skill "${c.name}" is already used in organization ${c.orgName} (${c.plugins.length > 0 ? `plugin "${c.plugins.join('", "')}"` : "its own skill"}); it would be offered there twice.`,
      )
      .join("\n"),
    conflicts.map((c) => ({
      skill: c.name,
      orgId: c.orgId,
      skills: c.skills,
      source:
        c.plugins.length > 0
          ? { kind: "plugin", name: c.plugins[0], version: "" }
          : { kind: "org" },
    })),
  );
}

/** The hash of a preview: sha256 over its sorted JSON, the target included. */
export function previewHash(
  c: { kind: ComponentKind; id: string },
  target: Target,
  p: Omit<ComponentScopePreview, "scopeHash">,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        component: { kind: c.kind, id: c.id },
        target: { ...target, orgs: [...target.orgs].sort() },
        affected: [...p.affected]
          .sort((a, b) => a.orgId.localeCompare(b.orgId))
          .map((a) => ({ ...a, agents: [...a.agents].sort((x, y) => x.id.localeCompare(y.id)) })),
        conflicts: [...p.conflicts].sort((a, b) => a.orgId.localeCompare(b.orgId)),
        // only when present: a preview without themes keeps the hash it had before themes
        ...(p.themes !== undefined && { themes: p.themes }),
      }),
    )
    .digest("hex");
}

/** The confirm hash of an org switch-off preview. */
export function switchHash(
  orgId: string,
  c: { kind: ComponentKind; id: string },
  preview: { agents: { id: string; refs: string[] }[]; connectorsKept: number; themes?: unknown },
): string {
  return createHash("sha256")
    .update(JSON.stringify({ orgId, kind: c.kind, id: c.id, ...preview }))
    .digest("hex");
}

/** Stable comparator for component rows by name then id (code-unit order). */
export function compareByNameAndId(
  a: { name: string; id: string },
  b: { name: string; id: string },
): number {
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/** Effective scope shown in `ComponentView` for a platform component. */
export function effectiveViewScope(
  c: ComponentRow,
  plugin: { builtin: boolean; scope: PluginScope } | undefined,
  follow: boolean,
): PluginScope {
  if (!follow) return c.scope;
  if (plugin?.builtin) return "all";
  return plugin?.scope ?? c.scope;
}

/** Whether `c` is the platform default theme `uiTheme` (locked on in every org, themes spec §7). */
export const isUiTheme = (
  c: { kind: ComponentKind; id: string },
  uiTheme: string | null,
): boolean => c.kind === "theme" && c.id === uiTheme;

/** The plugin row FOR SHARE (exclusive with its scope writers and an unshare, which hold it FOR UPDATE). */
export async function lockItemShared(db: KernelSchemaDb, itemId: string): Promise<void> {
  await db.selectFrom("catalog_items").select("id").where("id", "=", itemId).forShare().execute();
}

/**
 * An org row not promoted yet as the platform row it would become (ruling P3-3): its own scope
 * `named: [owner]`, not shown, owned and created by its org.
 */
export const virtualOf = (o: OrgRow): ComponentRow => ({
  kind: o.kind,
  id: o.id,
  name: o.name,
  plugin: o.plugin,
  version: String(o.version),
  description: null,
  descriptionZh: null,
  displayName: null,
  itemId: null,
  scopeMode: "own",
  scope: "named",
  disabled: false,
  shownToOthers: false,
  ownerOrgId: o.orgId,
  originOrgId: o.orgId,
  shareable: o.shareable,
});

/**
 * 409 `catalog.not_owned` unless the org row is content its org created itself (ruling P3-46): a
 * skill without plugin provenance, an org template (no plugin, no catalog item; ruling P4-13).
 */
export function assertPromotable(o: OrgRow): void {
  if (!o.ownable) throw notOwnedError(o.name);
}

/** The share gate's view of a component row. */
export const gateRow = (c: ComponentRow) => ({
  owner_org_id: c.ownerOrgId,
  shareable: c.shareable,
  name: c.name,
});

/** Live orgs (`only`: that one), sorted by id. */
export async function loadLiveOrgs(
  db: KernelSchemaDb,
  only?: string,
): Promise<{ id: string; name: string }[]> {
  let q = db
    .selectFrom("orgs")
    .select(["id", "name"])
    .where("deleted_at", "is", null)
    .orderBy("id");
  if (only !== undefined) q = q.where("id", "=", only);
  return q.execute();
}

/** The live component (row locked with `forUpdate`); missing -> 404, of a builtin plugin -> 409. */
export async function loadComponentRow(
  db: KernelSchemaDb,
  kind: ComponentKind,
  id: string,
  forUpdate: boolean,
): Promise<ComponentRow> {
  const [c] = await loadComponents(db, kind, { ids: [id], forUpdate });
  if (!c) throw notFound();
  if (c.itemId !== null) {
    const item = await db
      .selectFrom("catalog_items")
      .select("builtin")
      .where("id", "=", c.itemId)
      .executeTakeFirst();
    if (item?.builtin) throw builtinError();
  }
  return c;
}

/**
 * The scope that offers the component now: its own (`listed`: its own list), or for `follow` its
 * plugin's (`all` for a builtin or deleted plugin: the widest, so nothing counts as widening).
 */
// org-filter: a platform plugin's named org list, keyed by its platform item id (spans orgs)
export async function loadEffectiveScope(
  db: KernelSchemaDb,
  c: ComponentRow,
  listed: string[],
): Promise<{ scope: PluginScope; orgs: string[] }> {
  if (c.scopeMode === "own" || c.itemId === null) return { scope: c.scope, orgs: listed };
  const item = await db
    .selectFrom("catalog_items")
    .select(["scope", "builtin"])
    .where("id", "=", c.itemId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!item || item.builtin) return { scope: "all", orgs: [] };
  const rows = await db
    .selectFrom("catalog_item_scope_orgs")
    .select("org_id")
    .where("item_id", "=", c.itemId)
    .execute();
  return { scope: item.scope, orgs: rows.map((r) => r.org_id) };
}

/** The component's own `named` list, sorted. */
// org-filter: a platform component's named org list, keyed by its platform id (spans orgs)
export async function loadListedOrgs(
  db: KernelSchemaDb,
  kind: ComponentKind,
  id: string,
): Promise<string[]> {
  const rows = await db
    .selectFrom("component_scope_orgs")
    .select("org_id")
    .where("kind", "=", kind)
    .where("component_id", "=", id)
    .orderBy("org_id")
    .execute();
  return rows.map((r) => r.org_id);
}

/**
 * Theme `c`'s availability under `t`: gone when disabled (or its plugin is disabled or deleted
 * while it follows it), else `all` when its effective scope (its own, or its plugin's; builtin:
 * `all`) is `all`, else narrower.
 */
async function computeThemeAfter(
  db: KernelSchemaDb,
  c: ComponentRow,
  t: Target,
): Promise<ThemeAfter> {
  if (t.disabled) return "gone";
  if (t.scopeMode === "own") return t.scope === "all" ? "all" : "narrower";
  if (c.itemId === null) return "gone";
  const item = await db
    .selectFrom("catalog_items")
    .select(["scope", "builtin", "disabled"])
    .where("id", "=", c.itemId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!item || item.disabled) return "gone";
  return item.builtin || item.scope === "all" ? "all" : "narrower";
}

/**
 * 409 `theme.platform_default` when theme `c` is the platform default and `t` would leave it
 * narrower than `all` or gone (themes spec §7), in the caller's transaction, before any write.
 */
export async function assertKeepsPlatformDefaultTheme(
  db: KernelSchemaDb,
  c: ComponentRow,
  t: Target,
): Promise<void> {
  const after = await computeThemeAfter(db, c, t);
  await assertNotPlatformDefault(db, [c.id], () => after);
}
