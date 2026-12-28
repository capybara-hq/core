import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { assertOrgsExist } from "../../catalog/catalog-items.js";
import { officialPublisherIdentity, type PublisherEvidence } from "../../catalog/provenance.js";
import {
  OFFICIAL_MARKETPLACE_ID,
  officialPublisherProofMode,
} from "../../catalog/publisher-policy.js";
import { ApiError } from "../../errors.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { supersedesCandidate } from "../install-candidate.js";
import { type ExtensionPackage, permissionSetOfPackage, readExtensionPackage } from "../package.js";
import type { PermissionInventoryEntry } from "../permissions.schemas.js";
import { installedStorage } from "../personal-storage.js";
import { scopeWider } from "../revision-approvals.js";
import type { ApprovalScope } from "../revision-grants.js";
import type { RevisionReview } from "../revision-review.js";
import { notFound, reviewInstallFirst, unavailable } from "./helpers.js";
import type { InstalledRevision, PermissionsContext } from "./types.js";

export async function forApprovalScope(
  ctx: PermissionsContext,
  installed: InstalledRevision,
  approvalScope: ApprovalScope | undefined,
): Promise<InstalledRevision> {
  if (approvalScope === undefined) return installed;
  const name = installed.revision.plugin;
  await assertAlwaysOnApprovalScope(ctx, { ...installed, approvalScope });
  if (installed.catalogItemId === null) throw unavailable(name, "it has no catalog item");
  if (approvalScope.mode === "named") {
    await assertOrgsExist(ctx.kdb.db, [...approvalScope.orgs]);
  }
  const existing = await ctx.grants.live(installed.revision);
  if (existing && scopeWider(existing.approvalScope, approvalScope)) {
    throw new ApiError(
      "validation_failed",
      "The reviewed scope must cover the live grant's organizations",
    );
  }
  return { ...installed, approvalScope };
}

export async function assertAlwaysOnApprovalScope(
  ctx: PermissionsContext,
  installed: InstalledRevision,
): Promise<void> {
  if (installed.approvalScope.mode === "all") return;
  const db = ctx.kdb.db;
  const required = db
    .selectFrom("extension_installs")
    .select("name")
    .where("name", "=", installed.revision.plugin)
    .where("required", "=", true);
  const builtin = db
    .selectFrom("catalog_items")
    .select("id")
    .where("id", "=", installed.catalogItemId)
    .where("builtin", "=", true);
  const { alwaysOn } = await db
    .selectNoFrom(({ exists, or }) => or([exists(required), exists(builtin)]).as("alwaysOn"))
    .executeTakeFirstOrThrow();
  if (alwaysOn) {
    throw new ApiError(
      "validation_failed",
      "Builtin and required extensions must be approved for all organizations",
    );
  }
}

export async function prepareRevisionReview(
  ctx: PermissionsContext,
  installed: InstalledRevision,
  operator: boolean,
): Promise<RevisionReview> {
  await assertAlwaysOnApprovalScope(ctx, installed);
  return ctx.reviews.prepare({
    revision: installed.revision,
    personalStorage: installed.candidateGeneration
      ? undefined
      : await installedStorage(ctx.kdb, ctx.blobs, ctx.config.get(), installed.revision),
    pkg: installed.pkg,
    set: installed.set,
    approvalScope: installed.approvalScope,
    publisher: installed.publisher,
    authority: operator ? "operator" : "super_admin",
  });
}

/**
 * An upgrade may need consent before the pointer moves. Only offer the same
 * package owner's exact stored candidate. Approval never changes the serving pointer.
 */
export async function loadReviewableRevision(
  ctx: PermissionsContext,
  name: string,
): Promise<InstalledRevision> {
  const target = await loadStagedTarget(ctx, name);
  if (!target) return loadInstalledRevision(ctx, name);
  // The installed revision must be approvable before a staged upgrade can take its place.
  const [current] = await ctx.approvals.decisions(name);
  if (current && reviewInstallFirst(current, (await ctx.isolation.replicaPlacements()).get(name))) {
    return loadInstalledRevision(ctx, name);
  }
  const revision = await loadTargetRevision(ctx, name, target);
  return {
    ...revision,
    candidateGeneration: target.installGeneration,
    approvalScope: target.required ? { mode: "all" } : revision.approvalScope,
  };
}

