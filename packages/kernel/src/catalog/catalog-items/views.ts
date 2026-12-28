import type { LocalizedName, MarketplaceEntry, PluginManifest } from "@capybara-hq/plugin-sdk";
import { pluginDescription } from "@capybara-hq/plugin-sdk";
import semver from "semver";
import type { KernelConfig } from "../../config/schema.js";
import type { KernelSchemaDb, SourceFormat } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { ExtensionAdmin } from "../../extensions/admin-view.js";
import type { CatalogItemView, CatalogPolicy, ComponentCounts } from "../catalog.service.js";
import {
  entryCompatible,
  entryContentChanged,
  entryDeprecated,
  type ImportedAs,
  sourceEffective,
  unimportable,
} from "../marketplaces.service.js";
import { orgUsable } from "../org-intent.js";
import { type Owner, ownerOf, ownersOf, PLATFORM_OWNER } from "../ownership.js";
import type { PluginScope } from "../scope.js";
import { compareVersions, newestFirst } from "../versions.js";

/** A catalog version as {@link marketplaceLatest} compares it with its marketplace entries. */
type RecordedVersion = ImportedAs & { imported_at?: Date };

/** What the marketplace says about a marketplace-imported item. */
export interface MarketplaceStatus {
  /** See {@link CatalogItemView.latestMarketplaceVersion}. */
  latest: string | null;
  /** See {@link CatalogItemView.contentChanged}. */
  contentChanged: boolean;
}

/**
 * For each marketplace-imported item, its marketplace (when enabled): the version to update to
 * (the highest compatible, importable, non-deprecated stable version listed, a prerelease only
 * when no such stable version exists, as the market rows fold them), and whether a compatible,
 * non-deprecated entry's content changed at an imported version.
 */
export async function marketplaceLatest(
  db: KernelSchemaDb,
  config: KernelConfig,
  items: { id: string; name: string; marketplace_id?: string | null }[],
  versions: ReadonlyMap<string, readonly RecordedVersion[]>,
): Promise<Map<string, MarketplaceStatus>> {
  const out = new Map<string, MarketplaceStatus>();
  const sourced = items.filter((i) => typeof i.marketplace_id === "string");
  if (sourced.length === 0) return out;
  const rows = await db
    .selectFrom("marketplace_entries as e")
    .innerJoin("marketplaces as s", "s.id", "e.source_id")
    .select([
      "e.source_id",
      "e.name",
      "e.version",
      "e.entry",
      "e.head_commit",
      "e.tree_oid",
      "s.builtin",
      "s.enabled",
      "s.url",
      "s.form",
      "s.last_commit",
    ])
    .where("e.source_id", "in", [...new Set(sourced.map((i) => i.marketplace_id as string))])
    .where("e.name", "in", [...new Set(sourced.map((i) => i.name))])
    .execute();
  for (const i of sourced) {
    const listed = rows.filter(
      (r) =>
        r.source_id === i.marketplace_id &&
        r.name === i.name &&
        sourceEffective(r, config) &&
        entryCompatible(r.entry as MarketplaceEntry) &&
        // a deprecated version is never the one to update to, nor content to import again
        !entryDeprecated(r.entry as MarketplaceEntry),
    );
    // As the market rows fold them: the newest importable stable version, a prerelease only when
    // no stable one can be imported
    const importable = listed
      .filter(
        (r) =>
          r.version !== "" &&
          unimportable(r.entry as MarketplaceEntry, r.form, config) === undefined,
      )
      .map((r) => r.version)
      .sort(newestFirst);
    const best = importable.find((v) => semver.prerelease(v) === null) ?? importable[0];
    const recorded = versions.get(i.id) ?? [];
    out.set(i.id, {
      latest: best ?? null,
      contentChanged: listed.some((r) =>
        entryContentChanged(
          r.entry as MarketplaceEntry,
          {
            marketplaceId: r.source_id,
            headCommit: r.head_commit,
            treeOid: r.tree_oid,
            url: r.url,
            lastCommit: r.last_commit,
          },
          recorded,
        ),
      ),
    });
  }
  return out;
}

/** How many organizations have applied setup effects for each item. */
export async function countInstalls(
  db: KernelSchemaDb,
  itemIds: string[],
): Promise<Map<string, number>> {
  if (itemIds.length === 0) return new Map();
  const applied = await db
    .selectFrom("plugin_installs as install")
    .innerJoin("orgs as org", "org.id", "install.org_id")
    .select(["install.item_id", (eb) => eb.fn.count<string>("install.org_id").distinct().as("n")])
    .where("install.item_id", "in", itemIds)
    .where("install.version", "is not", null)
    .where("org.deleted_at", "is", null)
    .groupBy("install.item_id")
    .execute();
  return new Map(applied.map((row) => [row.item_id, Number(row.n)]));
}

