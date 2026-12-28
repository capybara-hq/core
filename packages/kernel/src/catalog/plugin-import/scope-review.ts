import type { PluginManifest } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { type ExtensionPackage, permissionSetOfPackage } from "../../extensions/package.js";
import type { ApprovalScope } from "../../extensions/revision-grants.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import type { CatalogItemView, PermissionsMismatch } from "../catalog.service.js";
import { itemConfirmations, itemScopeFacts, itemView } from "../catalog-items.js";
import type { PreparedSync } from "../platform-components.js";
import { importRequestOrgs } from "../request-rules.js";
import type { PluginScope } from "../scope.js";
import { notFound, ownStaging, pluginReviewHash } from "./helpers.js";
import type { PluginConfirmInput, PluginImportHost, StagedPlugin } from "./host.js";
import { type ImportOwner, type PluginReview, type StagedTarget, UUID_RE } from "./types.js";

/**
 * A staged import's review, as prepare returned it, with a marketplace import's permission
 * mismatch when there is one (the import page loads `?staging=<id>` with it). Unknown, expired or
 * already confirmed -> 404 `plugin.staging_not_found`. Each sees only its own staging (P3-8):
 * the super admin's routes the platform's (no `owner`), an org's routes that org's.
 */
export async function readStaged(
  host: PluginImportHost,
  stagingId: string,
  owner?: ImportOwner,
  target: Pick<PluginConfirmInput, "scope" | "orgs"> = {},
): Promise<{
  stagingId: string;
  review: PluginReview;
  permissionsMismatch?: PermissionsMismatch;
}> {
  if (!UUID_RE.test(stagingId)) throw notFound();
  // org-filter: ownStaging(owner) pins the row to the caller's org (org_id NULL for the platform)
  const row = await host.db
    .selectFrom("plugin_import_staging")
    .select(["id", "review", "manifest"])
    .where("id", "=", stagingId)
    .where("expires_at", ">", sql<Date>`now()`)
    .where(ownStaging(owner))
    .executeTakeFirst();
  if (!row) throw notFound();
  const staged = row.manifest as StagedPlugin;
  const mismatch = staged.permissionsMismatch;
  const raw = row.review as PluginReview;
  const nextScope = await host.importScope(stagingId, raw.name, target, owner);
  return {
    stagingId: row.id,
    review: host.withPrivateEndpoints(
      await host.reviewAtScope(raw, staged, nextScope.approval, staged.operator === true),
    ),
    ...(mismatch !== undefined && mismatch !== null && { permissionsMismatch: mismatch }),
  };
}

/**
 * What an org's staged upload targets (P3-12, pre-flight F3): its item, version and review hash,
 * whether the item exists (a new version of the org's own plugin) or the version is imported
 * already (F4), and the target as the platform updater reads it: the staged manifest and files,
 * or the imported version's for a retry. Another org's staging -> 404 `plugin.staging_not_found`.
 * Without `owner`: a platform staging, and `existing` means a live platform-owned item (the
 * platform's import and update, `PlatformImportUpdate`).
 */
export async function readStagedTarget(
  host: PluginImportHost,
  stagingId: string,
  owner?: ImportOwner,
): Promise<StagedTarget> {
  if (!UUID_RE.test(stagingId)) throw notFound();
  // org-filter: ownStaging(owner) pins the row to the caller's org (org_id NULL for the platform)
  const row = await host.db
    .selectFrom("plugin_import_staging")
    .select(["review", "manifest", "object_prefix"])
    .where("id", "=", stagingId)
    .where("expires_at", ">", sql<Date>`now()`)
    .where(ownStaging(owner))
    .executeTakeFirst();
  if (!row) throw notFound();
  const review = row.review as PluginReview;
  const staged = row.manifest as StagedPlugin;
  const item = await host.db
    .selectFrom("catalog_items")
    .select("id")
    .where("id", "=", staged.itemId)
    .where("deleted_at", "is", null)
    .where((eb) =>
      owner === undefined ? eb("owner_org_id", "is", null) : eb("owner_org_id", "=", owner.orgId),
    )
    .executeTakeFirst();
  const imported =
    staged.retry === true
      ? await host.db
          .selectFrom("catalog_item_versions")
          .select(["version", "manifest", "object_prefix", "files", "extension_sha256"])
          .where("item_id", "=", staged.itemId)
          .where("version", "=", staged.version)
          .executeTakeFirst()
      : undefined;
  return {
    itemId: staged.itemId,
    version: staged.version,
    reviewHash: review.reviewHash,
    existing: item !== undefined,
    retry: staged.retry === true,
    target:
      imported !== undefined
        ? {
            version: imported.version,
            manifest: imported.manifest as PluginManifest,
            object_prefix: imported.object_prefix,
            files: imported.files as StagedTarget["target"]["files"],
            extension_sha256: imported.extension_sha256,
          }
        : {
            version: staged.version,
            manifest: staged.manifest,
            object_prefix: row.object_prefix,
            files: staged.files,
            extension_sha256: review.extension?.sha256 ?? null,
          },
  };
}

