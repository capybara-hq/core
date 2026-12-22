import { createHash } from "node:crypto";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { assertOrgsExist } from "../catalog/catalog-items.js";
import { oweDeployedExtensionSync } from "../catalog/effect-work.js";
import { officialPublisherIdentity, type PublisherEvidence } from "../catalog/provenance.js";
import {
  OFFICIAL_MARKETPLACE_ID,
  officialPublisherProofMode,
} from "../catalog/publisher-policy.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_APP_OPTIONS, type KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import { readDeploymentPrivateEndpointGaps } from "../net/private-endpoint-preflight.js";
import { type PrivateEndpointReview, privateEndpointReview } from "../net/private-endpoints.js";
import { refuseTokenGrantConfirmation } from "./ack-token.js";
import { ExtensionAdmin } from "./admin-view.js";
import { ExtensionBlobs } from "./blobs.js";
import { canonicalJson } from "./config-hash.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { placementHost } from "./execution-realm.js";
import { supersedesCandidate } from "./install-candidate.js";
import { IsolationStatusReader, personalStorageStatus } from "./isolated/status.js";
import { testIsolatedPointsFor } from "./isolation-test-seam.js";
import { PluginInstallLock } from "./locks.js";
import {
  type ExtensionPackage,
  permissionSetOfPackage,
  readExtensionPackage,
  reviewPackageClient,
} from "./package.js";
import { type PermissionSet, permissionKeys } from "./permission-set.js";
import { migrationWarnings, type PackageWarning } from "./permission-view.js";
import type {
  CleanupWithdrawal,
  IsolationStatus,
  PermissionApproveResult,
  PermissionGrantSummary,
  PermissionInventory,
  PermissionInventoryEntry,
  PermissionRestorationReview,
  PermissionRestoreInput,
  PermissionRestoreResult,
  PermissionReviewView,
  PermissionRevokeInput,
  PermissionRevokeResult,
} from "./permissions.schemas.js";
import { installedStorage, STORAGE_PLUGIN } from "./personal-storage.js";
import { ExtensionRegistry } from "./registry.js";
import { ExtensionRevisionApprovals, scopeWider } from "./revision-approvals.js";
import {
  type ApprovalScope,
  canRestoreRevisionKeys,
  ExtensionRevisionGrants,
  effectiveKeys,
  effectiveRealms,
  isLive,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "./revision-grants.js";
import {
  assertReviewConfirmable,
  checkAcknowledgement,
  type FullAccessAcknowledgement,
  type RevisionReview,
  RevisionReviews,
  revisionPlacement,
} from "./revision-review.js";
import { ExtensionRevocations, type RevocationOutcome } from "./revocation.js";
import { classifyKey, revocationView } from "./revocation-leases.js";
import { CleanupFenceError, StorageCleanupPolicy } from "./storage-cleanup-policy.js";
import { cleanupInventory, withdrawalMode } from "./storage-cleanup-withdrawal.js";

/**
 * The extension permission routes (extension permission model plan task 1.4a; spec "Review,
 * updates and provenance", "Revocation, audit and people") and the isolation status (1.4j): the
 * inventory of every install record, the review of an install's current revision, a person's
 * approval of it (a revision grant, full access with one acknowledgement per realm), revocation
 * of keys or a whole grant, and the deployment-wide isolation status.
 *
 * Approval records the revision grant that admission reads. Revocation changes the grant and
 * the replica leases enforce the change.
 */

/** The web page where a person confirms the installed revision's permission review. */
export const permissionConfirmUrl = (name: string) =>
  `/admin/plugins/extensions/${encodeURIComponent(name)}/permissions`;

/** Review the install first only if consent can unblock that revision. */
function reviewInstallFirst(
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

const notFound = (name: string) =>
  new ApiError("extension.not_found", `Extension ${name} is not installed`);
const unavailable = (name: string, why: string) =>
  new ApiError(
    "extension.permission_review_unavailable",
    `The permission review of extension ${name} is not available: ${why}`,
  );
const stale = (name: string) =>
  new ApiError(
    "extension.permission_review_stale",
    `The permission review of extension ${name} is out of date (its revision, the approved grant, the host isolation or the scope changed); review it again`,
  );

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

function restoreBlocked(name: string, reason: string): ApiError {
  return new ApiError(
    "extension.permission_review_blocked",
    `Permissions of ${name} cannot be restored: ${reason}. Review the extension again.`,
    [{ reason }],
  );
}

/** An approval prepared by `prepareApproval`, written by `approvePrepared`. */
export interface PreparedApproval {
  installed: InstalledRevision;
  prepared: RevisionReview;
  ack: FullAccessAcknowledgement;
}

/** The installed revision of one install record, read for a review. */
export interface InstalledRevision {
  /** A review for an upgrade that has kept the serving package unchanged. */
  candidateGeneration?: string;
  revision: RevisionIdentity;
  sha256: string;
  catalogItemId: string | null;
  pkg: ExtensionPackage;
  set: PermissionSet;
  approvalScope: ApprovalScope;
  publisher: PublisherEvidence;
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

function restorationBlock(review: RevisionReview): string | undefined {
  return review.blockKind === "carried_revocations" ? undefined : review.blocked;
}

function restorationReview(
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

@Injectable()
export class ExtensionPermissions {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ExtensionBlobs) private readonly blobs: Pick<ExtensionBlobs, "get">,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(ExtensionRevisionApprovals)
    private readonly approvals: Pick<ExtensionRevisionApprovals, "decisions">,
    @Inject(RevisionReviews) private readonly reviews: RevisionReviews,
    @Inject(ExtensionRevocations) private readonly revocations: ExtensionRevocations,
    @Inject(StorageCleanupPolicy) private readonly cleanupPolicy: StorageCleanupPolicy,
    @Inject(IsolationStatusReader) private readonly isolation: IsolationStatusReader,
    @Inject(PluginInstallLock) private readonly installLock: PluginInstallLock,
    /** After an approval committed: the other replicas are told, this one reconciles. */
    @Inject(ExtensionAdmin)
    private readonly admin: Pick<ExtensionAdmin, "notifyApproved">,
    /** Approve and revoke re-check the super admin under the role lock. */
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    /** The plugin scope sync an approval of an enabled extension owes (it now loads). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add" | "addMany">,
    @Inject(ExtensionDbLogins) private readonly dbLogins: ExtensionDbLogins,
    /** Whether an extension runs in-process here (the private endpoint diagnosis). */
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "current">,
    /** Only for the isolation test seam (`testIsolatedPointsFor`); a test passes it, never config. */
    @Optional()
    @Inject(KERNEL_APP_OPTIONS)
    private readonly appOptions?: KernelIsolationTestSeams,
  ) {}

  /** Every install record with its admission decision, grants and placements. */
  async inventory(): Promise<PermissionInventory> {
    const db = this.kdb.db;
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
    const decisions = new Map(
      (await this.approvals.decisions()).map((d) => [d.revision.plugin, d]),
    );
    const placements = await this.isolation.replicaPlacements();
    const entries: PermissionInventoryEntry[] = [];
    for (const row of rows) {
      const decision = decisions.get(row.name);
      if (!decision) continue;
      const own =
        row.sha512 === null
          ? undefined
          : await this.grants.get({ plugin: row.name, version: row.version, sha512: row.sha512 });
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
            ? await this.inventoryCandidate(
                row.name,
                reviewInstallFirst(decision, placements.get(row.name)),
              )
            : null,
        placements: placements.get(row.name) ?? [],
      });
    }
    const policy = await this.cleanupPolicy.current();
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
  async review(
    name: string,
    opts: { operator?: boolean; approvalScope?: ApprovalScope } = {},
  ): Promise<PermissionReviewView> {
    const current = await this.reviewable(name);
    const installed = await this.forApprovalScope(current, opts.approvalScope);
    const scopeOrgNames =
      opts.approvalScope !== undefined && installed.approvalScope.mode === "named"
        ? (
            await this.kdb.db
              .selectFrom("orgs")
              .select("name")
              .where("id", "in", [...installed.approvalScope.orgs])
              .where("deleted_at", "is", null)
              .orderBy("name")
              .execute()
          ).map((org) => org.name)
        : undefined;
    const review = await this.prepare(installed, opts.operator === true);
    const restoration =
      restorationBlock(review) !== undefined || opts.operator || opts.approvalScope !== undefined
        ? undefined
        : restorationReview(await this.grants.get(installed.revision));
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
      isolation: await this.isolation.deployment(),
      placement: revisionPlacement(
        installed.pkg,
        installed.set,
        placementHost(await this.isolation.hostIsolation(), review.display.personalStorage),
        testIsolatedPointsFor(this.appOptions, name),
      ),
      ...(review.display.personalStorage && {
        personalStorage: await this.localStorageStatus(review.display.personalStorage),
      }),
      privateEndpoints: privateEndpointReview(
        name,
        permissionKeys(installed.set),
        this.config.get().net.privateEndpoints ?? {},
      ),
    };
  }

  /**
   * A person approves the review of the install's current revision: the revision grant (full
   * access needs `ack`). The revision must still be the one reviewed and the review must still
   * hash the same, else 409 `extension.permission_review_stale`; a blocked review is refused
   * (409 `extension.permission_review_blocked`).
   */
  async approve(
    actor: string,
    name: string,
    body: {
      revision: { version: string; sha512: string };
      reviewHash: string;
      approvalScope?: ApprovalScope | undefined;
      fullAccessAcknowledgement?: FullAccessAcknowledgement | undefined;
    },
    opts: { actorTokenId?: string } = {},
  ): Promise<PermissionApproveResult> {
    refuseTokenGrantConfirmation(opts.actorTokenId, body.fullAccessAcknowledgement);
    const current = await this.reviewable(name);
    const installed = await this.forApprovalScope(current, body.approvalScope);
    if (
      installed.revision.version !== body.revision.version ||
      installed.revision.sha512 !== body.revision.sha512
    ) {
      throw stale(name);
    }
    const prepared = await this.prepare(installed, false);
    if (prepared.hash !== body.reviewHash) throw stale(name);
    assertReviewConfirmable(prepared);
    checkAcknowledgement(prepared, body.fullAccessAcknowledgement);
    // one transaction: the super admin re-checked and the revision grant
    const grant = await this.approveIn(
      actor,
      installed,
      prepared,
      body.fullAccessAcknowledgement,
      { ...opts, ...(body.approvalScope !== undefined && { scopeReview: true }) },
      false,
    );
    if (!installed.candidateGeneration) await this.admin.notifyApproved(name);
    return {
      plugin: name,
      revision: { version: installed.revision.version, sha512: installed.revision.sha512 },
      grant,
    };
  }

  /**
   * The operator approves the review `review(name, { operator: true })` printed, from the CLI: an
   * `operator_cli` revision grant under the same checks (the revision, the review hash, one
   * acknowledgement per full-access realm); a blocked review is refused.
   */
  async approveAsOperator(
    name: string,
    body: {
      revision: { version: string; sha512: string };
      reviewHash: string;
      fullAccessAcknowledgement?: FullAccessAcknowledgement | undefined;
    },
  ): Promise<PermissionApproveResult["grant"]> {
    const installed = await this.reviewable(name);
    if (
      installed.revision.version !== body.revision.version ||
      installed.revision.sha512 !== body.revision.sha512
    ) {
      throw stale(name);
    }
    const prepared = await this.prepare(installed, true);
    if (prepared.hash !== body.reviewHash) throw stale(name);
    assertReviewConfirmable(prepared);
    checkAcknowledgement(prepared, body.fullAccessAcknowledgement);
    return this.approveIn(null, installed, prepared, body.fullAccessAcknowledgement, {}, true);
  }

  /**
   * The permission review a revision gets once installed, before it is (the catalog item update's
   * preview, #1512): what a full-access acknowledgement for that update must name.
   */
  async reviewTarget(
    name: string,
    target: { version: string; sha256: string; catalogItemId: string },
    opts: { publisher?: PublisherEvidence | undefined } = {},
  ): Promise<
    RevisionReview & { warnings: PackageWarning[]; privateEndpoints: PrivateEndpointReview }
  > {
    const revision = await this.revisionOf(name, target, opts.publisher);
    const review = await this.prepare(revision, false);
    // the target's risky migration statements, which the person reads before acknowledging (the
    // confirm page shows the installed revision's the same way)
    const warnings = migrationWarnings(
      revision.pkg.migrationSql,
      revision.pkg.section.manifest.name,
    );
    // the private endpoint aliases as this deployment configures them (display, not hashed)
    const privateEndpoints = privateEndpointReview(
      name,
      permissionKeys(revision.set),
      this.config.get().net.privateEndpoints ?? {},
    );
    return { ...review, warnings, privateEndpoints };
  }

  /** Loads the update target once, so its review can be rebuilt under the install lock. */
  async prepareTargetReview(
    name: string,
    target: { version: string; sha256: string; catalogItemId: string },
    opts: { publisher?: PublisherEvidence | undefined } = {},
  ): Promise<() => Promise<RevisionReview>> {
    const revision = await this.revisionOf(name, target, opts.publisher);
    return async () =>
      this.prepare(
        { ...revision, approvalScope: await this.itemScope(target.catalogItemId) },
        false,
      );
  }

  /**
   * A person's approval of the install's current revision, prepared outside a transaction for a
   * caller that writes it inside its own ({@link approvePrepared}): the catalog item update after
   * its extension step (#1512). Bind the review from before installation to the installed package.
   * The approval transaction checks the review again under the install lock.
   */
  async prepareApproval(
    name: string,
    sha256: string,
    ack: FullAccessAcknowledgement,
    prepared: RevisionReview,
  ): Promise<PreparedApproval> {
    const installed = await this.installed(name, prepared.publisher);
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

  /**
   * Writes a {@link prepareApproval} in the caller's transaction, as `approve` writes its own:
   * the super admin re-checked and the revision grant. A review that
   * no longer holds throws (409 `extension.permission_review_stale`), rolling the caller back. The
   * caller runs {@link notifyApproved} after its commit.
   */
  @Transactional({ propagation: "mandatory" })
  async approvePrepared(
    actor: string,
    approval: PreparedApproval,
    opts: { actorTokenId?: string } = {},
  ): Promise<PermissionApproveResult["grant"]> {
    return this.approveIn(actor, approval.installed, approval.prepared, approval.ack, opts, false);
  }

  /** The after-commit hint of an approval written by {@link approvePrepared}. */
  notifyApproved(name: string): Promise<void> {
    return this.admin.notifyApproved(name);
  }

  @Transactional()
  private async approveIn(
    actor: string | null,
    installed: InstalledRevision,
    prepared: RevisionReview,
    ack: FullAccessAcknowledgement | undefined,
    opts: { actorTokenId?: string; scopeReview?: boolean },
    operator = false,
  ): Promise<PermissionApproveResult["grant"]> {
    const name = installed.revision.plugin;
    // still a super admin, under the lock the role changes take (the operator has no account)
    if (actor !== null) await this.adminLock.lockAndAuthorize(actor);
    // The item row precedes the install lock, as in a catalog scope write.
    if (opts.scopeReview) {
      const id = installed.catalogItemId;
      if (id === null) throw stale(name);
      const item = await this.kdb.db
        .selectFrom("catalog_items")
        .select("id")
        .where("id", "=", id)
        .where("deleted_at", "is", null)
        .forUpdate()
        .executeTakeFirst();
      if (!item) throw stale(name);
    }
    // the same lock as an install: the revision cannot move while its grant is recorded
    await this.installLock.lock(name);
    const now = await this.kdb.db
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
    await this.assertAlwaysOnApprovalScope({ ...installed, catalogItemId: now.catalog_item_id });
    const publisher = await this.publisherOf(now.catalog_item_id, installed.sha256, name);
    if (canonicalJson(publisher) !== canonicalJson(prepared.publisher)) throw stale(name);
    const outcome = await this.reviews.confirm({
      actor,
      actorTokenId: opts.actorTokenId,
      prepared,
      personalStorage: installed.candidateGeneration
        ? undefined
        : await installedStorage(this.kdb, this.blobs, this.config.get(), installed.revision),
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
      await this.grants.promote(installed.revision);
      // a new grant of an enabled extension lets replicas load it: a deploy, which owes its
      // plugin's scope sync
      if (outcome.status !== "kept" && now.desired_state === "enabled") {
        await oweDeployedExtensionSync(this.outbox, this.kdb.db, name);
      }
    }
    return outcome;
  }

  /** Revokes keys of a revision's live grant, or the whole grant. */
  async revoke(
    actor: string,
    name: string,
    body: PermissionRevokeInput,
    opts: { actorTokenId?: string } = {},
  ): Promise<PermissionRevokeResult> {
    const revision = { plugin: name, ...body.revision };
    const by = {
      accountId: actor,
      ...(opts.actorTokenId !== undefined && { tokenId: opts.actorTokenId }),
      ...(body.reason !== undefined && { reason: body.reason }),
      ...(body.suspectedCompromise !== undefined && {
        suspectedCompromise: body.suspectedCompromise,
      }),
    };
    let outcome: RevocationOutcome & { cleanup?: CleanupWithdrawal };
    try {
      outcome = await this.revokeIn(actor, revision, body, by);
    } catch (err) {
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
            `Extension ${name} ${body.revision.version} has no live grant to revoke`,
          );
        }
        if (err.code === "invalid") throw new ApiError("validation_failed", err.message);
        throw new ApiError(
          "extension.permission_review_stale",
          `The grant of extension ${name} ${body.revision.version} changed while it was being revoked; read the inventory and revoke again`,
        );
      }
      throw err;
    }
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
  @Transactional()
  private async revokeIn(
    actor: string,
    revision: RevisionIdentity,
    body: PermissionRevokeInput,
    by: Parameters<ExtensionRevocations["revoke"]>[1],
  ): Promise<RevocationOutcome & { cleanup?: CleanupWithdrawal }> {
    await this.adminLock.lockAndAuthorize(actor);
    const { keys, generation } = body;
    await lockRevocationGeneration(
      this.kdb,
      this.installLock,
      revision,
      generation,
      this.config.get().extensionHost.personalStorage,
      body.cleanup?.state === "whole",
    );
    const p =
      revision.plugin === STORAGE_PLUGIN && (keys || body.cleanup)
        ? await this.cleanupPolicy.current()
        : undefined;
    const mode = withdrawalMode(revision.plugin, body, p);
    if (mode === "ordinary")
      return keys
        ? this.revocations.revokeKeys(revision, keys, by)
        : this.revocations.revoke(revision, by);
    if (!p) throw new CleanupFenceError();
    const before = await this.grants.get(revision);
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
      outcome = await this.revocations.revokeKeys(revision, keys, by);
      result = await this.cleanupPolicy.finishAliasWithdrawal(p);
    } else {
      outcome = { grant: before, view: revocationView(before), withdrawn: [] };
      result = await this.cleanupPolicy.withdraw(p);
    }
    const cleanup = { fenced: true, ...result } as const;
    await audit(this.kdb.db, {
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

  /** Restores keys of the reviewed installed revision and reconciles after the commit. */
  async restore(
    actor: string,
    name: string,
    body: PermissionRestoreInput,
  ): Promise<PermissionRestoreResult> {
    const installed = await this.installed(name);
    if (
      installed.revision.version !== body.revision.version ||
      installed.revision.sha512 !== body.revision.sha512
    ) {
      throw stale(name);
    }
    const result = await this.restoreIn(actor, installed, body);
    await this.admin.notifyApproved(name);
    return result;
  }

  @Transactional()
  private async restoreIn(
    actor: string,
    installed: InstalledRevision,
    body: PermissionRestoreInput,
  ): Promise<PermissionRestoreResult> {
    const { revision } = installed;
    const { plugin: name } = revision;
    await this.adminLock.lockAndAuthorize(actor);
    await this.installLock.lock(name);
    const install = await this.kdb.db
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
    const current = await this.grants.get(revision);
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
    const publisher = await this.publisherOf(install.catalog_item_id, install.sha256, name);
    if (
      (current.publisherEvidence === "verified" &&
        (publisher.evidence !== "verified" ||
          canonicalJson(publisher.identity) !== canonicalJson(current.publisher))) ||
      (current.publisherEvidence === "pin_only" && publisher.evidence === "none")
    ) {
      throw restoreBlocked(name, "the recorded publisher evidence can no longer be confirmed");
    }
    const policy = await this.prepare(
      {
        ...installed,
        catalogItemId: install.catalog_item_id,
        publisher,
        approvalScope: install.required
          ? { mode: "all" }
          : await this.itemScope(install.catalog_item_id),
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
      grant = await this.grants.restoreKeys(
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
    await audit(this.kdb.db, {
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
      await this.dbLogins.desireOnGrant(name);
      await oweDeployedExtensionSync(this.outbox, this.kdb.db, name);
    }
    return { plugin: name, revision: body.revision, grant: grantSummary(grant), restored };
  }

  private async localStorageStatus(
    expected?: import("./personal-storage.js").PersonalStorageIdentity,
  ) {
    const active = this.registry.current("object-store-s3");
    const generation = active?.personalStorageGeneration;
    if (
      !active?.personalStorage ||
      generation === undefined ||
      !(await active.confirmPersonalStorage(generation).catch(() => false)) ||
      this.registry.current("object-store-s3") !== active
    )
      return personalStorageStatus(undefined);
    return personalStorageStatus(active, expected);
  }

  /** The general supervisor and the current replica's fixed store are independent. */
  async isolationStatus(): Promise<IsolationStatus> {
    const { state, replicas, paused } = await this.isolation.replicas();
    if (state === "not_configured")
      return {
        state,
        ...(this.config.get().extensionHost.personalStorage && {
          personalStorage: await this.localStorageStatus(),
        }),
      };
    // org-filter: deployment-wide: the installed brokered pins and enabled extensions' config
    const privateEndpointGaps = await asPlatform("read the private endpoint gaps", () =>
      readDeploymentPrivateEndpointGaps(
        this.kdb.db,
        this.config.get(),
        (plugin) => this.registry.current(plugin)?.isolated === false,
      ),
    );
    return { state, replicas, paused, privateEndpointGaps };
  }

  private async forApprovalScope(
    installed: InstalledRevision,
    approvalScope: ApprovalScope | undefined,
  ): Promise<InstalledRevision> {
    if (approvalScope === undefined) return installed;
    const name = installed.revision.plugin;
    await this.assertAlwaysOnApprovalScope({ ...installed, approvalScope });
    if (installed.catalogItemId === null) throw unavailable(name, "it has no catalog item");
    if (approvalScope.mode === "named") {
      await assertOrgsExist(this.kdb.db, [...approvalScope.orgs]);
    }
    const existing = await this.grants.live(installed.revision);
    if (existing && scopeWider(existing.approvalScope, approvalScope)) {
      throw new ApiError(
        "validation_failed",
        "The reviewed scope must cover the live grant's organizations",
      );
    }
    return { ...installed, approvalScope };
  }

  private async assertAlwaysOnApprovalScope(installed: InstalledRevision): Promise<void> {
    if (installed.approvalScope.mode === "all") return;
    const db = this.kdb.db;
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

  private async prepare(installed: InstalledRevision, operator: boolean): Promise<RevisionReview> {
    await this.assertAlwaysOnApprovalScope(installed);
    return this.reviews.prepare({
      revision: installed.revision,
      personalStorage: installed.candidateGeneration
        ? undefined
        : await installedStorage(this.kdb, this.blobs, this.config.get(), installed.revision),
      pkg: installed.pkg,
      set: installed.set,
      approvalScope: installed.approvalScope,
      publisher: installed.publisher,
      authority: operator ? "operator" : "super_admin",
    });
  }

  /** An upgrade may need consent before the pointer moves. Only offer the same
   * package owner's exact stored candidate. Approval never changes the serving pointer. */
  private async reviewable(name: string): Promise<InstalledRevision> {
    const target = await this.stagedTarget(name);
    if (!target) return this.installed(name);
    // The installed revision must be approvable before a staged upgrade can take its place.
    const [current] = await this.approvals.decisions(name);
    if (
      current &&
      reviewInstallFirst(current, (await this.isolation.replicaPlacements()).get(name))
    ) {
      return this.installed(name);
    }
    const revision = await this.revisionOf(name, target);
    return {
      ...revision,
      candidateGeneration: target.installGeneration,
      approvalScope: target.required ? { mode: "all" } : revision.approvalScope,
    };
  }

  private async inventoryCandidate(
    name: string,
    reviewAfterInstall: boolean,
  ): Promise<PermissionInventoryEntry["candidate"]> {
    const target = await this.stagedTarget(name);
    if (!target) return null;
    const candidate = {
      version: target.version,
      sha512: target.sha512,
      ...(reviewAfterInstall && { reviewAfterInstall: true as const }),
    };
    try {
      await this.revisionOf(name, target);
      return candidate;
    } catch (error) {
      if (error instanceof ApiError && error.code === "extension.permission_review_unavailable")
        return { ...candidate, unavailable: "unreadable" };
      throw error;
    }
  }

  private async stagedTarget(name: string) {
    const target = await this.kdb.db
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
  private async installed(
    name: string,
    publisher?: PublisherEvidence | undefined,
  ): Promise<InstalledRevision> {
    const db = this.kdb.db;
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
      pkg = await readExtensionPackage(await this.blobs.get(row.sha256), {
        maxBytes: this.config.get().packages.maxBytes,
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
      approvalScope: row.required ? { mode: "all" } : await this.itemScope(row.catalog_item_id),
      publisher: publisher ?? (await this.publisherOf(row.catalog_item_id, row.sha256)),
    };
  }

  /**
   * A revision of the named extension that is not installed yet, read for a review as
   * {@link installed} reads the installed one: the catalog item update previews the review its
   * target gets once installed (#1512).
   */
  private async revisionOf(
    name: string,
    target: { version: string; sha256: string; catalogItemId: string | null },
    publisher?: PublisherEvidence | undefined,
  ): Promise<InstalledRevision> {
    const row = await this.kdb.db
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
      pkg = await readExtensionPackage(await this.blobs.get(target.sha256), {
        maxBytes: this.config.get().packages.maxBytes,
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
      approvalScope: await this.itemScope(target.catalogItemId),
      publisher: publisher ?? (await this.publisherOf(target.catalogItemId, target.sha256)),
    };
  }

  /** The catalog item's scope; an install outside the catalog is deployment-wide (`all`). */
  private async itemScope(itemId: string | null): Promise<ApprovalScope> {
    if (itemId === null) return { mode: "all" };
    const item = await this.kdb.db
      .selectFrom("catalog_items")
      .select(["scope", "builtin"])
      .where("id", "=", itemId)
      .executeTakeFirst();
    if (item === undefined || item.builtin) return { mode: "all" };
    if (item.scope !== "named") return { mode: item.scope };
    // org-filter: deployment-wide: the item's whole named list (spans orgs), keyed by its id
    const orgs = await asPlatform("read the named scope of an install's catalog item", () =>
      this.kdb.db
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
  private async publisherOf(
    itemId: string | null,
    sha256: string,
    requireCurrentProofFor?: string,
  ): Promise<PublisherEvidence> {
    if (itemId === null) return { evidence: "none" };
    // by the package, not the version: a re-import recorded as `<version>+git.<sha12>` installs
    // under the package's own version
    const row = await this.kdb.db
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
    if ((await officialPublisherProofMode(this.kdb.db)) === "pin-only") {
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
}
