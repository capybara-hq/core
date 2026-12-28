import type { PluginManifest } from "@capybara-hq/plugin-sdk";
import type { TranslationReport } from "../../claude-code/report.js";
import type { KernelConfig } from "../../config/schema.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { ExtensionAdmin } from "../../extensions/admin-view.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import {
  countInstalls,
  inAuthorOrder,
  itemConfirmations,
  itemScopeFacts,
  itemView,
  marketplaceLatest,
  versionUsable,
} from "../catalog-items.js";
import { newestFirst } from "../versions.js";
import {
  CATALOG_LIST_DEFAULT_LIMIT,
  CATALOG_LIST_MAX_LIMIT,
  type CatalogItemDetail,
  type CatalogItemView,
  notFound,
  type SourceDetail,
  UUID_RE,
} from "./types.js";

/** Lists one page of catalog items (or all pending items when `q.pending === true`). */
export async function queryCatalogPage(
  db: KernelSchemaDb,
  config: KernelConfig,
  admin: ExtensionAdmin,
  q: { includeDeleted?: boolean; limit?: number; offset?: number; pending?: boolean } = {},
): Promise<{ items: CatalogItemView[]; nextOffset: number | null }> {
  // `pending`: every item waiting for a confirmation (one list, not paged: the pending set is small)
  if (q.pending === true) {
    const all = await queryCatalogPage(db, config, admin, {
      ...(q.includeDeleted && { includeDeleted: true }),
      limit: CATALOG_LIST_MAX_LIMIT,
    });
    const items = [...all.items];
    let next = all.nextOffset;
    while (next !== null) {
      const more = await queryCatalogPage(db, config, admin, {
        ...(q.includeDeleted && { includeDeleted: true }),
        limit: CATALOG_LIST_MAX_LIMIT,
        offset: next,
      });
      items.push(...more.items);
      next = more.nextOffset;
    }
    return { items: items.filter((i) => i.pending), nextOffset: null };
  }
  const limit = Math.min(
    Math.max(1, q.limit ?? CATALOG_LIST_DEFAULT_LIMIT),
    CATALOG_LIST_MAX_LIMIT,
  );
  const offset = Math.max(0, q.offset ?? 0);
  let query = db
    .selectFrom("catalog_items")
    .selectAll()
    .orderBy("name")
    .orderBy("id")
    .limit(limit + 1)
    .offset(offset);
  if (!q.includeDeleted) query = query.where("deleted_at", "is", null);
  const rows = await query.execute();
  const nextOffset = rows.length > limit ? offset + limit : null;
  const items = rows.slice(0, limit);
  if (items.length === 0) return { items: [], nextOffset: null };
  const versions = await db
    .selectFrom("catalog_item_versions")
    .select([
      "item_id",
      "version",
      "source",
      "source_ref",
      "extension_sha256",
      "integrity",
      "source_detail",
      "imported_at",
      "manifest",
      "source_format",
      "applied_at",
    ])
    .where(
      "item_id",
      "in",
      items.map((i) => i.id),
    )
    .execute();
  const platformOwned = new Set(items.filter((i) => i.owner_org_id === null).map((i) => i.id));
  const byItem = new Map<string, (typeof versions)[number][]>();
  for (const v of versions) {
    // a platform item offers only versions it may use (a transferred org item's rejected or
    // never-applied uploads stay out, ruling P3-52)
    if (platformOwned.has(v.item_id) && !versionUsable(v)) continue;
    const list = byItem.get(v.item_id) ?? [];
    list.push(v);
    byItem.set(v.item_id, list);
  }
  const installs = await countInstalls(
    db,
    items.map((item) => item.id),
  );
  const latest = await marketplaceLatest(db, config, items, byItem);
  const facts = await itemScopeFacts(db, items, await itemConfirmations(admin, items, byItem));
  return {
    items: items.map((i) =>
      itemView(
        i,
        byItem.get(i.id) ?? [],
        installs.get(i.id) ?? 0,
        latest.get(i.id),
        facts.get(i.id),
      ),
    ),
    nextOffset,
  };
}

