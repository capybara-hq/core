import { oweDeployedExtensionSync } from "../../catalog/effect-work.js";
import { refuseTokenGrantConfirmation } from "../ack-token.js";
import { canonicalJson } from "../config-hash.js";
import type { PermissionApproveResult } from "../permissions.schemas.js";
import { installedStorage } from "../personal-storage.js";
import type { ApprovalScope } from "../revision-grants.js";
import {
  assertReviewConfirmable,
  checkAcknowledgement,
  type FullAccessAcknowledgement,
  type RevisionReview,
} from "../revision-review.js";
import { stale } from "./helpers.js";
import {
  assertAlwaysOnApprovalScope,
  forApprovalScope,
  loadInstalledRevision,
  loadPublisherEvidence,
  loadReviewableRevision,
  prepareRevisionReview,
} from "./revisions.js";
import type { InstalledRevision, PermissionsContext, PreparedApproval } from "./types.js";

export async function validateSuperAdminApproval(
  ctx: PermissionsContext,
  name: string,
  body: {
    revision: { version: string; sha512: string };
    reviewHash: string;
    approvalScope?: ApprovalScope | undefined;
    fullAccessAcknowledgement?: FullAccessAcknowledgement | undefined;
  },
  opts: { actorTokenId?: string } = {},
): Promise<{ installed: InstalledRevision; prepared: RevisionReview }> {
  refuseTokenGrantConfirmation(opts.actorTokenId, body.fullAccessAcknowledgement);
  const current = await loadReviewableRevision(ctx, name);
  const installed = await forApprovalScope(ctx, current, body.approvalScope);
  if (
    installed.revision.version !== body.revision.version ||
    installed.revision.sha512 !== body.revision.sha512
  ) {
    throw stale(name);
  }
  const prepared = await prepareRevisionReview(ctx, installed, false);
  if (prepared.hash !== body.reviewHash) throw stale(name);
  assertReviewConfirmable(prepared);
  checkAcknowledgement(prepared, body.fullAccessAcknowledgement);
  return { installed, prepared };
}

export async function validateOperatorApproval(
  ctx: PermissionsContext,
  name: string,
  body: {
    revision: { version: string; sha512: string };
    reviewHash: string;
    fullAccessAcknowledgement?: FullAccessAcknowledgement | undefined;
  },
): Promise<{ installed: InstalledRevision; prepared: RevisionReview }> {
  const installed = await loadReviewableRevision(ctx, name);
  if (
    installed.revision.version !== body.revision.version ||
    installed.revision.sha512 !== body.revision.sha512
  ) {
    throw stale(name);
  }
  const prepared = await prepareRevisionReview(ctx, installed, true);
  if (prepared.hash !== body.reviewHash) throw stale(name);
  assertReviewConfirmable(prepared);
  checkAcknowledgement(prepared, body.fullAccessAcknowledgement);
  return { installed, prepared };
}

/**
 * A person's approval of the install's current revision, prepared outside a transaction for a
 * caller that writes it inside its own (`approvePrepared`): the catalog item update after
 * its extension step (#1512). Bind the review from before installation to the installed package.
 * The approval transaction checks the review again under the install lock.
 */
export async function prepareRevisionApproval(
  ctx: PermissionsContext,
  name: string,
  sha256: string,
  ack: FullAccessAcknowledgement,
  prepared: RevisionReview,
): Promise<PreparedApproval> {
  const installed = await loadInstalledRevision(ctx, name, prepared.publisher);
  if (
    installed.sha256 !== sha256 ||
    installed.revision.plugin !== prepared.revision.plugin ||
    installed.revision.version !== prepared.revision.version ||
    installed.revision.sha512 !== prepared.revision.sha512
  ) {
    throw stale(name);
  }
  assertReviewConfirmable(prepared);
  checkAcknowledgement(prepared, ack);
  return { installed, prepared, ack };
}

export async function confirmApprovalInTx(
  ctx: PermissionsContext,
  actor: string | null,
  installed: InstalledRevision,
  prepared: RevisionReview,
  ack: FullAccessAcknowledgement | undefined,
  opts: { actorTokenId?: string; scopeReview?: boolean },
  operator = false,
): Promise<PermissionApproveResult["grant"]> {
  const name = installed.revision.plugin;
  // still a super admin, under the lock the role changes take (the operator has no account)
  if (actor !== null) await ctx.adminLock.lockAndAuthorize(actor);
  // The item row precedes the install lock, as in a catalog scope write.
  if (opts.scopeReview) {
    const id = installed.catalogItemId;
    if (id === null) throw stale(name);
    const item = await ctx.kdb.db
      .selectFrom("catalog_items")
      .select("id")
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!item) throw stale(name);
  }
  // the same lock as an install: the revision cannot move while its grant is recorded
  await ctx.installLock.lock(name);
  const now = await ctx.kdb.db
    .selectFrom("extension_installs")
    .select([
      "sha256",
      "catalog_item_id",
      "desired_state",
      "candidate_version",
      "candidate_sha512",
      "install_generation",
    ])
    .where("name", "=", name)
    // Replica promotion locks this row before reading and locking the live grant.
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (
    !now ||
    (installed.candidateGeneration !== undefined
      ? now.install_generation !== installed.candidateGeneration ||
        now.candidate_version !== installed.revision.version ||
        now.candidate_sha512 !== installed.revision.sha512 ||
        prepared.consent.kind === "continuity"
      : now.sha256 !== installed.sha256) ||
    (opts.scopeReview && now.catalog_item_id !== installed.catalogItemId)
  ) {
    throw stale(name);
  }
  await assertAlwaysOnApprovalScope(ctx, { ...installed, catalogItemId: now.catalog_item_id });
  const publisher = await loadPublisherEvidence(ctx, now.catalog_item_id, installed.sha256, name);
  if (canonicalJson(publisher) !== canonicalJson(prepared.publisher)) throw stale(name);
  const outcome = await ctx.reviews.confirm({
    actor,
    actorTokenId: opts.actorTokenId,
    prepared,
    personalStorage: installed.candidateGeneration
      ? undefined
      : await installedStorage(ctx.kdb, ctx.blobs, ctx.config.get(), installed.revision),
    pkg: installed.pkg,
    set: installed.set,
    approvalScope: installed.approvalScope,
    ack,
    operator,
    requireConfirmable: true,
    replaceScope: true,
  });
  if (outcome === "stale") throw stale(name);
  if (!installed.candidateGeneration && outcome.status !== "skipped") {
    // the granted revision becomes the install's approved one (continuity's source later)
    await ctx.grants.promote(installed.revision);
    // a new grant of an enabled extension lets replicas load it: a deploy, which owes its
    // plugin's scope sync
    if (outcome.status !== "kept" && now.desired_state === "enabled") {
      await oweDeployedExtensionSync(ctx.outbox, ctx.kdb.db, name);
    }
  }
  return outcome;
}
