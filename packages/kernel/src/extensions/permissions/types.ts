import type { PublisherEvidence } from "../../catalog/provenance.js";
import type { SuperAdminLock } from "../../identity/super-admin.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { KernelIsolationTestSeams } from "../../lifecycle/tokens.js";
import type { ExtensionAdmin } from "../admin-view.js";
import type { ExtensionBlobs } from "../blobs.js";
import type { ExtensionDbLogins } from "../db-logins.js";
import type { IsolationStatusReader } from "../isolated/status.js";
import type { PluginInstallLock } from "../locks.js";
import type { ExtensionPackage } from "../package.js";
import type { PermissionSet } from "../permission-set.js";
import type { ExtensionRegistry } from "../registry.js";
import type { ExtensionRevisionApprovals } from "../revision-approvals.js";
import type {
  ApprovalScope,
  ExtensionRevisionGrants,
  RevisionIdentity,
} from "../revision-grants.js";
import type {
  FullAccessAcknowledgement,
  RevisionReview,
  RevisionReviews,
} from "../revision-review.js";
import type { ExtensionRevocations } from "../revocation.js";
import type { StorageCleanupPolicy } from "../storage-cleanup-policy.js";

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

/** Dependencies exposed by `ExtensionPermissions` to its submodules. */
export interface PermissionsContext {
  readonly kdb: KernelDb;
  readonly config: KernelConfigService;
  readonly blobs: Pick<ExtensionBlobs, "get">;
  readonly grants: ExtensionRevisionGrants;
  readonly approvals: Pick<ExtensionRevisionApprovals, "decisions">;
  readonly reviews: RevisionReviews;
  readonly revocations: ExtensionRevocations;
  readonly cleanupPolicy: StorageCleanupPolicy;
  readonly isolation: IsolationStatusReader;
  readonly installLock: PluginInstallLock;
  readonly admin: Pick<ExtensionAdmin, "notifyApproved">;
  readonly adminLock: SuperAdminLock;
  readonly outbox: Pick<OutboxService, "add" | "addMany">;
  readonly dbLogins: ExtensionDbLogins;
  readonly registry: Pick<ExtensionRegistry, "current">;
  readonly appOptions?: KernelIsolationTestSeams | undefined;
}