/**
 * Every id is a live org (`validation_failed` naming the unknown ones otherwise): the orgs of a
 * `named` scope.
 */
export async function assertOrgsExist(db: KernelSchemaDb, orgs: readonly string[]): Promise<void> {
  if (orgs.length === 0) return;
  const found = await db
    .selectFrom("orgs")
    .select("id")
    .where("id", "in", [...orgs])
    .where("deleted_at", "is", null)
    .execute();
  const known = new Set(found.map((o) => o.id));
  const unknown = orgs.filter((o) => !known.has(o));
  if (unknown.length > 0) {
    throw new ApiError("validation_failed", `orgs: unknown organizations ${unknown.join(", ")}`, [
      { path: "orgs", message: `unknown organizations: ${unknown.join(", ")}` },
    ]);
  }
}

/** The scope facts of an item's admin view (see {@link CatalogItemView}). */
export interface ItemScopeFacts {
  scopeOrgs: string[];
  enabledOrgs: number;
  /** Orgs whose admin switched an `all` item off (0 for other scopes and builtin items). */
  offCount: number;
  pending: boolean;
  /** The platform, or the org that owns the item (ruling P3-1). */
  owner: Owner;
}

/** The facts of a view that shows none of the scope facts, only the item's owner. */
export function ownerOnlyFacts(owner: Owner): ItemScopeFacts {
  return {
    scopeOrgs: [],
    enabledOrgs: 0,
    offCount: 0,
    pending: false,
    owner,
  };
}

const NO_FACTS: ItemScopeFacts = ownerOnlyFacts(PLATFORM_OWNER);

/** What an item with an extension needs confirming (see {@link itemConfirmations}). */
export type ItemConfirmations = ReadonlyMap<string, { pending: boolean }>;

/**
 * Whether the current deployment revision needs approval, or the extension awaits installation.
 */
export async function itemConfirmations(
  admin: ExtensionAdmin,
  items: {
    id: string;
    name: string;
    builtin: boolean;
    latest_version: string;
    owner_org_id: string | null;
  }[],
  versions: ReadonlyMap<string, { version: string; extension_sha256: string | null }[]>,
): Promise<ItemConfirmations> {
  const out = new Map<string, { pending: boolean }>();
  const withExtension = items.flatMap((i) => {
    if (i.owner_org_id !== null) return [];
    const sha =
      (versions.get(i.id) ?? []).find((v) => v.version === i.latest_version)?.extension_sha256 ??
      null;
    return sha === null ? [] : [i];
  });
  if (withExtension.length === 0) return out;
  // only these items' extensions: reading every installed package would also log each one that
  // cannot be read right now (the bootstrap step confirms before the object store is loaded)
  const names = new Set(withExtension.map((item) => item.name));
  const pending = await admin.needsApproval(names);
  for (const item of withExtension) {
    out.set(item.id, { pending: pending.has(item.name) });
  }
  return out;
}

/**
 * Per item: the orgs of its `named` list, the orgs it is on in (a live plugin install; every org for
 * a builtin item) and whether it is pending (`confirmations`, see {@link itemConfirmations}).
 */
