import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { OrgRole } from "../../orgs/roles.js";
import { themeDefinitions, themeSwatches } from "../../themes/theme-state.js";
import { platformDefaultThemeId } from "../../themes/theme-usage.js";
import {
  COMPONENT_KINDS,
  type ComponentKind,
  type ComponentRow,
  componentLocked,
  componentOffered,
  componentOn,
  componentPluginOn,
  listedIn,
  loadComponents,
  loadScopeState,
  pluginFactsOf,
  type ScopeState,
  switchOf,
} from "../component-state.js";
import { requestableSubjects } from "../enable-requests.js";
import { targetKey } from "../enable-targets.js";
import { ownerOf, ownersOf } from "../ownership.js";
import {
  compareByNameAndId,
  effectiveViewScope,
  isUiTheme,
  loadLiveOrgs,
  notFound,
} from "./helpers.js";
import type { ComponentScopeHost } from "./host.js";
import type { ComponentVersionView, ComponentView, OrgOfferedComponentView } from "./types.js";

function componentOnInOrg(c: ComponentRow, st: ScopeState, orgId: string): boolean {
  return componentOn(
    c,
    pluginFactsOf(st, c.itemId, orgId),
    listedIn(st, c.id, orgId),
    switchOf(st, c.id, orgId),
  );
}

/** The platform components of `kind`, with their effective scope and the orgs they are on in. */
export async function listComponents(
  host: ComponentScopeHost,
  kind: ComponentKind,
): Promise<ComponentView[]> {
  const comps = await loadComponents(host.db, kind);
  const st = await loadScopeState(host.db, kind, comps);
  const orgs = await loadLiveOrgs(host.db);
  const owners = await ownersOf(
    host.db,
    comps.flatMap((c) => (c.ownerOrgId === null ? [] : [c.ownerOrgId])),
  );
  // a theme's name and swatches come from its current definition (the admin pickers, §10)
  const defs =
    kind === "theme"
      ? await themeDefinitions(
          host.db,
          comps.map((c) => c.id),
        )
      : null;
  const platform = comps.map((c): ComponentView => {
    const def = defs?.get(c.id)?.definition;
    const plugin = c.itemId === null ? undefined : st.plugins.get(c.itemId);
    const follow = c.scopeMode === "follow" && c.itemId !== null;
    const scope = effectiveViewScope(c, plugin, follow);
    const list = follow
      ? (st.pluginListed.get(c.itemId as string) ?? new Set<string>())
      : (st.listed.get(c.id) ?? new Set<string>());
    return {
      kind,
      id: c.id,
      name: c.name,
      displayName: c.displayName,
      description: c.description,
      descriptionZh: c.descriptionZh,
      plugin: c.plugin,
      itemId: c.itemId,
      owner: ownerOf(c.ownerOrgId, owners),
      shareable: c.shareable,
      promoted: c.itemId === null && c.originOrgId !== null,
      builtin: plugin?.builtin === true,
      scopeMode: c.scopeMode,
      scope,
      orgs: scope === "named" ? [...list].sort() : [],
      disabled: c.disabled,
      pluginStopped: c.itemId !== null && (plugin === undefined || plugin.disabled),
      shownToOthers: c.shownToOthers,
      version: c.version,
      onIn: orgs
        .filter((o) => componentOnInOrg(c, st, o.id))
        .map((o) => o.id)
        .sort(),
      offCount:
        scope === "all" && plugin?.builtin !== true
          ? orgs.filter((o) => switchOf(st, c.id, o.id) === false).length
          : 0,
      ...(def !== undefined && { theme: { name: def.name, swatches: themeSwatches(def) } }),
    };
  });
  const owned = await loadOrgOwnedComponents(host.db, kind, orgs);
  return [...platform, ...owned].sort(compareByNameAndId);
}

/**
 * The platform components offered to the org (`kind` / `itemId`: only those), by kind then name:
 * on there, or visible to it and not stopped on the deployment (spec §5 rules 5, 11, §13.5).
 */
