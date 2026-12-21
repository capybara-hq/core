import { type DynamicModule, Module } from "@nestjs/common";
import { DiscoveryModule } from "@nestjs/core";
import { AutomationFireModule } from "../automations/fire.js";
import { BackgroundModule } from "../background/background.module.js";
import { BackgroundTaskPollJob } from "../background/poll.job.js";
import { CatalogModule } from "../catalog/catalog.module.js";
import { CatalogJobs } from "../catalog/jobs.js";
import { PluginScopeWorkersModule } from "../catalog/scope-sync-workers.js";
import { TemplateConnectorsWorkersModule } from "../catalog/template-connectors.processor.js";
import { ChannelsModule, ChannelWorkersModule } from "../channels/channels.module.js";
import { GatewayCheckJob } from "../channels/supervisor.js";
import { ClientModule } from "../client/client.module.js";
import { ClientReportsCron } from "../client/client-reports.cron.js";
import { ClientKillExposureWorkersModule } from "../client/kill-exposure.processor.js";
import type { KernelConfig } from "../config/schema.js";
import { AttachmentsModule } from "../conversations/attachments.module.js";
import { AttachmentCleanupJob } from "../conversations/attachments.service.js";
import { EventLogModule } from "../conversations/event-log.js";
import { ExternalCallWorkersModule } from "../conversations/external/external-calls.processor.js";
import { PromptSuggestionsModule } from "../conversations/prompt-suggestions.js";
import { TitlesModule } from "../conversations/titles.js";
import { ExtensionEffectRelay } from "../ctx/durable-relay.js";
import {
  ConversationNoticeSweepJob,
  ConversationNoticesModule,
} from "../device-access/conversation-notice-delivery.js";
import { HostServiceStopSweepJob } from "../device-access/host-service-stop-sweep.js";
import { ListingHistorySweepJob } from "../device-access/listing-history-sweep.js";
import { DeviceServiceEventWorkersModule } from "../device-access/service-events.js";
import { DeviceSiteGrantsModule } from "../device-access/site-grants.module.js";
import { ErasureModule } from "../erasure/erasure.module.js";
import { ErasureSweep } from "../erasure/sweep.job.js";
import { EvalWorkersModule } from "../evals/evals.module.js";
import { ExtensionDbReconcileWorkersModule } from "../extensions/db-login-reconcile.processor.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { PluginsReconcileJob } from "../extensions/lifecycle.js";
import { LifecycleHookWorkersModule } from "../extensions/lifecycle-hooks.js";
import { PackageDigestBackfillJob } from "../extensions/package-digest.job.js";
import { PublisherProofRecheckJob } from "../extensions/publisher-proof.job.js";
import { SandboxSweepJob } from "../extensions/sandbox-sweep.job.js";
import { BlobSweepModule } from "../files/blob-sweep.job.js";
import { FileDraftCleanupJob } from "../files/draft-cleanup.job.js";
import { FileLibraryKickoffJob } from "../files/hash-job.js";
import { LibraryFilesModule } from "../files/library.module.js";
import { FileLibraryJobsModule } from "../files/library-jobs.module.js";
import { AccountAvatarCleanupJob } from "../identity/account-avatars.service.js";
import { IdentityModule } from "../identity/identity.module.js";
import { InitialPasswordCleanupJob } from "../identity/initial-passwords.job.js";
import {
  OperationalMetricsSampler,
  operationalMetricsEnabled,
} from "../infra/metrics/operational-metrics.js";
import { OutboxRelayModule } from "../infra/outbox/outbox-relay.module.js";
import { KernelScheduleModule } from "../infra/schedule/schedule.module.js";
import { DirectoryScanJob } from "../orgs/directory-sync.js";
import { OrgLockModule } from "../orgs/org-lock.js";
import { OrgsModule } from "../orgs/orgs.module.js";
import { PushWorkersModule } from "../push/push-processor.js";
import { RetentionSweep } from "../retention/sweep.job.js";
import { MaintenanceModule } from "../runtime/maintenance.js";
import { RunJobsModule } from "../runtime/run-jobs.js";
import { RunOrphanCheck } from "../runtime/run-orphan-check.job.js";
import { RuntimeWorkersModule } from "../runtime/run-processors.js";
import { RuntimeModule } from "../runtime/runtime.module.js";
import { UsageReportModule } from "../runtime/usage-report.js";
import { SandboxSweepJobs } from "../sandbox/jobs.js";
import { LoopbackExpiryJob } from "../sandbox/loopback-expiry.job.js";
import { PrivateHostKillsModule } from "../sandbox/private-host-kills.js";
import { SandboxModule } from "../sandbox/sandbox.module.js";
import { ShareSweepJob } from "../shares/sweep.job.js";
import { StoragePurgeJob } from "../storage/purge.js";
import { StorageModule } from "../storage/storage.module.js";
import { ConnectorToolsWorkersModule } from "../tools/connector-tools.processor.js";
import { ToolJobs } from "../tools/jobs.js";
import { ToolWatchWorkersModule } from "../tools/tool-watch.processor.js";
import { ToolsModule } from "../tools/tools.module.js";
import { WorkerRole } from "./worker-role.js";

