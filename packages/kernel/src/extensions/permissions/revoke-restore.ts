import { oweDeployedExtensionSync } from "../../catalog/effect-work.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { canonicalJson } from "../config-hash.js";
import type {
  CleanupWithdrawal,
  PermissionRestoreInput,
  PermissionRestoreResult,
  PermissionRevokeInput,
  PermissionRevokeResult,
} from "../permissions.schemas.js";
import { STORAGE_PLUGIN } from "../personal-storage.js";
import {
  effectiveKeys,
  effectiveRealms,
  isLive,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "../revision-grants.js";
import { checkAcknowledgement } from "../revision-review.js";
import type { ExtensionRevocations, RevocationOutcome } from "../revocation.js";
import { revocationView } from "../revocation-leases.js";
import { CleanupFenceError } from "../storage-cleanup-policy.js";
import { cleanupInventory, withdrawalMode } from "../storage-cleanup-withdrawal.js";
import {
  grantSummary,
  lockRevocationGeneration,
  restorationBlock,
  restorationReview,
  restoreBlocked,
  stale,
} from "./helpers.js";
import {
  loadInstalledRevision,
  loadItemScope,
  loadPublisherEvidence,
  prepareRevisionReview,
} from "./revisions.js";
import type { InstalledRevision, PermissionsContext } from "./types.js";

export function translateRevocationError(err: unknown, name: string, version: string): never {
  if (err instanceof CleanupFenceError)
    throw new ApiError(
      "extension.permission_review_stale",
      "Read the current storage cleanup binding from the permission inventory before revoking.",
    );
  if (err instanceof RevisionGrantError) {
    if (err.code === "unknown_keys") {
      throw new ApiError("extension.permission_keys_unknown", err.message);
    }
    if (err.code === "not_found" || err.code === "terminal" || err.code === "not_live") {
      throw new ApiError(
        "extension.permission_grant_not_found",
        `Extension ${name} ${version} has no live grant to revoke`,
      );
    }
    if (err.code === "invalid") throw new ApiError("validation_failed", err.message);
    throw new ApiError(
      "extension.permission_review_stale",
      `The grant of extension ${name} ${version} changed while it was being revoked; read the inventory and revoke again`,
    );
  }
  throw err;
}

export function formatRevocationResult(
  name: string,
  body: PermissionRevokeInput,
  outcome: RevocationOutcome & { cleanup?: CleanupWithdrawal },
): PermissionRevokeResult {
  return {
    plugin: name,
    revision: body.revision,
    grant: grantSummary(outcome.grant),
    withdrawn: outcome.withdrawn,
    fullAccess: outcome.view.fullAccess,
    ...(outcome.cleanup && { cleanup: outcome.cleanup }),
  };
}

/** The revocation under the super admin re-check, in one transaction. */
export async function executeRevokeInTx(
  ctx: PermissionsContext,
  actor: string,
  revision: RevisionIdentity,
  body: PermissionRevokeInput,
  by: Parameters<ExtensionRevocations["revoke"]>[1],
): Promise<RevocationOutcome & { cleanup?: CleanupWithdrawal }> {
  await ctx.adminLock.lockAndAuthorize(actor);
  const { keys, generation } = body;
  await lockRevocationGeneration(
    ctx.kdb,
    ctx.installLock,
    revision,
    generation,
    ctx.config.get().extensionHost.personalStorage,
    body.cleanup?.state === "whole",
  );
  const p =
    revision.plugin === STORAGE_PLUGIN && (keys || body.cleanup)
      ? await ctx.cleanupPolicy.current()
      : undefined;
  const mode = withdrawalMode(revision.plugin, body, p);
  if (mode === "ordinary")
    return keys
      ? ctx.revocations.revokeKeys(revision, keys, by)
      : ctx.revocations.revoke(revision, by);
  if (!p) throw new CleanupFenceError();
  const before = await ctx.grants.get(revision);
  if (
    !before ||
    before.generation !== generation ||
    (p.state === "whole"
      ? before.state !== "revoked" || before.revokedByKeys
      : !isLive(before.state))
  )
    throw new CleanupFenceError();
  let outcome: RevocationOutcome;
  let result: Omit<CleanupWithdrawal, "fenced">;
  if (mode === "alias") {
    if (!keys || before.disabledKeys.includes(keys[0] ?? "")) throw new CleanupFenceError();
    outcome = await ctx.revocations.revokeKeys(revision, keys, by);
    result = await ctx.cleanupPolicy.finishAliasWithdrawal(p);
  } else {
    outcome = { grant: before, view: revocationView(before), withdrawn: [] };
    result = await ctx.cleanupPolicy.withdraw(p);
  }
  const cleanup = { fenced: true, ...result } as const;
  await audit(ctx.kdb.db, {
    actorAccountId: actor,
    ...(by.tokenId && { actorTokenId: by.tokenId }),
    action: "extension.storage_cleanup_revoked",
    target: revision.plugin,
    detail: {
      ...cleanupInventory(p),
      mode,
      reason: by.reason,
      oldEpoch: p.epoch,
      outcome: cleanup,
    },
  });
  return { ...outcome, cleanup };
}

export async function validateRestoreTarget(
  ctx: PermissionsContext,
  name: string,
  body: PermissionRestoreInput,
): Promise<InstalledRevision> {
  const installed = await loadInstalledRevision(ctx, name);
  if (
    installed.revision.version !== body.revision.version ||
    installed.revision.sha512 !== body.revision.sha512
  ) {
    throw stale(name);
  }
  return installed;
}

export async function executeRestoreInTx(
  ctx: PermissionsContext,
  actor: string,
  installed: InstalledRevision,
  body: PermissionRestoreInput,
): Promise<PermissionRestoreResult> {
  const { revision } = installed;
  const { plugin: name } = revision;
  await ctx.adminLock.lockAndAuthorize(actor);
  await ctx.installLock.lock(name);
  const install = await ctx.kdb.db
    .selectFrom("extension_installs as i")
    .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
    .select([
      "i.version",
      "i.sha256",
      "i.catalog_item_id",
      "i.desired_state",
      "i.required",
      "p.sha512",
    ])
    .where("i.name", "=", name)
    .forNoKeyUpdate("i")
    .executeTakeFirst();
  if (
    install?.version !== revision.version ||
    install.sha512 !== revision.sha512 ||
    install.sha256 !== installed.sha256
  ) {
    throw stale(name);
  }
  const current = await ctx.grants.get(revision);
  const review = restorationReview(current);
  if (
    !current ||
    !review ||
    review.hash !== body.reviewHash ||
    review.generation !== body.generation ||
    canonicalJson(review.disabledKeys) !== canonicalJson([...body.disabledKeys].sort())
  ) {
    throw stale(name);
  }
  const selected = new Set(body.keys);
  const choices = review.choices.filter(({ key }) => selected.has(key));
  if (choices.length !== selected.size) {
    throw new ApiError(
      "extension.permission_keys_unknown",
      "Restore only keys the review lists as revoked",
    );
  }
  const publisher = await loadPublisherEvidence(ctx, install.catalog_item_id, install.sha256, name);
  if (
    (current.publisherEvidence === "verified" &&
      (publisher.evidence !== "verified" ||
        canonicalJson(publisher.identity) !== canonicalJson(current.publisher))) ||
    (current.publisherEvidence === "pin_only" && publisher.evidence === "none")
  ) {
    throw restoreBlocked(name, "the recorded publisher evidence can no longer be confirmed");
  }
  const policy = await prepareRevisionReview(
    ctx,
    {
      ...installed,
      catalogItemId: install.catalog_item_id,
      publisher,
      approvalScope: install.required
        ? { mode: "all" }
        : await loadItemScope(ctx, install.catalog_item_id),
    },
    false,
  );
  const blocked = restorationBlock(policy);
  if (blocked !== undefined) throw restoreBlocked(name, blocked);
  checkAcknowledgement(
    {
      hash: review.hash,
      display: {
        authority: "super_admin",
        rows: policy.display.rows
          .filter((row) => choices.some((c) => c.key === row.key))
          .map((row) => ({ ...row, change: "regranted" as const })),
      },
      acknowledge: choices.flatMap(({ realm }) => (realm === undefined ? [] : [realm])),
    },
    body.fullAccessAcknowledgement,
  );
  let grant: RevisionGrant;
  try {
    grant = await ctx.grants.restoreKeys(
      revision,
      choices.map(({ key }) => key),
      actor,
      body,
    );
  } catch (err) {
    if (err instanceof RevisionGrantError && err.code === "conflict") throw stale(name);
    throw err;
  }
  const enabled = new Set(effectiveKeys(grant));
  const restored = choices.map(({ key }) => key).filter((key) => enabled.has(key));
  if (restored.length === 0) throw stale(name);
  const effective = effectiveRealms(grant);
  const realms = Object.fromEntries(
    choices.flatMap(({ key, realm }) =>
      realm !== undefined && restored.includes(key) && effective[realm] !== undefined
        ? [[realm, effective[realm]]]
        : [],
    ),
  );
  await audit(ctx.kdb.db, {
    actorAccountId: actor,
    action: "extension.permission_keys_restored",
    target: name,
    detail: {
      ...body.revision,
      generation: grant.generation,
      restored,
      ...(body.fullAccessAcknowledgement?.platformCredentialKeys && {
        platformCredentialKeys: body.fullAccessAcknowledgement.platformCredentialKeys,
      }),
      realms,
      reviewHash: review.hash,
    },
  });
  if (install.desired_state === "enabled" && current.state === "revoked") {
    await ctx.dbLogins.desireOnGrant(name);
    await oweDeployedExtensionSync(ctx.outbox, ctx.kdb.db, name);
  }
  return { plugin: name, revision: body.revision, grant: grantSummary(grant), restored };
}
