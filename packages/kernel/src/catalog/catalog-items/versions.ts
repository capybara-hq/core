import type { AutomationTemplate, PluginManifest } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { TranslationReport } from "../../claude-code/report.js";
import type { KernelSchemaDb, SourceFormat } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import type { CatalogVersionSource, SourceDetail } from "../catalog.service.js";
import { namedIconHashes } from "../catalog-files.js";
import { gitLocationIdentity } from "../git-source.js";
import { packageOwner } from "../ownership.js";
import { compareVersions, sameRelease, withBuild } from "../versions.js";
import type { CatalogListing } from "./storage.js";

/** Input of {@link writeCatalogVersion}. */
export interface CatalogVersionWrite {
  /**
   * A new version of an org-owned item: `latest_version` (and the listing) stays where it is; it
   * moves only when the version is applied or confirmed (ruling P3-34). The version row is
   * written not applied (`applied_at` null, ruling P3-52) until {@link markVersionApplied}.
   */
  keepLatest?: boolean;
  /** null: the CLI (no account). */
  actor: string | null;
  actorTokenId?: string;
  name: string;
  /** null: a git plugin without package.json. */
  packageName: string | null;
  /**
   * The version recorded (from {@link precheckCatalogImport}: the plugin's own, or with build
   * metadata when that release was imported with other content).
   */
  version: string;
  /** The content digest of the plugin's files. */
  contentDigest: string;
  /** The normalized plugin.json. */
  manifest: PluginManifest;
  /**
   * The keys of `manifest.suggestedAppearance.replacements` in plugin.json order (the manifest may
   * have passed through jsonb, which does not keep key order); null without replacements.
   */
  appearanceOrder: string[] | null;
  listing: CatalogListing;
  /** The id of the item to create when there is none yet (the one the storage prefix used). */
  newItemId: string;
  source: {
    source: CatalogVersionSource;
    ref: string;
    integrity?: string;
    detail?: SourceDetail;
  };
  /** Imported from a marketplace: the item records it. */
  marketplaceId?: string;
  objectPrefix: string | null;
  extensionSha256: string | null;
  files: { path: string; size: number; sha256: string }[];
  size: number;
  /** The format the plugin was read from (default `capybara`). */
  sourceFormat?: SourceFormat;
  /** The translation report of a Claude Code plugin. */
  translation?: TranslationReport | null;
  /** The root LICENSE text. */
  licenseText?: string | null;
  /** The root LICENSE was too long (or not UTF-8) to store. */
  licenseTruncated?: boolean;
  /** The version's automation templates with their hashes (default none). */
  automationTemplates?: { template: AutomationTemplate; hash: string }[];
  /** Merged into the detail of the `catalog.imported` audit. */
  auditDetail?: Record<string, unknown>;
}

/**
 * The live item of a name, with the source identity of its latest version
 * ({@link sourceIdentity}; null when there is none).
 */
async function liveItem(db: KernelSchemaDb, name: string) {
  const item = await db
    .selectFrom("catalog_items")
    .select(["id", "package_name", "latest_version", "platform_synced_version", "marketplace_id"])
    .where("name", "=", name)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!item) return undefined;
  const latest = await db
    .selectFrom("catalog_item_versions")
    .select("source_detail")
    .where("item_id", "=", item.id)
    .where("version", "=", item.latest_version)
    .executeTakeFirst();
  return {
    ...item,
    source: sourceIdentity(
      (latest?.source_detail as SourceDetail | null) ?? undefined,
      item.marketplace_id ?? undefined,
    ),
  };
}

/**
 * The identity of a git source, `<host>/<repo>:<path>` (host lower case, no `.git`), or null when
 * the source is not git. An item without package.json is identified by it instead of a package name.
 */
export function gitIdentity(detail: SourceDetail | undefined): string | null {
  if (detail === undefined || !("commit" in detail)) return null;
  return gitLocationIdentity(detail);
}

/**
 * What identifies the source of a plugin without package.json: `git <host>/<repo>:<path>`, or, for
 * a marketplace archive (a skills-only tgz without plugin.json), `marketplace <id>` (the
 * marketplace vouches for its entries; archive URLs change from version to version). null for
 * anything else.
 */
function sourceIdentity(
  detail: SourceDetail | undefined,
  marketplaceId: string | undefined,
): string | null {
  const git = gitIdentity(detail);
  if (git !== null) return `git ${git}`;
  if (detail !== undefined && "url" in detail && marketplaceId !== undefined) {
    return `marketplace ${marketplaceId}`;
  }
  return null;
}

/** The versions of an item, with what tells their content apart. */
async function itemVersions(db: KernelSchemaDb, itemId: string) {
  return db
    .selectFrom("catalog_item_versions")
    .select(["version", "content_digest", "integrity"])
    .where("item_id", "=", itemId)
    .execute();
}