/**
 * The worker role (nest kernel spec §2), imported by `KernelModule` only when `roles` includes
 * `worker`: the cron scheduler and the `@LockedInterval` scheduler (`KernelScheduleModule`, the one
 * place `ScheduleModule.forRoot` is imported), every fixed-period job (`@LockedCron` /
 * `@LockedInterval`, each once per tick across replicas), every queue consumer (`@Processor`: runs,
 * sub-agent runs, `usage.report`, titles, evals, maintenance, channel deliveries, the plugin scope sync, push deliveries, connector tool listings) and
 * {@link WorkerRole}, which `KernelLifecycle` drives. A process without the worker role runs no cron
 * and no BullMQ worker (the queues' producers exist on every role).
 */
@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: a Nest dynamic module
export class WorkerModule {
  static forRoot(config: KernelConfig): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        DiscoveryModule,
        DeviceSiteGrantsModule,
        KernelScheduleModule,
        // the outbox relay (`@LockedInterval`): delivers what the fast path did not
        OutboxRelayModule,
        ClientModule,
        // the queue consumers (their worker options come from the startup config)
        RuntimeWorkersModule.forRoot(config),
        EvalWorkersModule.forRoot(config),
        ChannelWorkersModule.forRoot(config),
        MaintenanceModule,
        ClientKillExposureWorkersModule,
        ErasureModule,
        BlobSweepModule,
        PluginScopeWorkersModule,
        LifecycleHookWorkersModule,
        // push deliveries (`cap-push-deliver`) and the daily stale registration prune
        PushWorkersModule,
        // connector tool listings owed after a create or a setup (`cap-connector-tools`)
        ConnectorToolsWorkersModule,
        // watched-wait polls owed with a watched ask (`cap-kernel-tool-watch`)
        ToolWatchWorkersModule.forRoot(config),
        // template connectors an org never had, owed by installs and extension switch-ons
        // (`cap-template-connectors`)
        TemplateConnectorsWorkersModule,
        // device service event deliveries (`cap-device-service-events`) and their 5-minute sweep
        DeviceServiceEventWorkersModule,
        // owed conversation target calls (`cap-external-calls`)
        ExternalCallWorkersModule,
        // extension login reconciles owed by the desired-state writers (`cap-extension-db-reconcile`)
        ExtensionDbReconcileWorkersModule,
        // the domains the fixed-period jobs call
        RuntimeModule,
        RunJobsModule,
        UsageReportModule,
        TitlesModule,
        PromptSuggestionsModule,
        AttachmentsModule,
        // the hourly cleanup of expired uploads and drafts
        LibraryFilesModule,
        // the hashing and catch-up copy the kickoff owes
        FileLibraryJobsModule,
        IdentityModule,
        StorageModule,
        SandboxModule,
        BackgroundModule,
        EventLogModule,
        ToolsModule,
        CatalogModule,
        OrgsModule,
        OrgLockModule,
        ExtensionsModule,
        ChannelsModule,
        // the automation scanner (`@LockedCron`) and the fire job's body
        AutomationFireModule,
        // the owed conversation notices the sweep delivers
        ConversationNoticesModule,
        // the owed private host kills the sweep owes again (`PrivateHostKills.sweep`)
        PrivateHostKillsModule,
      ],
      providers: [
        ExtensionEffectRelay,
        ...(operationalMetricsEnabled() ? [OperationalMetricsSampler] : []),
        // the one repair of a run nobody runs (transactional outbox spec §8.3)
        RunOrphanCheck,
        AttachmentCleanupJob,
        // expired uploads and composer drafts of the file library (file library spec §3)
        FileDraftCleanupJob,
        // the daily blob sweep and the hourly kickoff of hashing and the catch-up copy (§7, §9)
        FileLibraryKickoffJob,
        StoragePurgeJob,
        RetentionSweep,
        ErasureSweep,
        SandboxSweepJobs,
        BackgroundTaskPollJob,
        // owed conversation notices to devices' services (close tabs on delete design §4.3)
        ConversationNoticeSweepJob,
        // owed host service stops of connected machines and deleted devices (local agents spec,
        // call 5)
        HostServiceStopSweepJob,
        // listing change rows of gone entities (isolated device access routes design, Retention)
        ListingHistorySweepJob,
        // loopback port grants past their 24 hours (browser loopback port grants design §4)
        LoopbackExpiryJob,
        ToolJobs,
        InitialPasswordCleanupJob,
        // expired, unbound avatar uploads of accounts (account profile spec §5.3)
        AccountAvatarCleanupJob,
        ClientReportsCron,
        CatalogJobs,
        // sha512 of packages stored before migration 0235 (extension permission model plan 1.2b)
        PackageDigestBackfillJob,
        SandboxSweepJob,
        // publisher proofs of official revisions imported before they were recorded (rc.165)
        PublisherProofRecheckJob,
        DirectoryScanJob,
        PluginsReconcileJob,
        GatewayCheckJob,
        // the daily share sweep (file sharing spec §9)
        ShareSweepJob,
        WorkerRole,
      ],
      exports: [WorkerRole],
    };
  }
}
