import type { Logger } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { componentOn } from "../../catalog/component-state.js";
import { orgUsable } from "../../catalog/org-intent.js";
import { type Owner, ownerOf, ownersOf } from "../../catalog/ownership.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { compareStrings, type RawRow, templateTypeOf } from "./types.js";

/**
 * The ids among `platformIds` of the live platform templates owned by `orgId` (promoted from its
 * own templates, ruling P3-3).
 */
export async function ownedPlatformIds(
  db: KernelSchemaDb,
  orgId: string,
  platformIds: readonly string[],
): Promise<Set<string>> {
  if (platformIds.length === 0) return new Set();
  const rows = await db
    .selectFrom("platform_agent_templates")
    .select("id")
    .where("id", "in", [...new Set(platformIds)])
    .where("owner_org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .execute();
  return new Set(rows.map((r) => r.id));
}

/** The live platform template rows on in the org (`ids`: only those), before any type clash. */
async function platformRowsOn(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[] | undefined,
) {
  if (ids !== undefined && ids.length === 0) return [];
  let q = db
    .selectFrom("platform_agent_templates as p")
    .innerJoin("platform_agent_template_versions as v", (j) =>
      j.onRef("v.template_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
    )
    .leftJoin("catalog_items as c", (j) =>
      j.onRef("c.id", "=", "p.catalog_item_id").on("c.deleted_at", "is", null),
    )
    .select((eb) => [
      "p.id",
      "p.name",
      "p.plugin_name",
      "p.catalog_item_id",
      "p.current_version",
      "p.scope_mode",
      "p.scope",
      "v.definition",
      "v.source_format",
      "v.catalog_version",
      "c.id as item_id",
      "c.disabled as item_disabled",
      "c.builtin as item_builtin",
      orgUsable(db, orgId, eb.ref("p.catalog_item_id")).as("plugin_usable"),
      eb
        .exists(
          eb
            .selectFrom("component_scope_orgs as l")
            .select("l.org_id")
            .where("l.kind", "=", "agent_template")
            .whereRef("l.component_id", "=", "p.id")
            .where("l.org_id", "=", orgId),
        )
        .as("listed"),
      eb
        .selectFrom("component_org_switches as w")
        .select("w.enabled")
        .where("w.kind", "=", "agent_template")
        .whereRef("w.component_id", "=", "p.id")
        .where("w.org_id", "=", orgId)
        .as("switch"),
    ])
    .where("p.deleted_at", "is", null)
    .where("p.disabled", "=", false);
  if (ids !== undefined) q = q.where("p.id", "in", [...ids]);
  // the predicate of component scope (catalog/component-state.ts); `disabled` is filtered above
  return (await q.execute()).filter((r) =>
    componentOn(
      { scopeMode: r.scope_mode, scope: r.scope, disabled: false, itemId: r.catalog_item_id },
      r.catalog_item_id === null
        ? null
        : {
            live: r.item_id !== null,
            disabled: r.item_disabled === true,
            builtin: r.item_builtin === true,
            // the plugin's own scope and list do not decide whether a component is on
            scope: "optional",
            listed: false,
            usable: r.plugin_usable,
          },
      Boolean(r.listed),
      r.switch ?? null,
    ),
  );
}

/**
 * The ids among `ids` of the platform templates on in the org (see {@link platformOn}), whatever
 * the org's own templates are.
 */
export async function platformTemplatesOn(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  return new Set((await platformRowsOn(db, orgId, ids)).map((r) => r.id));
}

function ownRowOwnerId(
  orgId: string,
  plugin: string | null,
  catalogItemId: string | null,
  itemOwner: ReadonlyMap<string, string | null>,
): string | null {
  if (plugin === null) return orgId;
  if (catalogItemId === null) return null;
  return itemOwner.get(catalogItemId) ?? null;
}

/**
 * Rule 10 for platform agent template `component` (`plugin` / `name`: its roster type) newly
 * offered to the org (ruling P4-13, as `skillNameClashes` for skills): the org's own live rows of
 * that type (unlinked, or pinned) that are no copy of it (linked to it, or from its plugin), and
 * the other platform templates of that type on in the org (two orgs' shared templates of one bare
 * name, P3-5). `skills`: the clashing template ids; `owners`: each one's owner, in the same order
 * (an org row without a plugin is the org's own; a plugin's row its catalog item's owner; a
 * platform row its `owner_org_id`); `plugins`: the clashing platform templates' plugins.
 */
export async function templateTypeClashes(
  db: KernelSchemaDb,
  orgId: string,
  component: { id: string; itemId: string | null; plugin: string | null; name: string },
): Promise<{ skills: string[]; plugins: string[]; owners: Owner[] }> {
  const own = await db
    .selectFrom("agent_templates as t")
    .select(["t.id", "t.platform_template_id", "t.catalog_item_id"])
    .where("t.org_id", "=", orgId)
    .where("t.deleted_at", "is", null)
    .where("t.name", "=", component.name)
    .where((eb) =>
      component.plugin === null
        ? eb("t.plugin_name", "is", null)
        : eb("t.plugin_name", "=", component.plugin),
    )
    .where((eb) =>
      eb.or([eb("t.platform_template_id", "is", null), eb("t.pinned_version", "is not", null)]),
    )
    .execute();
  const ownRows = own.filter(
    (r) =>
      r.platform_template_id !== component.id &&
      (component.itemId === null || r.catalog_item_id !== component.itemId),
  );
  const others = await db
    .selectFrom("platform_agent_templates")
    .select(["id", "plugin_name", "owner_org_id"])
    .where("name", "=", component.name)
    .where((eb) =>
      component.plugin === null
        ? eb("plugin_name", "is", null)
        : eb("plugin_name", "=", component.plugin),
    )
    .where("deleted_at", "is", null)
    .where("id", "!=", component.id)
    .execute();
  const on = await platformTemplatesOn(
    db,
    orgId,
    others.map((o) => o.id),
  );
  const platform = others.filter((o) => on.has(o.id));
  // a plugin's row: its catalog item's owner (`catalog_items.id` is a uuid, the column text)
  const itemIds = [
    ...new Set(ownRows.flatMap((r) => (r.catalog_item_id === null ? [] : [r.catalog_item_id]))),
  ];
  const itemOwner = new Map(
    (itemIds.length === 0
      ? []
      : await db
          .selectFrom("catalog_items")
          .select(["id", "owner_org_id"])
          .where(sql<string>`id::text`, "in", itemIds)
          .execute()
    ).map((i) => [String(i.id), i.owner_org_id]),
  );
  const ownerIds = [
    ...ownRows.map((r) => ownRowOwnerId(orgId, component.plugin, r.catalog_item_id, itemOwner)),
    ...platform.map((o) => o.owner_org_id),
  ];
  const owners = await ownersOf(
    db,
    ownerIds.filter((x): x is string => x !== null),
  );
  return {
    skills: [...ownRows.map((r) => r.id), ...platform.map((o) => o.id)],
    plugins: platform.flatMap((o) => (o.plugin_name === null ? [] : [o.plugin_name])),
    owners: ownerIds.map((x) => ownerOf(x, owners)),
  };
}

/**
 * The ids among `ids` (platform templates that org copies are pinned to) whose pinned copies the
 * org may use (ruling P2-18): the platform template is on in the org, or it was removed by a
 * plugin update (soft-deleted, ruling P2-7: a pinned copy then keeps its own version as the org's).
 */
export async function pinnedTemplateLinksServed(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const removed = await db
    .selectFrom("platform_agent_templates")
    .select("id")
    .where("id", "in", [...ids])
    .where("deleted_at", "is not", null)
    .execute();
  return new Set([...(await platformTemplatesOn(db, orgId, ids)), ...removed.map((r) => r.id)]);
}

/**
 * The platform templates on in the org (`ids`: only those), minus the ones whose type an org
 * template of its own (unlinked, or pinned) already has (the org's wins; logged unless it is a copy
 * of the same component: linked to it, or from the same catalog item; `shadowed` maps such a
 * platform id to that org row's id). On in the org:
 * - never when the template or its plugin is disabled (or its plugin is deleted);
 * - `follow`: its plugin is on in the org (a live install, or builtin) and no component switch of
 *   the org says off;
 * - `own`: `wantedOn` over the template's own scope, the org's list membership and its switch.
 * One query for the templates with their plugin and org state, one for the org's clashing rows.
 */
export async function platformOn(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[] | undefined,
  log?: Pick<Logger, "warn">,
): Promise<{ rows: RawRow[]; shadowed: Map<string, string> }> {
  const shadowed = new Map<string, string>();
  const rows = await platformRowsOn(db, orgId, ids);
  if (rows.length === 0) return { rows: [], shadowed };
  const own = await db
    .selectFrom("agent_templates")
    .select(["id", "name", "plugin_name", "platform_template_id", "catalog_item_id"])
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .where((eb) =>
      eb.or([eb("platform_template_id", "is", null), eb("pinned_version", "is not", null)]),
    )
    .where("name", "in", [...new Set(rows.map((r) => r.name))])
    .execute();
  const ownByType = new Map(own.map((r) => [templateTypeOf(r.plugin_name, r.name), r]));
  const out: RawRow[] = [];
  for (const r of rows.sort((a, b) => compareStrings(a.id, b.id))) {
    const o = ownByType.get(templateTypeOf(r.plugin_name, r.name));
    if (o) {
      const sameComponent =
        o.platform_template_id === r.id ||
        (o.catalog_item_id !== null && o.catalog_item_id === r.catalog_item_id);
      if (!sameComponent) {
        log?.warn("platform agent template shadowed by an org template of the same type", {
          orgId,
          type: templateTypeOf(r.plugin_name, r.name),
          platformTemplateId: r.id,
          templateId: o.id,
        });
      } else {
        shadowed.set(r.id, o.id);
      }
      continue;
    }
    out.push({
      id: r.id,
      name: r.name,
      plugin: r.plugin_name,
      version: r.current_version,
      definition: r.definition,
      sourceFormat: r.source_format,
      catalogItemId: r.catalog_item_id,
      catalogVersion: r.catalog_version,
      origin: "platform",
      platformTemplateId: r.id,
    });
  }
  return { rows: out, shadowed };
}