export async function listOrgComponents(
  host: ComponentScopeHost,
  orgId: string,
  filter: { kind?: ComponentKind; itemId?: string },
): Promise<OrgOfferedComponentView[]> {
  const out: OrgOfferedComponentView[] = [];
  // the platform default theme is locked on in every org (themes spec §7)
  const uiTheme = await platformDefaultThemeId(host.db);
  for (const kind of filter.kind !== undefined ? [filter.kind] : COMPONENT_KINDS) {
    const comps = await loadComponents(
      host.db,
      kind,
      filter.itemId !== undefined ? { itemId: filter.itemId } : {},
    );
    const st = await loadScopeState(host.db, kind, comps, orgId);
    const linked = await loadLinkedCopies(host.db, orgId, kind);
    const owners = await ownersOf(
      host.db,
      comps.flatMap((c) => (c.ownerOrgId === null ? [] : [c.ownerOrgId])),
    );
    const guides =
      kind === "connector_template"
        ? await host.guides.templateGuides(
            comps.flatMap((c) =>
              c.itemId === null ? [] : [{ itemId: c.itemId, templateId: c.name }],
            ),
          )
        : undefined;
    const rows: OrgOfferedComponentView[] = [];
    for (const c of comps) {
      const p = pluginFactsOf(st, c.itemId, orgId);
      const listed = listedIn(st, c.id, orgId);
      const sw = switchOf(st, c.id, orgId);
      const on = componentOn(c, p, listed, sw);
      if (!on && !componentOffered(c, p, listed)) continue;
      const locked = componentLocked(c, p) || isUiTheme(c, uiTheme);
      const pluginOn = componentPluginOn(c, p);
      rows.push({
        kind,
        id: c.id,
        name: c.name,
        displayName: c.displayName,
        description: c.description,
        descriptionZh: c.descriptionZh,
        plugin: c.plugin,
        itemId: c.itemId,
        version: c.version,
        scopeMode: c.scopeMode,
        switch: sw,
        on,
        locked,
        pluginOn,
        switchable: !locked && pluginOn,
        platformDefault:
          !locked && (c.scopeMode === "follow" ? p?.scope === "all" : c.scope === "all"),
        linkedIds: linked.get(c.id) ?? [],
        owner: ownerOf(c.ownerOrgId, owners),
        ...(guides !== undefined && { guide: guides.get(`${c.itemId}/${c.name}`) ?? null }),
      });
    }
    rows.sort(compareByNameAndId);
    out.push(...rows);
  }
  return out;
}

/**
 * The picker projection of `orgList`'s rows for a reader of `role` (org-usable spec "Members and
 * guests"): each skill, agent template or connector template that is off, not locked, and whose
 * owning switch the reader may ask an org admin to turn on gets `requestable: true` and the org's
 * pending request for that switch. The selectable set (`on`) is unchanged.
 */
export async function attachRequestable<T extends OrgOfferedComponentView>(
  host: ComponentScopeHost,
  orgId: string,
  role: OrgRole,
  rows: T[],
): Promise<T[]> {
  const subjects = rows.flatMap((r) =>
    !r.on && !r.locked && r.kind !== "theme" ? [{ kind: r.kind, id: r.id }] : [],
  );
  const fields = await requestableSubjects(host.db, orgId, role, subjects);
  return rows.map((r) => {
    const f = r.kind === "theme" ? undefined : fields.get(targetKey({ kind: r.kind, id: r.id }));
    return f === undefined ? r : { ...r, ...f };
  });
}

/**
 * A live component's versions, newest first. A connector template keeps no history: its one entry
 * is the current version. Missing (or removed) -> 404 `component.not_found`.
 */
export async function listComponentVersions(
  host: ComponentScopeHost,
  kind: ComponentKind,
  id: string,
): Promise<ComponentVersionView[]> {
  const r = await host.resolve(kind, id);
  if ("org" in r) return loadOrgOwnedVersions(host, kind, id);
  const c = r.c;
  const resolvedId = c.id;
  if (kind === "connector_template") {
    const row = await host.db
      .selectFrom("platform_connector_templates")
      .select("updated_at")
      .where("id", "=", resolvedId)
      .executeTakeFirstOrThrow();
    return [
      {
        version: c.version,
        catalogVersion: c.version,
        updatedOnOwn: false,
        createdAt: row.updated_at.toISOString(),
      },
    ];
  }
  const rows = await loadPlatformVersionRows(host.db, kind, resolvedId);
  return rows.map((row) => ({
    version: String(row.version),
    catalogVersion: row.catalog_version,
    updatedOnOwn: row.updated_on_own,
    createdAt: row.created_at.toISOString(),
  }));
}

async function loadPlatformVersionRows(
  db: KernelSchemaDb,
  kind: Exclude<ComponentKind, "connector_template">,
  id: string,
): Promise<
  { version: number; catalog_version: string | null; updated_on_own: boolean; created_at: Date }[]
> {
  if (kind === "skill") {
    return db
      .selectFrom("platform_skill_versions")
      .select(["version", "catalog_version", "updated_on_own", "created_at"])
      .where("skill_id", "=", id)
      .orderBy("version", "desc")
      .execute();
  }
  if (kind === "theme") {
    return db
      .selectFrom("platform_theme_versions")
      .select(["version", "catalog_version", "updated_on_own", "created_at"])
      .where("theme_id", "=", id)
      .orderBy("version", "desc")
      .execute();
  }
  return db
    .selectFrom("platform_agent_template_versions")
    .select(["version", "catalog_version", "updated_on_own", "created_at"])
    .where("template_id", "=", id)
    .orderBy("version", "desc")
    .execute();
}

