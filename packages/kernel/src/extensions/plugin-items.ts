import { type Expression, sql } from "kysely";
import { LIVE_INSTALL_STATUSES } from "../catalog/install-status.js";
import { type PluginScope, visibleTo } from "../catalog/scope.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

/** The catalog item (the plugin) an extension ships in. */
export interface ExtensionPluginItem {
  id: string;
  scope: PluginScope;
  builtin: boolean;
  disabled: boolean;
}

/** All recorded sources, including retired items so they cannot masquerade as standalone. */
export function extensionSourcesQuery(db: KernelSchemaDb, plugin?: string | Expression<string>) {
  const installed = db
    .selectFrom("extension_installs as source_install")
    .select(["source_install.name as plugin", "source_install.catalog_item_id as item_id"])
    .where("source_install.catalog_item_id", "is not", null)
    .$narrowType<{ item_id: string }>();
  const associated = db
    .selectFrom("extension_catalog_sources as source_catalog")
    .select(["source_catalog.plugin", "source_catalog.item_id"]);
  return plugin === undefined
    ? installed.union(associated)
    : installed
        .where("source_install.name", "=", plugin)
        .union(associated.where("source_catalog.plugin", "=", plugin));
}

/**
 * The live catalog items of each extension in `names`, the one recorded on its install
 * (`extension_installs.catalog_item_id`) first, then its other `extension_catalog_sources` by id.
 * An extension without a live item (declared in the startup config, or its items deleted) is absent.
 * `db` may be a transaction.
 */
export async function pluginItemsOf(
  db: KernelSchemaDb,
  names: readonly string[],
): Promise<Map<string, ExtensionPluginItem[]>> {
  const out = new Map<string, ExtensionPluginItem[]>();
  if (names.length === 0) return out;
  const rows = await db
    .selectFrom(extensionSourcesQuery(db).as("source"))
    .innerJoin("catalog_items as i", "i.id", "source.item_id")
    .leftJoin("extension_installs as e", "e.name", "source.plugin")
    .select(["source.plugin", "i.id", "i.scope", "i.builtin", "i.disabled"])
    .where("source.plugin", "in", [...names])
    .where("i.deleted_at", "is", null)
    .orderBy(sql`(i.id = e.catalog_item_id) desc nulls last`)
    .orderBy("i.id")
    .execute();
  for (const { plugin, ...item } of rows) {
    const sources = out.get(plugin);
    if (sources === undefined) out.set(plugin, [item]);
    else sources.push(item);
  }
  return out;
}

/**
 * Whether an item keeps its plugin on in every org (builtin only: an org may switch off an `all`
 * one, layering spec §4): its switch cannot go off.
 */
export const itemLocked = (i: ExtensionPluginItem): boolean => i.builtin;

/**
 * The catalog item whose org install brings the extension into an org, or null when the
 * extension has no such plugin path: a required bootstrap plugin, a config-declared extension (no
 * live item), one several live items bring, and one whose item is builtin (on in every org without
 * an install). With a plugin path the extension's org switch needs that plugin installed in the
 * org (extension switch spec 2026-12-02 §3.1).
 */
export function pluginPathItem(
  items: readonly ExtensionPluginItem[] | undefined,
  required: boolean,
): string | null {
  if (required || items === undefined || items.length !== 1) return null;
  const [only] = items;
  return only === undefined || itemLocked(only) ? null : only.id;
}

/**
 * Whether the extension's plugin is installed in the org, as the org's lists read it:
 * `installed` / `not_installed` for an extension with a plugin path ({@link pluginPathItem}), null
 * without one. `liveItems`: the items with a live install in the org ({@link liveInstalledItems}).
 */
export function pluginInstallOf(
  items: readonly ExtensionPluginItem[] | undefined,
  required: boolean,
  liveItems: ReadonlySet<string>,
): "installed" | "not_installed" | null {
  const item = pluginPathItem(items, required);
  if (item === null) return null;
  return liveItems.has(item) ? "installed" : "not_installed";
}

/** The ids of the catalog items with a live install (installing or installed) in the org. */
export async function liveInstalledItems(db: KernelSchemaDb, orgId: string): Promise<Set<string>> {
  const rows = await db
    .selectFrom("plugin_installs")
    .select("item_id")
    .where("org_id", "=", orgId)
    .where("status", "in", [...LIVE_INSTALL_STATUSES])
    .execute();
  return new Set(rows.map((r) => r.item_id));
}

/**
 * Whether an org may see an extension with these live catalog items (`listed`: the items whose
 * `named` list has the org): one visible item is enough; without an item (config-declared, or its
 * items deleted) it is visible. A builtin item counts as `all`.
 */
export function itemsVisible(
  items: readonly ExtensionPluginItem[] | undefined,
  listed: ReadonlySet<string>,
): boolean {
  if (!items) return true;
  return items.some((i) => visibleTo({ scope: i.builtin ? "all" : i.scope }, listed.has(i.id)));
}

/**
 * Whether the org's extension list shows an extension (`OrgExtensionConfigs.list`, which the org
 * readiness reads for the model providers an org admin can fix): a required bootstrap plugin
 * always; else under its catalog items' scope, and, while it is off in the org, only when none of
 * its items is disabled (nothing can newly enable it then, Ruling M-5; one already on stays).
 */
export const offeredToOrg = (e: {
  required: boolean;
  enabled: boolean;
  items: readonly ExtensionPluginItem[] | undefined;
  listed: ReadonlySet<string>;
}): boolean =>
  e.required ||
  (itemsVisible(e.items, e.listed) && (e.enabled || !(e.items ?? []).some((i) => i.disabled)));

/** The ids of the catalog items whose `named` list has `orgId`. `db` may be a transaction. */
export async function scopeListedFor(db: KernelSchemaDb, orgId: string): Promise<Set<string>> {
  const rows = await db
    .selectFrom("catalog_item_scope_orgs")
    .select("item_id")
    .where("org_id", "=", orgId)
    .execute();
  return new Set(rows.map((r) => r.item_id));
}
