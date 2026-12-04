import { type Expression, sql } from "kysely";
import type { PluginScope } from "../catalog/scope.js";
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
 * an install). With a plugin path the extension's org switch needs that plugin usable in the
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
 * The source fields of an extension view from its live source items the viewer can see: the
 * canonical item when there is exactly one, and every source id (sorted).
 */
export function sourceFields(visible: readonly Pick<ExtensionPluginItem, "id">[]): {
  canonicalItemId: string | null;
  sourceItemIds: string[];
} {
  const ids = [...new Set(visible.map((item) => item.id))].sort();
  return { canonicalItemId: ids.length === 1 ? (ids[0] ?? null) : null, sourceItemIds: ids };
}