export async function resolveImportScope(
  host: PluginImportHost,
  stagingId: string,
  name: string,
  target: Pick<PluginConfirmInput, "scope" | "orgs">,
  owner: ImportOwner | undefined,
): Promise<{ scope: PluginScope; orgs: string[]; approval: ApprovalScope }> {
  const linked = owner === undefined ? await importRequestOrgs(host.db, stagingId) : [];
  let scope: PluginScope;
  if (owner !== undefined) {
    scope = "named";
  } else if (target.scope !== undefined) {
    scope = target.scope;
  } else {
    scope = linked.length > 0 ? "named" : "optional";
  }
  if (target.orgs !== undefined && scope !== "named") {
    throw new ApiError("validation_failed", "orgs: only allowed with scope named", [
      { path: "orgs", message: "only allowed with scope named" },
    ]);
  }
  let orgs: string[];
  if (owner !== undefined) {
    orgs = [owner.orgId];
  } else if (scope === "named") {
    orgs = [...new Set([...(target.orgs ?? []), ...linked])].sort();
  } else {
    orgs = [];
  }
  if (scope === "named" && orgs.length === 0) {
    throw new ApiError("validation_failed", "orgs: scope named needs at least one organization", [
      { path: "orgs", message: "scope named needs at least one organization" },
    ]);
  }
  const existing = await host.db
    .selectFrom("catalog_items")
    .select("id")
    .where("name", "=", name)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  let itemScope: ApprovalScope;
  if (existing !== undefined) {
    itemScope = await host.itemApprovalScope(existing.id);
  } else if (scope === "named") {
    itemScope = { mode: "named", orgs };
  } else {
    itemScope = { mode: scope };
  }
  const approval: ApprovalScope =
    existing && itemScope.mode === "named" && linked.length
      ? { mode: "named", orgs: [...new Set([...itemScope.orgs, ...linked])].sort() }
      : itemScope;
  return { scope, orgs, approval };
}

export async function recomputeReviewAtScope(
  host: PluginImportHost,
  review: PluginReview,
  staged: StagedPlugin,
  approvalScope: ApprovalScope,
  operator: boolean,
  stored?: ExtensionPackage,
): Promise<PluginReview> {
  const extension = review.extension;
  const current = extension?.revision;
  if (
    !extension ||
    !current ||
    canonicalJson(current.preparedScope) === canonicalJson(approvalScope)
  ) {
    return review;
  }
  const pkg = stored ?? (await host.readStored(extension.sha256));
  const revision = await host.revisionReviews.prepare({
    revision: current.revision,
    pkg,
    set: permissionSetOfPackage(pkg),
    approvalScope,
    publisher: current.publisher,
    evidenceDigest: current.evidenceDigest ?? undefined,
    authority: operator ? "operator" : "super_admin",
  });
  const next = { ...review, extension: { ...extension, revision } };
  return { ...next, reviewHash: pluginReviewHash(next, staged.files) };
}

/**
 * The org scope a revision's review is prepared with: the live item's (a new version keeps it),
 * else `optional`, the confirm's default. A new item's scope chosen at confirm is what the grant
 * binds; confirm rechecks the review with this one.
 */
export async function readItemApprovalScope(
  host: PluginImportHost,
  itemId: string | undefined,
): Promise<ApprovalScope> {
  if (itemId === undefined) return { mode: "optional" };
  const item = await host.db
    .selectFrom("catalog_items")
    .select("scope")
    .where("id", "=", itemId)
    .executeTakeFirst();
  if (item === undefined) return { mode: "optional" };
  if (item.scope !== "named") return { mode: item.scope };
  // org-filter: deployment-wide: the item's whole named list (spans orgs), keyed by its item id
  const orgs = await asPlatform("read the named scope a revision review is prepared with", () =>
    host.db
      .selectFrom("catalog_item_scope_orgs")
      .select("org_id")
      .where("item_id", "=", itemId)
      .orderBy("org_id")
      .execute(),
  );
  return { mode: "named", orgs: orgs.map((r) => r.org_id) };
}

/**
 * The platform components of the staged version when its confirm will most likely make it the
 * item's first usable version (`commit` decides under its locks): no live item of the name
 * yet. Planned from the staged content and their files copied, outside any transaction;
 * otherwise undefined.
 */
export async function prepareFirstVersionComponents(
  host: PluginImportHost,
  staged: StagedPlugin,
  objectPrefix: string | null,
): Promise<PreparedSync | undefined> {
  const live = await host.db
    .selectFrom("catalog_items")
    .select("id")
    .where("name", "=", staged.manifest.name)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (live !== undefined) return undefined;
  return host.platform.prepareImport({
    itemId: staged.itemId,
    plugin: staged.manifest.name,
    version: staged.version,
    manifest: staged.manifest,
    objectPrefix,
    files: staged.files,
    sourceFormat: staged.sourceFormat ?? "capybara",
  });
}

export async function readItemView(
  host: PluginImportHost,
  itemId: string,
): Promise<CatalogItemView> {
  const item = await host.db
    .selectFrom("catalog_items")
    .selectAll()
    .where("id", "=", itemId)
    .executeTakeFirstOrThrow();
  const versions = await host.db
    .selectFrom("catalog_item_versions")
    .select(["version", "source", "imported_at", "extension_sha256", "manifest", "source_format"])
    .where("item_id", "=", itemId)
    .execute();
  const facts = await itemScopeFacts(
    host.db,
    [item],
    await itemConfirmations(host.admin, [item], new Map([[item.id, versions]])),
  );
  return itemView(item, versions, 0, undefined, facts.get(item.id));
}
