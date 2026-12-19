import { Module } from "@nestjs/common";
import { CatalogModule } from "../catalog/catalog.module.js";
import { TemplateConnectorsQueueModule } from "../catalog/template-connector-jobs.js";
import { ChannelsModule } from "../channels/channels.module.js";
import { ClientKillExposureQueueModule } from "../client/kill-exposure-queue.js";
import { ExternalConversationsModule } from "../conversations/external/external-conversations.service.js";
import { PromptSuggestionsModule } from "../conversations/prompt-suggestions.js";
import { TitlesModule } from "../conversations/titles.js";
import { DeviceServiceEventsModule } from "../device-access/service-events.js";
import { ErasureModule } from "../erasure/erasure.module.js";
import { EvalsModule } from "../evals/evals.module.js";
import { ExtensionDbReconcileQueueModule } from "../extensions/db-login-jobs.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { LifecycleHooksModule } from "../extensions/lifecycle-hooks.js";
import { IdentityModule } from "../identity/identity.module.js";
import { InboxModule } from "../inbox/inbox.module.js";
import { ModelsModule } from "../models/models.module.js";
import { OrgsModule } from "../orgs/orgs.module.js";
import { PushModule } from "../push/push.module.js";
import { ProvidersModule } from "../runtime/providers.js";
import { RunJobsModule } from "../runtime/run-jobs.js";
import { UsageReportModule } from "../runtime/usage-report.js";
import { E2bMarkersModule } from "../sandbox/e2b-markers.module.js";
import { SandboxProviderRegistryModule } from "../sandbox/providers.module.js";
import { StorageModule } from "../storage/storage.module.js";
import { ConnectorToolsQueueModule } from "../tools/connector-tools-jobs.js";
import { ToolWatchQueueModule } from "../tools/tool-watch-queue.module.js";
import { AccountErasures } from "./account-erasures.js";
import { AuditLogService } from "./audit-log.service.js";
import { ErasureDispositions } from "./erasure-dispositions.js";
import { ExtensionUsageService } from "./extension-usage.service.js";
import { AdminHealthService } from "./health.service.js";
import { OrgNetworkAdmin } from "./org-network.service.js";
import { OutboxDeadService } from "./outbox-dead.service.js";
import { AdminOverviewService } from "./overview.service.js";
import { SetupService } from "./setup.service.js";
import { SetupLockModule } from "./setup-lock.js";
import { AdminUsageService } from "./usage.service.js";
import { UsageCountersService } from "./usage-counters.service.js";

/**
 * Deployment administration: the setup wizard, the audit log reader (the platform's and each
 * org's) and the admin overview with its health read, seven-day usage aggregate and dead outbox
 * rows, and the super admin's side of the org network allowances (its controllers are the api
 * role's, `ApiModule`).
 */
@Module({
  imports: [
    ErasureModule,
    E2bMarkersModule,
    StorageModule,
    SandboxProviderRegistryModule,
    IdentityModule,
    OrgsModule,
    SetupLockModule,
    ExtensionsModule,
    CatalogModule,
    ProvidersModule,
    InboxModule,
    // the kernel queues the health overview counts, as their owners register them (shared
    // instances: no queue connection of its own)
    RunJobsModule,
    ChannelsModule,
    TitlesModule,
    PromptSuggestionsModule,
    UsageReportModule,
    EvalsModule,
    LifecycleHooksModule,
    // the push queue the overview counts
    PushModule,
    // the connector tools and template connectors queues the overview counts
    ConnectorToolsQueueModule,
    ToolWatchQueueModule,
    TemplateConnectorsQueueModule,
    ExtensionDbReconcileQueueModule,
    ClientKillExposureQueueModule,
    // the device service events queue the overview counts
    DeviceServiceEventsModule,
    // the external conversation calls queue the overview counts
    ExternalConversationsModule,
    // the price table of the usage aggregate
    ModelsModule,
  ],
  providers: [
    AccountErasures,
    ErasureDispositions,
    SetupService,
    AuditLogService,
    AdminOverviewService,
    AdminHealthService,
    AdminUsageService,
    ExtensionUsageService,
    UsageCountersService,
    OutboxDeadService,
    OrgNetworkAdmin,
  ],
  exports: [
    AccountErasures,
    ErasureDispositions,
    SetupService,
    AuditLogService,
    AdminOverviewService,
    AdminHealthService,
    AdminUsageService,
    ExtensionUsageService,
    UsageCountersService,
    OutboxDeadService,
    OrgNetworkAdmin,
  ],
})
export class AdminModule {}