/**
 * An org's own version imported but not applied (pre-flight F4, ruling P3-12): the live item named
 * `name` owned by `ownerOrgId` (same package) has a version of the release of `p.version` with the
 * same content digest and no extension, other than the platform's version. Uploading it again
 * retries its update instead of `catalog.version_exists`. undefined otherwise.
 */
export async function unappliedOwnVersion(
  db: KernelSchemaDb,
  name: string,
  ownerOrgId: string,
  p: Pick<ImportIdentity, "packageName" | "version" | "contentDigest">,
): Promise<{ itemId: string; version: string } | undefined> {
  const item = await db
    .selectFrom("catalog_items")
    .select(["id", "package_name", "platform_synced_version"])
    .where("name", "=", name)
    .where("deleted_at", "is", null)
    .where("owner_org_id", "=", ownerOrgId)
    .executeTakeFirst();
  if (!item || item.package_name !== p.packageName) return undefined;
  const rows = await db
    .selectFrom("catalog_item_versions")
    .select(["version", "content_digest", "extension_sha256"])
    .where("item_id", "=", item.id)
    .where("content_digest", "=", p.contentDigest)
    .execute();
  const same = rows.find(
    (v) =>
      sameRelease(v.version, p.version) &&
      v.extension_sha256 === null &&
      v.version !== item.platform_synced_version,
  );
  return same && { itemId: item.id, version: same.version };
}

/** What is being imported, as far as the version conflict rules need it. */
export interface ImportIdentity {
  packageName: string | null;
  /** The plugin's own version (plugin.json, else the fallback of spec §5.3). */
  version: string;
  contentDigest: string;
  integrity?: string;
  detail?: SourceDetail;
  marketplaceId?: string;
}

/** `atConfirm`: found under the lock at confirm (another import committed after the review). */
const versionExists = (version: string, sameContent: boolean, atConfirm = false) =>
  new ApiError(
    "catalog.version_exists",
    (sameContent
      ? `Version ${version} of this catalog item is already imported with the same content`
      : `Version ${version} of this catalog item has already been imported`) +
      (atConfirm
        ? " (by another import since this one was prepared); prepare the import again"
        : ""),
  );

type ExistingVersion = { version: string; content_digest: string | null; integrity: string | null };

/**
 * No version of the release of `p.version` (equal but for build metadata) holds the same content
 * (digest; for a version without one, the same integrity), else `catalog.version_exists`.
 */
function assertNewContent(
  existing: ExistingVersion[],
  p: Pick<ImportIdentity, "version" | "contentDigest" | "integrity">,
  atConfirm = false,
): void {
  const same = existing.find(
    (v) =>
      sameRelease(v.version, p.version) &&
      (v.content_digest !== null
        ? v.content_digest === p.contentDigest
        : v.integrity !== null && v.integrity === p.integrity),
  );
  if (same) throw versionExists(same.version, true, atConfirm);
}

/**
 * The version a new import records (Decision 6, spec §5.3): the plugin's own version, unless that
 * release is already imported. A version of the same release (equal but for build metadata) with
 * the same content (digest; for versions without one, the same integrity) -> `catalog.version_exists`
 * "already imported"; other content -> `<version>+git.<sha12>` (git) or `+sha256.<12>` (any other
 * source, the digest's first 12 hex), never overwriting the imported version. A git commit already
 * recorded with other content (a Claude Code plugin whose marketplace entry changed while its own
 * commit did not, see `claudeContentDigest`) falls back to `+sha256.<12>`.
 */
export function recordedVersion(existing: ExistingVersion[], p: ImportIdentity): string {
  assertNewContent(existing, p);
  if (!existing.some((v) => v.version === p.version)) return p.version;
  const d = p.detail;
  const byDigest = withBuild(p.version, `sha256.${p.contentDigest.slice(0, 12)}`);
  let next =
    d !== undefined && "commit" in d
      ? withBuild(p.version, `git.${d.commit.slice(0, 12)}`)
      : byDigest;
  if (existing.some((v) => v.version === next)) next = byDigest;
  if (existing.some((v) => v.version === next)) throw versionExists(next, false);
  return next;
}

/**
 * Conflict precheck before writing (no lock; {@link writeCatalogVersion}'s re-check inside the
 * transaction is final): a marketplace-owned item accepts new versions only from that marketplace
 * (or bootstrap) -> `catalog.marketplace_item`; an item with the same name from another npm package
 * (or, without one, another git source) -> `catalog.name_conflict`; the release already imported
 * with the same content -> `catalog.version_exists`. Returns the existing item (undefined when
 * there is none) and the version to record ({@link recordedVersion}).
 */
