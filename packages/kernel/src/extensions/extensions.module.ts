import { Module } from "@nestjs/common";
import { TriggerEventsModule } from "../automations/events/events.module.js";
import { ExtensionEffects } from "../ctx/durable-effects.service.js";
import { ExtensionEffectKeys } from "../ctx/durable-keys.js";
import { ConfiguredExtensionDbIdentity } from "../db/extension-db.js";
import { DialInRelayModule } from "../dial-in/relay.module.js";
import { SuperAdminLockModule } from "../identity/super-admin.js";
import { InboxItemsModule } from "../inbox/inbox-items.service.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import { ModelsModule } from "../models/models.module.js";
import { OrgNetworkAllowancesModule } from "../orgs/network-allowances.service.js";
import { OrgLockModule } from "../orgs/org-lock.js";
import { DeviceReportsModule } from "../sandbox/device-reports.module.js";
import { E2bTemplateBuilds } from "../sandbox/e2b-template/builds.js";
import { E2bTemplateConfig } from "../sandbox/e2b-template/config.js";
import { E2bTemplateStatus } from "../sandbox/e2b-template/status.js";
import { ShareLivenessModule } from "../shares/liveness.js";
import { StorageModule } from "../storage/storage.module.js";
import { ConnectorReferencesModule } from "../tools/connector-references.js";
import { EmbedTicketsModule } from "../ui/embed-tickets.js";
import { ExtensionAdminOps } from "./admin-ops.js";
import { ExtensionAdmin } from "./admin-view.js";
import { BootstrapService } from "./bootstrap.js";
import { BootstrapReviewService } from "./bootstrap-review.js";
import { CapabilityAvailabilityModule } from "./capability-availability.js";
import { ExtensionDeploymentConfigService } from "./deployment-config.js";
import { DeploymentProfileLease, ProfileStore } from "./deployment-profile.js";
import { ExtensionDisplayNames } from "./display-name.js";
import { ExtensionHost } from "./host.js";
import { InstallAttempts } from "./install-attempts.js";
import { CapacityOverrides } from "./isolated/capacity-overrides.js";
import { LaneDemandStore } from "./isolated/demand.js";
import { ExtensionLifecycle } from "./lifecycle.js";
import { PluginDeploymentConfigLock, PluginInstallLock, SingleProviderLock } from "./locks.js";
import { OrgExtensionConfigs } from "./org-config.js";
import { OrgOverrides } from "./org-overrides.js";
import { ExtensionPermissions } from "./permissions.service.js";
import { PluginGuides } from "./plugin-guides.js";
import { PluginIconsModule } from "./plugin-icons.js";
import { ExtensionPointDefaults } from "./point-defaults.js";
import { ExtensionPointServingModule } from "./point-serving.js";
import { ForcingKeyRetirement } from "./realm-retirement.js";
import { ExtensionRegistryModule } from "./registry.js";
import { ExtensionRevocations } from "./revocation.js";
import { SingleProviderGuard } from "./single-provider.js";
import { ExtensionStateModule } from "./state.module.js";
import { StorageCleanupConsent } from "./storage-cleanup-consent.js";
import { StorageCleanupPolicy } from "./storage-cleanup-policy.js";
import { ExtensionAvailability } from "./unavailable.js";
import { UsageSubscribersModule } from "./usage-subscribers.js";

/**
 * The extensions domain: the extension host (it builds each `ctx` from the injected kernel
 * services), the package store and install records (the desired state the host converges to, one
 * way: spec §3), the per-replica lifecycle and its periodic reconcile, the admin operations,
 * deployment and org configs, the bootstrap step, and the shared {@link ExtensionRegistry}.
 */
@Module({
  imports: [
    PluginIconsModule,
    // invalidation hints its writers publish after their commit
    InvalidationHintsModule,
    CapabilityAvailabilityModule,
    ExtensionRegistryModule,
    // one provider's candidacy for a point, shared with the conversation access check
    ExtensionPointServingModule,
    TriggerEventsModule,
    InboxItemsModule,
    SuperAdminLockModule,
    OrgLockModule,
    StorageModule,
    // ctx.ui verifies embed tokens with the one provider the UI routes issue them with
    EmbedTicketsModule,
    // ctx.ui checks a share-scoped embed token live (database and config only: no cycle)
    ShareLivenessModule,
    ExtensionStateModule,
    // ctx.models: the embeddings broker (models domain, below the host through ExtensionStateModule)
    ModelsModule,
    // the lifecycle clears the `usage.report` subscriber cache on PLUGINS_CHANGED
    UsageSubscribersModule,
    // ctx.net reads each org's allowed internal endpoints per call
    OrgNetworkAllowancesModule,
    // ctx.net and the isolated broker claim connector credential references
    ConnectorReferencesModule,
    // ctx.dialIn: the dial-in relay (global infrastructure only: no cycle)
    DialInRelayModule,
    // ctx.devices: the stored device reports and the authority epoch (registry and ceiling writes)
    DeviceReportsModule,
  ],
  providers: [
    InstallAttempts,
    PluginInstallLock,
    StorageCleanupPolicy,
    StorageCleanupConsent,
    ProfileStore,
    DeploymentProfileLease,
    PluginDeploymentConfigLock,
    SingleProviderLock,
    SingleProviderGuard,
    ConfiguredExtensionDbIdentity,
    ExtensionHost,
    ExtensionEffects,
    ExtensionEffectKeys,
    ExtensionLifecycle,
    ExtensionRevocations,
    ExtensionPermissions,
    ForcingKeyRetirement,
    ExtensionAdmin,
    ExtensionAdminOps,
    ExtensionDisplayNames,
    PluginGuides,
    ExtensionDeploymentConfigService,
    E2bTemplateStatus,
    E2bTemplateBuilds,
    E2bTemplateConfig,
    CapacityOverrides,
    LaneDemandStore,
    OrgExtensionConfigs,
    OrgOverrides,
    ExtensionPointDefaults,
    BootstrapService,
    BootstrapReviewService,
    ExtensionAvailability,
  ],
  exports: [
    CapabilityAvailabilityModule,
    ExtensionPointServingModule,
    ExtensionRegistryModule,
    ExtensionStateModule,
    PluginInstallLock,
    StorageCleanupPolicy,
    StorageCleanupConsent,
    ProfileStore,
    DeploymentProfileLease,
    ConfiguredExtensionDbIdentity,
    ExtensionHost,
    ExtensionEffects,
    ExtensionEffectKeys,
    ExtensionLifecycle,
    ExtensionRevocations,
    ExtensionPermissions,
    ForcingKeyRetirement,
    ExtensionAdmin,
    ExtensionAdminOps,
    ExtensionDisplayNames,
    PluginIconsModule,
    PluginGuides,
    ExtensionDeploymentConfigService,
    E2bTemplateStatus,
    E2bTemplateBuilds,
    E2bTemplateConfig,
    CapacityOverrides,
    OrgExtensionConfigs,
    OrgOverrides,
    ExtensionPointDefaults,
    BootstrapService,
    BootstrapReviewService,
    ExtensionAvailability,
    SingleProviderGuard,
  ],
})
export class ExtensionsModule {}