export async function itemScopeFacts(
  db: KernelSchemaDb,
  items: {
    id: string;
    name: string;
    scope: PluginScope;
    builtin: boolean;
    latest_version: string;
    owner_org_id: string | null;
  }[],
  confirmations: ItemConfirmations,
): Promise<Map<string, ItemScopeFacts>> {
  const owners = await ownersOf(
    db,
    items.flatMap((i) => (i.owner_org_id === null ? [] : [i.owner_org_id])),
  );
  const out = new Map<string, ItemScopeFacts>(
    items.map((i) => [
      i.id,
      {
        scopeOrgs: [],
        enabledOrgs: 0,
        offCount: 0,
        pending: confirmations.get(i.id)?.pending ?? false,
        owner: ownerOf(i.owner_org_id, owners),
      },
    ]),
  );
  if (items.length === 0) return out;
  const ids = items.map((i) => i.id);
  // one after the other: `db` may be a transaction's single connection
  // org-filter: the platform catalog's scope facts per item (super admin's catalog and import
  // views): the named orgs of each item are listed across orgs on purpose
  const listed = await db
    .selectFrom("catalog_item_scope_orgs")
    .select(["item_id", "org_id"])
    .where("item_id", "in", ids)
    .orderBy("org_id")
    .execute();
  for (const r of listed) out.get(r.item_id)?.scopeOrgs.push(r.org_id);
  const live = await db
    .selectFrom("catalog_items as item")
    .crossJoin("orgs as org")
    .select(["item.id as item_id", (eb) => eb.fn.countAll<string>().as("n")])
    .where("item.id", "in", ids)
    .where("org.deleted_at", "is", null)
    .where(({ ref }) => orgUsable(db, ref("org.id"), ref("item.id")))
    .groupBy("item.id")
    .execute();
  for (const r of live) {
    const f = out.get(r.item_id);
    if (f) f.enabledOrgs = Number(r.n);
  }
  // the orgs that switched an `all` item off (layering spec §4): one grouped count for the page
  const everywhere = items.filter((i) => i.scope === "all" && !i.builtin).map((i) => i.id);
  if (everywhere.length > 0) {
    const off = await db
      .selectFrom("catalog_item_org_switches as s")
      .innerJoin("orgs as o", "o.id", "s.org_id")
      .select(["s.item_id", (eb) => eb.fn.countAll<string>().as("n")])
      .where("s.item_id", "in", everywhere)
      .where("s.enabled", "=", false)
      .where("o.deleted_at", "is", null)
      .groupBy("s.item_id")
      .execute();
    for (const r of off) {
      const f = out.get(r.item_id);
      if (f) f.offCount = Number(r.n);
    }
  }
  return out;
}

/** The `zh` text of a stored manifest's description; null without one (or an unreadable manifest). */
function descriptionZhOf(manifest: unknown): string | null {
  const d = (manifest as { description?: unknown } | null | undefined)?.description;
  if (typeof d !== "object" || d === null) return null;
  const zh = pluginDescription(d as { en: string; zh?: string }).zh;
  return typeof zh === "string" ? zh : null;
}

export function itemView(
  i: {
    id: string;
    name: string;
    publisher: string;
    display_name: LocalizedName | null;
    description: string;
    policy: CatalogPolicy;
    scope: PluginScope;
    builtin: boolean;
    disabled: boolean;
    shown_to_others: boolean;
    latest_version: string;
    marketplace_id?: string | null;
    updated_at: Date;
    shareable: boolean;
  },
  versions: {
    version: string;
    source: string;
    imported_at?: Date;
    /** The version's plugin.json (counted for `componentCounts`; absent: nothing counted). */
    manifest?: unknown;
    source_format?: SourceFormat;
  }[],
  installs = 0,
  marketplace: MarketplaceStatus = { latest: null, contentChanged: false },
  facts: ItemScopeFacts = NO_FACTS,
): CatalogItemView {
  const sorted = [...versions].sort((a, b) =>
    newestFirst(
      { version: a.version, importedAt: a.imported_at ?? null },
      { version: b.version, importedAt: b.imported_at ?? null },
    ),
  );
  const top = sorted[0]?.version ?? i.latest_version;
  const latestMarketplaceVersion = marketplace.latest;
  const current = versions.find((v) => v.version === i.latest_version);
  return {
    id: i.id,
    name: i.name,
    publisher: i.publisher,
    displayName: i.display_name,
    description: i.description,
    descriptionZh: descriptionZhOf(current?.manifest),
    policy: i.policy,
    scope: i.builtin ? "all" : i.scope,
    scopeOrgs: [...facts.scopeOrgs],
    builtin: i.builtin,
    disabled: i.disabled,
    shownToOthers: i.shown_to_others,
    owner: facts.owner,
    shareable: i.shareable,
    enabledOrgs: facts.enabledOrgs,
    offCount: facts.offCount,
    pending: facts.pending,
    latestVersion: i.latest_version,
    versions: sorted.map((v) => v.version),
    installs,
    source: current?.source ?? "file",
    marketplaceId: i.marketplace_id ?? null,
    latestMarketplaceVersion,
    newerInMarketplace:
      latestMarketplaceVersion !== null && compareVersions(latestMarketplaceVersion, top) > 0,
    contentChanged: marketplace.contentChanged,
    componentCounts: componentCountsOf(current?.manifest as PluginManifest | undefined),
    sourceFormat: current?.source_format ?? "capybara",
    updatedAt: i.updated_at.toISOString(),
  };
}

/** The components a version's plugin.json brings, by kind (none without a manifest). */
export function componentCountsOf(m: PluginManifest | undefined): ComponentCounts {
  return {
    extension: m?.extension === undefined ? 0 : 1,
    skills: m?.skills?.length ?? 0,
    themes: m?.themes?.length ?? 0,
    connectorTemplates: m?.connectorTemplates?.length ?? 0,
    agentTemplates: m?.agents?.length ?? 0,
  };
}
