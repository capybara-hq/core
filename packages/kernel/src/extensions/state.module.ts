import { Module } from "@nestjs/common";
import { ClientModule } from "../client/client.module.js";
import { SuperAdminLockModule } from "../identity/super-admin.js";
import { OrgLockModule } from "../orgs/org-lock.js";
import { StorageModule } from "../storage/storage.module.js";
import { ExtensionBlobs } from "./blobs.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { DeploymentProfileLease, ProfileStore } from "./deployment-profile.js";
import { EffectiveConfigs } from "./effective-config.js";
import { ExtensionInstalls } from "./installs.js";
import { IsolationStatusReader, ReplicaIsolationStore } from "./isolated/status.js";
import { REVIEWED_GRANTS } from "./isolated/tier.js";
import { ExtensionRegistryModule } from "./registry.js";
import { ExtensionRevisionApprovals } from "./revision-approvals.js";
import { ExtensionRevisionGrants } from "./revision-grants.js";
import { RevisionReviews } from "./revision-review.js";
import { ReplicaStatusStore } from "./sources.js";

/**
 * The extension state the model domain reads below the host: the install records with their
 * packages and approvals, and each extension's effective config per org. Apart from
 * `ExtensionsModule` so the model provider registry (and the `ctx.models` broker the host injects)
 * can depend on it without a module cycle (writing-kernel-api: a cycle is cut by moving the shared
 * part into its own provider both sides inject). `ExtensionsModule` re-exports it.
 */
@Module({
  imports: [
    ExtensionRegistryModule,
    SuperAdminLockModule,
    OrgLockModule,
    StorageModule,
    // a package with client code stores its client build (`ExtensionBlobs`)
    ClientModule,
  ],
  providers: [
    ProfileStore,
    DeploymentProfileLease,
    ExtensionBlobs,
    ExtensionInstalls,
    EffectiveConfigs,
    ExtensionRevisionGrants,
    ExtensionRevisionApprovals,
    // 1.3b's tier admits a reviewed pin-only official revision through it (#1368)
    { provide: REVIEWED_GRANTS, useExisting: ExtensionRevisionApprovals },
    RevisionReviews,
    ReplicaIsolationStore,
    ReplicaStatusStore,
    IsolationStatusReader,
    ExtensionDbLogins,
  ],
  exports: [
    ExtensionRegistryModule,
    ProfileStore,
    DeploymentProfileLease,
    ExtensionBlobs,
    ExtensionInstalls,
    EffectiveConfigs,
    ExtensionRevisionGrants,
    ExtensionRevisionApprovals,
    REVIEWED_GRANTS,
    RevisionReviews,
    ReplicaIsolationStore,
    ReplicaStatusStore,
    IsolationStatusReader,
    ExtensionDbLogins,
  ],
})
export class ExtensionStateModule {}
