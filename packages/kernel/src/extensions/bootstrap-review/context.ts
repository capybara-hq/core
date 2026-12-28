import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { XactLock } from "../../infra/database/xact-lock.js";
import type { KernelIsolationTestSeams } from "../../lifecycle/tokens.js";
import type { KernelLogger } from "../../log.js";
import type { ExtensionBlobs } from "../blobs.js";
import type { MergedBootstrapManifest } from "../bootstrap-extra.js";
import type { ExtensionDbLogins } from "../db-logins.js";
import type { ProfileStore } from "../deployment-profile.js";
import type { ExtensionRevisionApprovals } from "../revision-approvals.js";
import type {
  ExtensionRevisionGrants,
  RevisionGrant,
  RevisionIdentity,
} from "../revision-grants.js";
import type { StorageCleanupConsent } from "../storage-cleanup-consent.js";
import type {
  ApprovalVia,
  BootstrapApproval,
  BootstrapProfile,
  BootstrapReview,
  BootstrapRevisionInput,
  BootstrapStartGate,
} from "./types.js";

export interface CollectBootstrapOptions {
  manifest?: MergedBootstrapManifest | undefined;
  dir?: string | undefined;
  network: boolean;
  declared: boolean;
  resolveFrom?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface ApproveBootstrapOptions {
  restore?: readonly string[];
  cleanupEpoch?: string;
}

export interface AtStartBootstrapOptions {
  manifest?: MergedBootstrapManifest | undefined;
  dir?: string | undefined;
  declared: boolean;
  resolveFrom?: string | undefined;
  enforce?: boolean;
  /**
   * Fetch pins the package store and the offline directory lack (the CLI's bootstrap, as its
   * `bootstrap approve` does); a kernel start never does (offline).
   */
  network?: boolean;
}

/**
 * Live adapter exposing `BootstrapReviewService` dependencies and cross-module methods to
 * submodules. Cross-method calls route through `this` on the service instance so `@Transactional`
 * boundaries and `vi.spyOn` test seams keep working identically.
 */
export interface BootstrapReviewContext {
  readonly kdb: KernelDb;
  readonly xactLock: XactLock;
  readonly grants: ExtensionRevisionGrants;
  readonly approvals: Pick<ExtensionRevisionApprovals, "startGate">;
  readonly blobs: Pick<ExtensionBlobs, "get">;
  readonly config: KernelConfigService;
  readonly log: KernelLogger;
  readonly dbLogins: Pick<ExtensionDbLogins, "desireOnGrant"> | undefined;
  readonly appOptions: KernelIsolationTestSeams | undefined;
  readonly profiles: ProfileStore | undefined;
  readonly consent: StorageCleanupConsent | undefined;

  host(): Promise<BootstrapProfile>;
  collect(o: CollectBootstrapOptions): Promise<BootstrapRevisionInput[]>;
  review(inputs: readonly BootstrapRevisionInput[]): Promise<BootstrapReview>;
  approve(
    inputs: readonly BootstrapRevisionInput[],
    hash: string,
    via: "cli" | "config",
    opts?: ApproveBootstrapOptions,
  ): Promise<BootstrapApproval>;
  autoApprove(inputs: readonly BootstrapRevisionInput[]): Promise<BootstrapApproval>;
  grantAll(
    review: BootstrapReview,
    inputs: readonly BootstrapRevisionInput[],
    via: ApprovalVia,
    restore?: readonly string[],
  ): Promise<BootstrapApproval & { reopened: Map<string, number> }>;
  gate(review: BootstrapReview): Promise<BootstrapStartGate>;
  previous(revision: RevisionIdentity): Promise<RevisionGrant | undefined>;
  promoteIfRunning(revision: RevisionIdentity): Promise<void>;
}
