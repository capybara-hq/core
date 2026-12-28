import { createHash } from "node:crypto";
import { ApiError } from "../../errors.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { canonicalJson } from "../config-hash.js";
import type { PluginInstallLock } from "../locks.js";
import type {
  PermissionGrantSummary,
  PermissionInventoryEntry,
  PermissionRestorationReview,
} from "../permissions.schemas.js";
import { STORAGE_PLUGIN } from "../personal-storage.js";
import {
  canRestoreRevisionKeys,
  effectiveRealms,
  isLive,
  type RevisionGrant,
  type RevisionIdentity,
} from "../revision-grants.js";
import type { RevisionReview } from "../revision-review.js";
import { classifyKey, revocationView } from "../revocation-leases.js";

/** The web page where a person confirms the installed revision's permission review. */
export const permissionConfirmUrl = (name: string) =>
  `/admin/plugins/extensions/${encodeURIComponent(name)}/permissions`;

/** Review the install first only if consent can unblock that revision. */
export function reviewInstallFirst(
  decision: PermissionInventoryEntry["decision"],
  placements: PermissionInventoryEntry["placements"] = [],
): boolean {
  return (
    ["missing_grant", "awaiting_acknowledgement", "realm_uncovered", "auto_refused"].includes(
      decision.status,
    ) &&
    decision.missingPurposes.length === 0 &&
    !placements.some(
      (p) => p.version === decision.revision.version && p.placement === "unavailable",
    )
  );
}

export const notFound = (name: string) =>
  new ApiError("extension.not_found", `Extension ${name} is not installed`);

export const unavailable = (name: string, why: string) =>
  new ApiError(
    "extension.permission_review_unavailable",
    `The permission review of extension ${name} is not available: ${why}`,
  );

export const stale = (name: string) =>
  new ApiError(
    "extension.permission_review_stale",
    `The permission review of extension ${name} is out of date (its revision, the approved grant, the host isolation or the scope changed); review it again`,
  );

export function restoreBlocked(name: string, reason: string): ApiError {
  return new ApiError(
    "extension.permission_review_blocked",
    `Permissions of ${name} cannot be restored: ${reason}. Review the extension again.`,
    [{ reason }],
  );
}

/** Called within the authorized transaction before the revoke reads the live grant. */
export async function lockRevocationGeneration(
  kdb: KernelDb,
  installLock: PluginInstallLock,
  revision: RevisionIdentity,
  generation: number | undefined,
  personalHost: boolean,
  allowWhole = false,
) {
  if (revision.plugin !== STORAGE_PLUGIN && generation === undefined) return;
  // Serialize a reopen with this comparison. A replacement may have removed
  // the personal marker, so an omitted generation must also check history.
  await installLock.lock(revision.plugin);
  const grants = kdb.db
    .selectFrom("extension_revision_grants")
    .where("plugin", "=", revision.plugin)
    .where("version", "=", revision.version)
    .where("sha512", "=", revision.sha512);
  if (
    generation === undefined &&
    !personalHost &&
    !(await grants
      .select("generation")
      .where("personal_storage", "is not", null)
      .executeTakeFirst())
  )
    return;
  const current = await grants
    .select(["generation", "state"])
    .orderBy("generation", "desc")
    .limit(1)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (
    !current ||
    generation !== current.generation ||
    (!isLive(current.state) && !(allowWhole && current.state === "revoked"))
  )
    throw new ApiError(
      "extension.permission_review_stale",
      "Read the current grant generation from the extension permission inventory before revoking.",
    );
}

export function grantSummary(grant: RevisionGrant): PermissionGrantSummary {
  const view = revocationView(grant);
  return {
    generation: grant.generation,
    state: grant.state,
    source: grant.source,
    authority: grant.authority,
    publisherEvidence: grant.publisherEvidence,
    approvalScope: {
      mode: grant.approvalScope.mode,
      orgs: grant.approvalScope.mode === "named" ? [...grant.approvalScope.orgs] : [],
    },
    realms: grant.state === "revoked" || grant.state === "retired" ? {} : effectiveRealms(grant),
    serving: view.serving,
    withdrawn: view.withdrawn,
    reviewHash: grant.reviewHash,
    approvedBy: grant.approvedBy,
    approvedAt: grant.approvedAt.toISOString(),
  };
}

export function restorationBlock(review: RevisionReview): string | undefined {
  return review.blockKind === "carried_revocations" ? undefined : review.blocked;
}

export function restorationReview(
  grant: RevisionGrant | undefined,
): PermissionRestorationReview | undefined {
  if (!grant || !canRestoreRevisionKeys(grant)) return undefined;
  const disabledKeys = [...grant.disabledKeys].sort();
  const choices = disabledKeys
    .filter((key) => !grant.retiredKeys.includes(key))
    .map((key) => {
      const kind = classifyKey(key);
      return kind.kind === "full_access" ? { key, realm: kind.realm } : { key };
    });
  if (choices.length === 0) return undefined;
  const { revision, generation } = grant;
  const hash = createHash("sha256")
    .update(
      canonicalJson({ revision, generation, disabledKeys, choices, review: grant.reviewHash }),
    )
    .digest("hex");
  return { hash: `restore:v1:${hash}`, generation, disabledKeys, choices };
}