/** Item detail (with every version; deleted items too). Missing -> `catalog.item_not_found`. */
export async function queryCatalogItemDetail(
  db: KernelSchemaDb,
  config: KernelConfig,
  admin: ExtensionAdmin,
  itemId: string,
): Promise<CatalogItemDetail> {
  if (!UUID_RE.test(itemId)) throw notFound();
  const item = await db
    .selectFrom("catalog_items")
    .selectAll()
    .where("id", "=", itemId)
    .executeTakeFirst();
  if (!item) throw notFound();
  const rows = (
    await db.selectFrom("catalog_item_versions").selectAll().where("item_id", "=", itemId).execute()
  ).filter((v) => item.owner_org_id !== null || versionUsable(v));
  rows.sort((a, b) =>
    newestFirst(
      { version: a.version, importedAt: a.imported_at },
      { version: b.version, importedAt: b.imported_at },
    ),
  );
  const byItem = new Map([[item.id, rows]]);
  const installs = await countInstalls(db, [item.id]);
  const latest = await marketplaceLatest(db, config, [item], byItem);
  const facts = await itemScopeFacts(db, [item], await itemConfirmations(admin, [item], byItem));
  return {
    item: {
      ...itemView(item, rows, installs.get(item.id) ?? 0, latest.get(item.id), facts.get(item.id)),
      packageName: item.package_name,
      deletedAt: item.deleted_at?.toISOString() ?? null,
      platformVersion: item.platform_synced_version ?? item.latest_version,
    },
    versions: rows.map((v) => ({
      version: v.version,
      source: v.source,
      sourceRef: v.source_ref,
      integrity: v.integrity,
      contentDigest: v.content_digest,
      sourceDetail: (v.source_detail as SourceDetail | null) ?? null,
      manifest: inAuthorOrder(v.manifest, v.appearance_order) as PluginManifest,
      files: v.files,
      size: Number(v.size),
      extensionSha256: v.extension_sha256,
      sourceFormat: v.source_format,
      translation: (v.translation as TranslationReport | null) ?? null,
      licenseText: v.license_text,
      licenseTruncated: v.license_truncated,
      importedBy: v.imported_by,
      importedAt: v.imported_at.toISOString(),
    })),
  };
}

/**
 * Locks, in sorted order, the live orgs with live connectors made from the item's connector
 * templates (a deleted org is skipped).
 */
// org-filter: the super admin's delete of a catalog item reaches its template connectors in
// every org by design; this only collects their orgs to lock them
export async function lockConnectorOrgs(
  db: KernelSchemaDb,
  orgLock: OrgLock,
  itemId: string,
): Promise<void> {
  const rows = await db
    .selectFrom("connectors as c")
    .innerJoin("platform_connector_templates as t", "t.id", "c.platform_template_id")
    .select("c.org_id")
    .distinct()
    .where("t.catalog_item_id", "=", itemId)
    .where("c.deleted_at", "is", null)
    .execute();
  for (const orgId of rows.map((r) => r.org_id).sort()) await orgLock.tryLock(orgId);
}

/**
 * A live platform item whose extension (the install of the item's name from its package) is
 * enabled -> 409 `catalog.extension_enabled`. The removal holds the extension install locks
 * while checking and retiring the item.
 */
export async function assertExtensionDisabled(db: KernelSchemaDb, itemId: string): Promise<void> {
  const item = await db
    .selectFrom("catalog_items")
    .select(["name", "package_name", "owner_org_id", "display_name"])
    .where("id", "=", itemId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!item || item.owner_org_id !== null) return;
  const install = await db
    .selectFrom("extension_installs as x")
    .innerJoin("extension_packages as p", "p.sha256", "x.sha256")
    .select(["x.desired_state", "p.package_name"])
    .where("x.name", "=", item.name)
    .executeTakeFirst();
  if (install === undefined || install.desired_state !== "enabled") return;
  if (item.package_name !== null && install.package_name !== item.package_name) return;
  throw new ApiError(
    "catalog.extension_enabled",
    `The extension "${item.name}" of this plugin is enabled on the deployment; turn it off on the extension's page first, then delete the plugin`,
    [{ extension: item.name, displayName: item.display_name ?? null }],
  );
}