/** An org-owned skill's or agent template's versions (ruling P2-11); else 404. */
async function loadOrgOwnedVersions(
  host: ComponentScopeHost,
  kind: ComponentKind,
  id: string,
): Promise<ComponentVersionView[]> {
  const owned = (await host.list(kind)).find((x) => x.id === id && x.owner.kind === "org");
  if (!owned) throw notFound();
  const rows =
    kind === "skill"
      ? await host.db
          .selectFrom("skill_versions")
          .select(["version", "catalog_version", "created_at"])
          .where("skill_id", "=", id)
          .orderBy("version", "desc")
          .execute()
      : await host.db
          .selectFrom("agent_template_versions")
          .select(["version", "catalog_version", "created_at"])
          .where("template_id", "=", id)
          .orderBy("version", "desc")
          .execute();
  return rows.map((r) => ({
    version: String(r.version),
    catalogVersion: r.catalog_version,
    updatedOnOwn: false,
    createdAt: r.created_at.toISOString(),
  }));
}

/**
 * The org's copies of platform skills or agent templates linked without a pin (ruling B2), by
 * platform id: they resolve to it, so agents that select them use it (none for connector
 * templates and themes).
 */
async function loadLinkedCopies(
  db: KernelSchemaDb,
  orgId: string,
  kind: ComponentKind,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (kind === "connector_template" || kind === "theme") return out;
  const rows =
    kind === "skill"
      ? await db
          .selectFrom("skills")
          .select(["id", "platform_skill_id as link"])
          .where("org_id", "=", orgId)
          .where("scope", "=", "org")
          .where("deleted_at", "is", null)
          .where("pinned_version", "is", null)
          .where("platform_skill_id", "is not", null)
          .orderBy("id")
          .execute()
      : await db
          .selectFrom("agent_templates")
          .select(["id", "platform_template_id as link"])
          .where("org_id", "=", orgId)
          .where("deleted_at", "is", null)
          .where("pinned_version", "is", null)
          .where("platform_template_id", "is not", null)
          .orderBy("id")
          .execute();
  for (const r of rows) {
    const k = r.link as string;
    out.set(k, [...(out.get(k) ?? []), r.id]);
  }
  return out;
}

/**
 * The orgs' own skills (org scope) and agent templates, not linked to a platform component
 * (ruling P2-11): listed read-only, on in their org only. Connector templates have none; an
 * org's own theme is a platform_themes row with its org as owner, listed with the platform ones.
 */
// org-filter: super admin's component list: every org's own skills and templates are listed
async function loadOrgOwnedComponents(
  db: KernelSchemaDb,
  kind: ComponentKind,
  orgs: { id: string; name: string }[],
): Promise<ComponentView[]> {
  if (kind === "connector_template" || kind === "theme") return [];
  const live = new Set(orgs.map((o) => o.id));
  const rows =
    kind === "skill"
      ? await db
          .selectFrom("skills as s")
          .leftJoin("catalog_items as c", "c.id", "s.catalog_item_id")
          .select([
            "s.id",
            "s.org_id",
            "s.name",
            "s.description",
            "s.current_version",
            "s.catalog_item_id",
            "s.shareable",
            "c.name as plugin",
          ])
          .where("s.scope", "=", "org")
          .where("s.deleted_at", "is", null)
          .where("s.platform_skill_id", "is", null)
          .execute()
      : (
          await db
            .selectFrom("agent_templates")
            .select([
              "id",
              "org_id",
              "name",
              "current_version",
              "catalog_item_id",
              "shareable",
              "plugin_name as plugin",
            ])
            .where("deleted_at", "is", null)
            .where("platform_template_id", "is", null)
            .execute()
        ).map((r) => ({ ...r, description: null as string | null }));
  const kept = rows.filter((r) => live.has(r.org_id));
  const owners = await ownersOf(
    db,
    kept.map((r) => r.org_id),
  );
  return kept.map((r) => ({
    kind,
    id: r.id,
    name: r.name,
    displayName: null,
    description: r.description,
    descriptionZh: null,
    plugin: r.plugin,
    itemId: r.catalog_item_id,
    owner: ownerOf(r.org_id, owners),
    shareable: r.shareable,
    promoted: false,
    builtin: false,
    scopeMode: "own" as const,
    scope: "named" as const,
    orgs: [r.org_id],
    disabled: false,
    pluginStopped: false,
    shownToOthers: false,
    version: String(r.current_version),
    onIn: [r.org_id],
    offCount: 0,
  }));
}
