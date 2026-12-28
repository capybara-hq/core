import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import type { KernelAppOptions } from "../../app.js";
import type { ExtensionDbIdentity } from "../../db/extension-db.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { SuperAdminLock } from "../../identity/super-admin.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { KernelLogger } from "../../log.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { ExtensionAdmin, PublishBus } from "../admin-view.js";
import type { ExtensionBlobs } from "../blobs.js";
import type { LoadedBootstrapManifest } from "../bootstrap-extra.js";
import type { ExtensionDbLogins } from "../db-logins.js";
import type { InstallAttempts } from "../install-attempts.js";
import type { IsolationStatusReader } from "../isolated/status.js";
import type { ReviewedGrants } from "../isolated/tier.js";
import type { ExtensionLifecycle } from "../lifecycle.js";
import type { PluginDeploymentConfigLock, PluginInstallLock } from "../locks.js";
import type { AdminExtensionView } from "../permission-view.js";
import type { ExtensionRegistry } from "../registry.js";
import type { ExtensionRevisionApprovals } from "../revision-approvals.js";
import type { ExtensionRevisionGrants } from "../revision-grants.js";
import type { RevisionReviews } from "../revision-review.js";
import type { SingleProviderGuard } from "../single-provider.js";
import type {
  ExtensionOpsOwner,
  LockedInstallRow,
  RevisionAdmissionInput,
  WriteInstallInput,
  WriteInstallResult,
  WriteStateInput,
} from "./types.js";

/**
 * Live adapter exposing `ExtensionAdminOps` dependencies and cross-module methods to submodules.
 * Cross-method calls route through `this` on the service instance so `@Transactional` boundaries
 * and `vi.spyOn` test seams keep working identically.
 */
export interface ExtensionAdminOpsHost {
  readonly db: KernelSchemaDb;
  readonly txHost: TransactionHost;
  readonly isolation: IsolationStatusReader;
  readonly adminLock: SuperAdminLock;
  readonly orgLock: OrgLock;
  readonly installLock: PluginInstallLock;
  readonly deploymentLock: PluginDeploymentConfigLock;
  readonly reviews: RevisionReviews;
  readonly grants: ExtensionRevisionGrants;
  readonly attempts: InstallAttempts;
  readonly admin: ExtensionAdmin;
  readonly registry: ExtensionRegistry;
  readonly blobs: ExtensionBlobs;
  readonly config: KernelConfigService;
  readonly extensionDbIdentity: ExtensionDbIdentity;
  readonly bus: PublishBus;
  readonly lifecycle: ExtensionLifecycle;
  readonly log: KernelLogger;
  readonly singleProvider: SingleProviderGuard;
  readonly outbox: Pick<OutboxService, "add" | "addMany">;
  readonly hints: HintPublisher;
  readonly revisions: Pick<ExtensionRevisionApprovals, "promoteInstalled" | "prepareForCutover">;
  readonly dbLogins: Pick<ExtensionDbLogins, "desire">;
  readonly reviewedGrants: ReviewedGrants | undefined;
  readonly appOptions: KernelAppOptions | undefined;

  assertInstallable(name: string): void;
  bootstrapManifest(
    override: LoadedBootstrapManifest | undefined,
  ): Promise<LoadedBootstrapManifest>;
  authorize(actor: string | null, owner: ExtensionOpsOwner | undefined): Promise<void>;
  lockRow(name: string): Promise<LockedInstallRow | undefined>;
  assertRevisionAdmitted(input: RevisionAdmissionInput): Promise<void>;
  promoteRevision(
    name: string,
    sha256: string,
    version: string,
    target: { migrationSql: { file: string; sql: string }[]; section: PluginExtensionSection },
    previous: { version: string; candidate_version: string | null } | undefined,
  ): Promise<void>;
  writeInstall(input: WriteInstallInput): Promise<WriteInstallResult>;
  writeState(input: WriteStateInput): Promise<{ row: LockedInstallRow; changed: boolean }>;
  writeUninstall(
    name: string,
    actor: string | null,
    actorTokenId: string | undefined,
    owner: ExtensionOpsOwner | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void>;
  viewAfterCommit(
    name: string,
    known: { version: string; sha256: string; state: "enabled" | "disabled" | undefined },
  ): Promise<AdminExtensionView>;
  audit(
    actor: string | null,
    actorTokenId: string | undefined,
    action: string,
    name: string,
    version: string,
    sha256: string,
    extra?: Record<string, unknown>,
  ): Promise<void>;
  notify(name: string, withdrawn?: boolean): Promise<void>;
  signalCutover(name: string): Promise<void>;
}
