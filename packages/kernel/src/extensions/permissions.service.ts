import { Inject, Injectable, Optional } from "@nestjs/common";
import type { PublisherEvidence } from "../catalog/provenance.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_APP_OPTIONS, type KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import type { PrivateEndpointReview } from "../net/private-endpoints.js";
import { ExtensionAdmin } from "./admin-view.js";
import { ExtensionBlobs } from "./blobs.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { IsolationStatusReader } from "./isolated/status.js";
import { PluginInstallLock } from "./locks.js";
import type { PackageWarning } from "./permission-view.js";
import {
  confirmApprovalInTx,
  prepareRevisionApproval,
  validateOperatorApproval,
  validateSuperAdminApproval,
} from "./permissions/approve.js";
import {
  createTargetReviewLoader,
  readIsolationStatus,
  readPermissionInventory,
  readPermissionReview,
  readTargetReview,
} from "./permissions/inventory.js";
import {
  executeRestoreInTx,
  executeRevokeInTx,
  formatRevocationResult,
  translateRevocationError,
  validateRestoreTarget,
} from "./permissions/revoke-restore.js";
import type {
  InstalledRevision,
  PermissionsContext,
  PreparedApproval,
} from "./permissions/types.js";
import type {
  CleanupWithdrawal,
  IsolationStatus,
  PermissionApproveResult,
  PermissionInventory,
  PermissionRestoreInput,
  PermissionRestoreResult,
  PermissionReviewView,
  PermissionRevokeInput,
  PermissionRevokeResult,
} from "./permissions.schemas.js";
import { ExtensionRegistry } from "./registry.js";
import { ExtensionRevisionApprovals } from "./revision-approvals.js";
import {
  type ApprovalScope,
  ExtensionRevisionGrants,
  type RevisionIdentity,
} from "./revision-grants.js";
import {
  type FullAccessAcknowledgement,
  type RevisionReview,
  RevisionReviews,
} from "./revision-review.js";
import { ExtensionRevocations, type RevocationOutcome } from "./revocation.js";
import { StorageCleanupPolicy } from "./storage-cleanup-policy.js";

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

export {
  grantSummary,
  lockRevocationGeneration,
  permissionConfirmUrl,
} from "./permissions/helpers.js";
export type { InstalledRevision, PreparedApproval } from "./permissions/types.js";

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

  private ctx(): PermissionsContext {
    return {
      kdb: this.kdb,
      config: this.config,
      blobs: this.blobs,
      grants: this.grants,
      approvals: this.approvals,
      reviews: this.reviews,
      revocations: this.revocations,
      cleanupPolicy: this.cleanupPolicy,
      isolation: this.isolation,
      installLock: this.installLock,
      admin: this.admin,
      adminLock: this.adminLock,
      outbox: this.outbox,
      dbLogins: this.dbLogins,
      registry: this.registry,
      appOptions: this.appOptions,
    };
  }

  /** Every install record with its admission decision, grants and placements. */
  async inventory(): Promise<PermissionInventory> {
    return readPermissionInventory(this.ctx());
  }

  /**
   * The permission review of the install's current revision; `operator`: as the operator approves
   * it from the CLI (`capybara extensions approve`, authority `operator`).
   */
  async review(
    name: string,
    opts: { operator?: boolean; approvalScope?: ApprovalScope } = {},
  ): Promise<PermissionReviewView> {
    return readPermissionReview(this.ctx(), name, opts);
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
    const { installed, prepared } = await validateSuperAdminApproval(this.ctx(), name, body, opts);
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
    const { installed, prepared } = await validateOperatorApproval(this.ctx(), name, body);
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
    return readTargetReview(this.ctx(), name, target, opts);
  }

  /** Loads the update target once, so its review can be rebuilt under the install lock. */
  async prepareTargetReview(
    name: string,
    target: { version: string; sha256: string; catalogItemId: string },
    opts: { publisher?: PublisherEvidence | undefined } = {},
  ): Promise<() => Promise<RevisionReview>> {
    return createTargetReviewLoader(this.ctx(), name, target, opts);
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
    return prepareRevisionApproval(this.ctx(), name, sha256, ack, prepared);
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
    return confirmApprovalInTx(this.ctx(), actor, installed, prepared, ack, opts, operator);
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
      translateRevocationError(err, name, body.revision.version);
    }
    return formatRevocationResult(name, body, outcome);
  }

  /** The revocation under the super admin re-check, in one transaction. */
  @Transactional()
  private async revokeIn(
    actor: string,
    revision: RevisionIdentity,
    body: PermissionRevokeInput,
    by: Parameters<ExtensionRevocations["revoke"]>[1],
  ): Promise<RevocationOutcome & { cleanup?: CleanupWithdrawal }> {
    return executeRevokeInTx(this.ctx(), actor, revision, body, by);
  }

  /** Restores keys of the reviewed installed revision and reconciles after the commit. */
  async restore(
    actor: string,
    name: string,
    body: PermissionRestoreInput,
  ): Promise<PermissionRestoreResult> {
    const installed = await validateRestoreTarget(this.ctx(), name, body);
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
    return executeRestoreInTx(this.ctx(), actor, installed, body);
  }

  /** The general supervisor and the current replica's fixed store are independent. */
  async isolationStatus(): Promise<IsolationStatus> {
    return readIsolationStatus(this.ctx());
  }
}
