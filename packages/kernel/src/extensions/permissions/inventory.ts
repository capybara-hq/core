import type { PublisherEvidence } from "../../catalog/provenance.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { readDeploymentPrivateEndpointGaps } from "../../net/private-endpoint-preflight.js";
import { type PrivateEndpointReview, privateEndpointReview } from "../../net/private-endpoints.js";
import { placementHost } from "../execution-realm.js";
import { supersedesCandidate } from "../install-candidate.js";
import { personalStorageStatus } from "../isolated/status.js";
import { testIsolatedPointsFor } from "../isolation-test-seam.js";
import { reviewPackageClient } from "../package.js";
import { permissionKeys } from "../permission-set.js";
import { migrationWarnings, type PackageWarning } from "../permission-view.js";
import type {
  IsolationStatus,
  PermissionInventory,
  PermissionInventoryEntry,
  PermissionReviewView,
} from "../permissions.schemas.js";
import type { PersonalStorageIdentity } from "../personal-storage.js";
import type { ApprovalScope } from "../revision-grants.js";
import { type RevisionReview, revisionPlacement } from "../revision-review.js";
import { cleanupInventory } from "../storage-cleanup-withdrawal.js";
import {
  grantSummary,
  permissionConfirmUrl,
  restorationBlock,
  restorationReview,
  reviewInstallFirst,
} from "./helpers.js";
import {
  forApprovalScope,
  loadInventoryCandidate,
  loadItemScope,
  loadReviewableRevision,
  loadTargetRevision,
  prepareRevisionReview,
} from "./revisions.js";
import type { PermissionsContext } from "./types.js";

/** Every install record with its admission decision, grants and placements. */
export async function readPermissionInventory(
  ctx: PermissionsContext,
): Promise<PermissionInventory> {
  const db = ctx.kdb.db;
  const rows = await db
    .selectFrom("extension_installs as i")
    .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
    .select([
      "i.name",
      "i.version",
      "i.source",
      "i.required",
      "i.catalog_item_id",
      "i.approved_version",
      "i.approved_sha512",
      "i.approved_generation",
      "i.candidate_version",
      "i.candidate_sha512",
      "p.sha512",
    ])
    .orderBy("i.name")
    .execute();
  const decisions = new Map((await ctx.approvals.decisions()).map((d) => [d.revision.plugin, d]));
  const placements = await ctx.isolation.replicaPlacements();
  const entries: PermissionInventoryEntry[] = [];
  for (const row of rows) {
    const decision = decisions.get(row.name);
    if (!decision) continue;
    const own =
      row.sha512 === null
        ? undefined
        : await ctx.grants.get({ plugin: row.name, version: row.version, sha512: row.sha512 });
    const approvedIsOther =
      row.approved_version !== null &&
      row.approved_sha512 !== null &&
      row.approved_generation !== null &&
      row.approved_sha512 !== row.sha512;
    entries.push({
      plugin: row.name,
      revision: { version: row.version, sha512: row.sha512 },
      source: row.source,
      catalogItemId: row.catalog_item_id,
      required: row.required,
      status: decision.status,
      decision,
      grant: own ? grantSummary(own) : null,
      approved: approvedIsOther
        ? {
            version: row.approved_version as string,
            sha512: row.approved_sha512 as string,
            generation: row.approved_generation as number,
          }
        : null,
      candidate:
        row.candidate_version &&
        row.candidate_sha512 &&
        !supersedesCandidate(row, {
          version: row.candidate_version,
          sha512: row.candidate_sha512,
        })
          ? await loadInventoryCandidate(
              ctx,
              row.name,
              reviewInstallFirst(decision, placements.get(row.name)),
            )
          : null,
      placements: placements.get(row.name) ?? [],
    });
  }
  const policy = await ctx.cleanupPolicy.current();
  return {
    ...(policy && { storageCleanup: cleanupInventory(policy) }),
    entries,
    missingRequired: entries
      .filter((e) => e.required && !e.decision.wouldServe)
      .map((e) => e.plugin),
  };
}

/**
 * The permission review of the install's current revision; `operator`: as the operator approves
 * it from the CLI (`capybara extensions approve`, authority `operator`).
 */