export async function precheckCatalogImport(
  db: KernelSchemaDb,
  name: string,
  p: ImportIdentity & { sourceKind: CatalogVersionSource },
): Promise<{ existing: { id: string } | undefined; version: string }> {
  const existing = await liveItem(db, name);
  if (!existing) return { existing, version: p.version };
  assertMarketplaceSource(existing, name, p.sourceKind, p.marketplaceId);
  assertSameSource(existing, p.packageName, sourceIdentity(p.detail, p.marketplaceId));
  return { existing, version: recordedVersion(await itemVersions(db, existing.id), p) };
}

async function upsertCatalogItem(
  db: KernelSchemaDb,
  w: CatalogVersionWrite,
): Promise<{ id: string; created: boolean; selectedVersionChanged: boolean }> {
  const { name, version, listing } = w;
  const live = await liveItem(db, name);
  if (!live) {
    await db
      .insertInto("catalog_items")
      .values({
        id: w.newItemId,
        name,
        package_name: w.packageName,
        publisher: listing.publisher,
        description: listing.description,
        display_name: listing.displayName ? JSON.stringify(listing.displayName) : null,
        latest_version: version,
        created_by: w.actor,
        marketplace_id: w.marketplaceId ?? null,
      })
      .execute();
    return { id: w.newItemId, created: true, selectedVersionChanged: true };
  }
  assertMarketplaceSource(live, name, w.source.source, w.marketplaceId);
  assertSameSource(live, w.packageName, sourceIdentity(w.source.detail, w.marketplaceId));
  const existing = await itemVersions(db, live.id);
  // the same content under any version of the release, then the recorded version itself
  assertNewContent(
    existing,
    {
      version,
      contentDigest: w.contentDigest,
      ...(w.source.integrity !== undefined && { integrity: w.source.integrity }),
    },
    true,
  );
  if (existing.some((v) => v.version === version)) throw versionExists(version, false, true);
  const newer = w.keepLatest !== true && compareVersions(version, live.latest_version) >= 0;
  const selectedVersionChanged = newer && live.platform_synced_version === null;
  await db
    .updateTable("catalog_items")
    .set({
      updated_at: sql<Date>`now()` as unknown as Date,
      ...(w.marketplaceId !== undefined && { marketplace_id: w.marketplaceId }),
      ...(newer && {
        latest_version: version,
        publisher: listing.publisher,
        description: listing.description,
        display_name: listing.displayName ? JSON.stringify(listing.displayName) : null,
      }),
    })
    .where("id", "=", live.id)
    .execute();
  return { id: live.id, created: false, selectedVersionChanged };
}

async function insertVersionRow(
  db: KernelSchemaDb,
  itemId: string,
  w: CatalogVersionWrite,
): Promise<void> {
  await db
    .insertInto("catalog_item_versions")
    .values({
      item_id: itemId,
      version: w.version,
      manifest: JSON.stringify(w.manifest),
      icons: JSON.stringify(namedIconHashes(w.manifest, w.files)),
      appearance_order: w.appearanceOrder,
      source: w.source.source,
      source_ref: w.source.ref,
      integrity: w.source.integrity ?? null,
      source_detail: w.source.detail !== undefined ? JSON.stringify(w.source.detail) : null,
      content_digest: w.contentDigest,
      object_prefix: w.objectPrefix,
      extension_sha256: w.extensionSha256,
      files: JSON.stringify(w.files.map(({ path, size, sha256 }) => ({ path, size, sha256 }))),
      size: w.size,
      imported_by: w.actor,
      source_format: w.sourceFormat ?? "capybara",
      translation: w.translation != null ? JSON.stringify(w.translation) : null,
      license_text: w.licenseText ?? null,
      license_truncated: w.licenseTruncated === true,
      automation_templates: JSON.stringify(w.automationTemplates ?? []),
      // an org's version is usable only once applied (ruling P3-52)
      ...(w.keepLatest === true && { applied_at: null }),
    })
    .execute();
}

/**
 * Writes a catalog version in the caller's transaction (`db` is its handle; the caller has
 * re-checked the super admin and holds the name's {@link CatalogItemLock}): checks conflicts again (the same source; no version of
 * the release with the same content; `version` not taken meanwhile), creates the item when there is
 * none or adds the version (latest and display fields change only for a newer version, a version
 * equal but for build metadata being newer as the later import), and writes the version row (with
 * its content digest) and the `catalog.imported` audit. The caller refreshes dependency edges if
 * the selected version changed, after applying the new item's components.
 */