export async function loadInventoryCandidate(
  ctx: PermissionsContext,
  name: string,
  reviewAfterInstall: boolean,
): Promise<PermissionInventoryEntry["candidate"]> {
  const target = await loadStagedTarget(ctx, name);
  if (!target) return null;
  const candidate = {
    version: target.version,
    sha512: target.sha512,
    ...(reviewAfterInstall && { reviewAfterInstall: true as const }),
  };
  try {
    await loadTargetRevision(ctx, name, target);
    return candidate;
  } catch (error) {
    if (error instanceof ApiError && error.code === "extension.permission_review_unavailable")
      return { ...candidate, unavailable: "unreadable" };
    throw error;
  }
}

async function loadStagedTarget(ctx: PermissionsContext, name: string) {
  const target = await ctx.kdb.db
    .selectFrom("extension_installs as i")
    .innerJoin("extension_packages as current", "current.sha256", "i.sha256")
    .innerJoin("extension_packages as p", (j) =>
      j
        .onRef("p.name", "=", "i.name")
        .onRef("p.version", "=", "i.candidate_version")
        .onRef("p.sha512", "=", "i.candidate_sha512")
        .onRef("p.package_name", "=", "current.package_name"),
    )
    .select([
      "p.version",
      "p.sha512",
      "p.sha256",
      "current.sha512 as installedDigest",
      "i.version as installedVersion",
      "i.catalog_item_id as catalogItemId",
      "i.install_generation as installGeneration",
      "i.required",
    ])
    .where("i.name", "=", name)
    .executeTakeFirst();
  if (
    !target ||
    supersedesCandidate(
      { version: target.installedVersion, sha512: target.installedDigest },
      target,
    )
  )
    return undefined;
  return target;
}

/** The install's current revision, read for a review (outside any transaction). */
export async function loadInstalledRevision(
  ctx: PermissionsContext,
  name: string,
  publisher?: PublisherEvidence | undefined,
): Promise<InstalledRevision> {
  const db = ctx.kdb.db;
  const row = await db
    .selectFrom("extension_installs as i")
    .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
    .select(["i.version", "i.sha256", "i.catalog_item_id", "i.required", "p.sha512"])
    .where("i.name", "=", name)
    .executeTakeFirst();
  if (!row) throw notFound(name);
  if (row.sha512 === null) {
    throw unavailable(name, "its package digest is not recorded yet; retry shortly");
  }
  let pkg: ExtensionPackage;
  try {
    pkg = await readExtensionPackage(await ctx.blobs.get(row.sha256), {
      maxBytes: ctx.config.get().packages.maxBytes,
      hostSdkVersion: SDK_VERSION,
    });
  } catch {
    throw unavailable(name, "its stored package cannot be read");
  }
  return {
    revision: { plugin: name, version: row.version, sha512: row.sha512 },
    sha256: row.sha256,
    pkg,
    set: permissionSetOfPackage(pkg),
    catalogItemId: row.catalog_item_id,
    approvalScope: row.required ? { mode: "all" } : await loadItemScope(ctx, row.catalog_item_id),
    publisher: publisher ?? (await loadPublisherEvidence(ctx, row.catalog_item_id, row.sha256)),
  };
}

/**
 * A revision of the named extension that is not installed yet, read for a review as
 * {@link loadInstalledRevision} reads the installed one: the catalog item update previews the
 * review its target gets once installed (#1512).
 */