export async function readPermissionReview(
  ctx: PermissionsContext,
  name: string,
  opts: { operator?: boolean; approvalScope?: ApprovalScope } = {},
): Promise<PermissionReviewView> {
  const current = await loadReviewableRevision(ctx, name);
  const installed = await forApprovalScope(ctx, current, opts.approvalScope);
  const scopeOrgNames =
    opts.approvalScope !== undefined && installed.approvalScope.mode === "named"
      ? (
          await ctx.kdb.db
            .selectFrom("orgs")
            .select("name")
            .where("id", "in", [...installed.approvalScope.orgs])
            .where("deleted_at", "is", null)
            .orderBy("name")
            .execute()
        ).map((org) => org.name)
      : undefined;
  const review = await prepareRevisionReview(ctx, installed, opts.operator === true);
  const restoration =
    restorationBlock(review) !== undefined || opts.operator || opts.approvalScope !== undefined
      ? undefined
      : restorationReview(await ctx.grants.get(installed.revision));
  const client = reviewPackageClient(installed.pkg);
  return {
    plugin: name,
    revision: { version: installed.revision.version, sha512: installed.revision.sha512 },
    review: {
      hash: review.hash,
      consent: review.consent,
      acknowledge: review.acknowledge,
      ...(review.blocked !== undefined && { blocked: review.blocked }),
      display: review.display,
    },
    ...(restoration !== undefined && { restoration }),
    confirmUrl: permissionConfirmUrl(name),
    ...(scopeOrgNames !== undefined && { scopeOrgNames }),
    ...(client !== undefined && { clientFiles: client.files }),
    isolation: await ctx.isolation.deployment(),
    placement: revisionPlacement(
      installed.pkg,
      installed.set,
      placementHost(await ctx.isolation.hostIsolation(), review.display.personalStorage),
      testIsolatedPointsFor(ctx.appOptions, name),
    ),
    ...(review.display.personalStorage && {
      personalStorage: await readLocalStorageStatus(ctx, review.display.personalStorage),
    }),
    privateEndpoints: privateEndpointReview(
      name,
      permissionKeys(installed.set),
      ctx.config.get().net.privateEndpoints ?? {},
    ),
  };
}

/**
 * The permission review a revision gets once installed, before it is (the catalog item update's
 * preview, #1512): what a full-access acknowledgement for that update must name.
 */
export async function readTargetReview(
  ctx: PermissionsContext,
  name: string,
  target: { version: string; sha256: string; catalogItemId: string },
  opts: { publisher?: PublisherEvidence | undefined } = {},
): Promise<
  RevisionReview & { warnings: PackageWarning[]; privateEndpoints: PrivateEndpointReview }
> {
  const revision = await loadTargetRevision(ctx, name, target, opts.publisher);
  const review = await prepareRevisionReview(ctx, revision, false);
  // the target's risky migration statements, which the person reads before acknowledging (the
  // confirm page shows the installed revision's the same way)
  const warnings = migrationWarnings(revision.pkg.migrationSql, revision.pkg.section.manifest.name);
  // the private endpoint aliases as this deployment configures them (display, not hashed)
  const privateEndpoints = privateEndpointReview(
    name,
    permissionKeys(revision.set),
    ctx.config.get().net.privateEndpoints ?? {},
  );
  return { ...review, warnings, privateEndpoints };
}

/** Loads the update target once, so its review can be rebuilt under the install lock. */
export async function createTargetReviewLoader(
  ctx: PermissionsContext,
  name: string,
  target: { version: string; sha256: string; catalogItemId: string },
  opts: { publisher?: PublisherEvidence | undefined } = {},
): Promise<() => Promise<RevisionReview>> {
  const revision = await loadTargetRevision(ctx, name, target, opts.publisher);
  return async () =>
    prepareRevisionReview(
      ctx,
      { ...revision, approvalScope: await loadItemScope(ctx, target.catalogItemId) },
      false,
    );
}

async function readLocalStorageStatus(ctx: PermissionsContext, expected?: PersonalStorageIdentity) {
  const active = ctx.registry.current("object-store-s3");
  const generation = active?.personalStorageGeneration;
  if (
    !active?.personalStorage ||
    generation === undefined ||
    !(await active.confirmPersonalStorage(generation).catch(() => false)) ||
    ctx.registry.current("object-store-s3") !== active
  )
    return personalStorageStatus(undefined);
  return personalStorageStatus(active, expected);
}

/** The general supervisor and the current replica's fixed store are independent. */
export async function readIsolationStatus(ctx: PermissionsContext): Promise<IsolationStatus> {
  const { state, replicas, paused } = await ctx.isolation.replicas();
  if (state === "not_configured")
    return {
      state,
      ...(ctx.config.get().extensionHost.personalStorage && {
        personalStorage: await readLocalStorageStatus(ctx),
      }),
    };
  // org-filter: deployment-wide: the installed brokered pins and enabled extensions' config
  const privateEndpointGaps = await asPlatform("read the private endpoint gaps", () =>
    readDeploymentPrivateEndpointGaps(
      ctx.kdb.db,
      ctx.config.get(),
      (plugin) => ctx.registry.current(plugin)?.isolated === false,
    ),
  );
  return { state, replicas, paused, privateEndpointGaps };
}