export async function writeCatalogVersion(
  db: KernelSchemaDb,
  w: CatalogVersionWrite,
): Promise<{ id: string; created: boolean; selectedVersionChanged: boolean }> {
  const result = await upsertCatalogItem(db, w);
  await insertVersionRow(db, result.id, w);
  await audit(db, {
    ...(w.actor !== null && { actorAccountId: w.actor }),
    ...(w.actorTokenId !== undefined && { actorTokenId: w.actorTokenId }),
    action: "catalog.imported",
    target: result.id,
    detail: {
      name: w.name,
      version: w.version,
      source: w.source.source,
      sourceRef: w.source.ref,
      contentDigest: w.contentDigest,
      ...(w.extensionSha256 !== null && { sha256: w.extensionSha256 }),
      ...(w.source.integrity !== undefined && { integrity: w.source.integrity }),
      ...(w.marketplaceId !== undefined && { marketplaceId: w.marketplaceId }),
      ...w.auditDetail,
    },
  });
  return result;
}

/**
 * Records that `version` of the item was applied (ruling P3-52), in the caller's
 * transaction: from then on it may serve other orgs and the generic update. Idempotent.
 */
export async function markVersionApplied(
  db: KernelSchemaDb,
  itemId: string,
  version: string,
): Promise<void> {
  await db
    .updateTable("catalog_item_versions")
    .set({ applied_at: sql<Date>`now()` as unknown as Date })
    .where("item_id", "=", itemId)
    .where("version", "=", version)
    .where("applied_at", "is", null)
    .execute();
}

/**
 * Whether a version may serve other orgs, dependency resolution and the generic update (ruling
 * P3-52): applied, whoever owns the item now.
 */
export function versionUsable(v: { applied_at: Date | null }): boolean {
  return v.applied_at !== null;
}

/**
 * An extension name belongs to the npm package that first installed it (`extension_name_owners`,
 * Ruling P3): when another package owns it, the import is refused right away with
 * `extension.name_conflict` (the same code as at install, details `[{ owner }]`: the owner of the
 * package holding it), instead of failing only at deploy time.
 */
export async function assertPluginNameOwner(
  db: KernelSchemaDb,
  name: string,
  packageName: string | null,
): Promise<void> {
  const owner = await db
    .selectFrom("extension_name_owners")
    .select("package_name")
    .where("name", "=", name)
    .executeTakeFirst();
  if (owner && owner.package_name !== packageName) {
    throw new ApiError(
      "extension.name_conflict",
      `Extension name ${name} belongs to package ${owner.package_name}; ${packageLabel(packageName)} cannot use it`,
      // who holds it (package -> item -> owner, ruling P3-14)
      [{ owner: await packageOwner(db, owner.package_name, name) }],
    );
  }
}

/** "package <name>", or what a plugin without package.json is called in messages. */
const packageLabel = (p: string | null) =>
  p === null ? "a plugin without package.json" : `package ${p}`;

/**
 * A catalog item owned by a marketplace (`marketplace_id !== null`) accepts new versions only from
 * that marketplace (npm, archive or git/path entry) or from the kernel's pinned bootstrap manifest
 * (`sourceKind === "bootstrap"`). Direct `npm`, `file` or `git` imports and imports from another
 * marketplace are refused (`catalog.marketplace_item`).
 */
export function assertMarketplaceSource(
  item: { marketplace_id: string | null },
  name: string,
  sourceKind: CatalogVersionSource,
  marketplaceId: string | undefined,
): void {
  if (item.marketplace_id === null) return;
  if (sourceKind === "bootstrap") return;
  if (marketplaceId === item.marketplace_id) return;
  throw new ApiError(
    "catalog.marketplace_item",
    marketplaceId === undefined
      ? `Catalog item ${name} belongs to marketplace ${item.marketplace_id}; import it from that marketplace instead of a direct ${sourceKind} import (deleting the marketplace detaches ownership of its items)`
      : `Catalog item ${name} belongs to marketplace ${item.marketplace_id}; import it from that marketplace instead of marketplace ${marketplaceId} (deleting the marketplace detaches ownership of its items)`,
    [{ marketplaceId: item.marketplace_id }],
  );
}

/**
 * Whether a plugin may add a version to an existing item: the same npm package, or, for an item
 * without package.json, the same source ({@link sourceIdentity}: git host, repo and path, so
 * unrelated repos that resolve to the same name never merge; or the same marketplace for an
 * archive); never a mix of the two.
 */
function assertSameSource(
  item: { package_name: string | null; source: string | null },
  packageName: string | null,
  source: string | null,
): void {
  const from = (p: string | null, src: string | null) =>
    p !== null ? `package ${p}` : (src ?? "a plugin without package.json");
  const same =
    item.package_name !== null
      ? item.package_name === packageName
      : packageName === null && item.source !== null && item.source === source;
  if (!same) {
    throw new ApiError(
      "catalog.name_conflict",
      `A catalog item with this name comes from ${from(item.package_name, item.source)}; ${from(packageName, source)} cannot add versions to it`,
    );
  }
}