export async function loadTargetRevision(
  ctx: PermissionsContext,
  name: string,
  target: { version: string; sha256: string; catalogItemId: string | null },
  publisher?: PublisherEvidence | undefined,
): Promise<InstalledRevision> {
  const row = await ctx.kdb.db
    .selectFrom("extension_packages")
    .select("sha512")
    .where("sha256", "=", target.sha256)
    .executeTakeFirst();
  if (!row) throw unavailable(name, "the target revision's package is not stored");
  if (row.sha512 === null) {
    throw unavailable(name, "its package digest is not recorded yet; retry shortly");
  }
  let pkg: ExtensionPackage;
  try {
    pkg = await readExtensionPackage(await ctx.blobs.get(target.sha256), {
      maxBytes: ctx.config.get().packages.maxBytes,
      hostSdkVersion: SDK_VERSION,
    });
  } catch {
    throw unavailable(name, "its stored package cannot be read");
  }
  return {
    revision: { plugin: name, version: target.version, sha512: row.sha512 },
    sha256: target.sha256,
    pkg,
    set: permissionSetOfPackage(pkg),
    catalogItemId: target.catalogItemId,
    approvalScope: await loadItemScope(ctx, target.catalogItemId),
    publisher: publisher ?? (await loadPublisherEvidence(ctx, target.catalogItemId, target.sha256)),
  };
}

/** The catalog item's scope; an install outside the catalog is deployment-wide (`all`). */
export async function loadItemScope(
  ctx: PermissionsContext,
  itemId: string | null,
): Promise<ApprovalScope> {
  if (itemId === null) return { mode: "all" };
  const item = await ctx.kdb.db
    .selectFrom("catalog_items")
    .select(["scope", "builtin"])
    .where("id", "=", itemId)
    .executeTakeFirst();
  if (item === undefined || item.builtin) return { mode: "all" };
  if (item.scope !== "named") return { mode: item.scope };
  // org-filter: deployment-wide: the item's whole named list (spans orgs), keyed by its id
  const orgs = await asPlatform("read the named scope of an install's catalog item", () =>
    ctx.kdb.db
      .selectFrom("catalog_item_scope_orgs")
      .select("org_id")
      .where("item_id", "=", itemId)
      .orderBy("org_id")
      .execute(),
  );
  return { mode: "named", orgs: orgs.map((r) => r.org_id) };
}

/**
 * A revision's publisher evidence as the catalog recorded it for that package: the official
 * proof (the official identity), an official revision under the pin-only policy (`pin_only`,
 * #1368), else `none` (the review shows it; continuity needs a verified publisher). Read from the
 * version row itself, so a disabled install and a revision not installed yet read the same
 * evidence as an enabled install.
 */
export async function loadPublisherEvidence(
  ctx: PermissionsContext,
  itemId: string | null,
  sha256: string,
  requireCurrentProofFor?: string,
): Promise<PublisherEvidence> {
  if (itemId === null) return { evidence: "none" };
  // by the package, not the version: a re-import recorded as `<version>+git.<sha12>` installs
  // under the package's own version
  const row = await ctx.kdb.db
    .selectFrom("catalog_items as c")
    .innerJoin("catalog_item_versions as v", "v.item_id", "c.id")
    .select(["c.marketplace_id", "v.source", "v.source_detail"])
    .where("c.id", "=", itemId)
    .where("v.extension_sha256", "=", sha256)
    .orderBy("v.imported_at", "desc")
    .executeTakeFirst();
  if (row?.marketplace_id !== OFFICIAL_MARKETPLACE_ID || row.source !== "marketplace") {
    return { evidence: "none" };
  }
  const proof = (row.source_detail as { publisherProof?: unknown } | null)?.publisherProof;
  if (proof != null) {
    return { evidence: "verified", identity: officialPublisherIdentity() };
  }
  if ((await officialPublisherProofMode(ctx.kdb.db)) === "pin-only") {
    return { evidence: "pin_only" };
  }
  if (requireCurrentProofFor !== undefined) {
    throw new ApiError(
      "extension.permission_review_blocked",
      `The official catalog requires publisher proof for ${requireCurrentProofFor}. Verify the publisher proof and review the extension again.`,
    );
  }
  return { evidence: "none" };
}
