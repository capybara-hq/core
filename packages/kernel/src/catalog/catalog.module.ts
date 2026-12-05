import { Module } from "@nestjs/common";
import { ExtensionDataPurge } from "../extensions/data-purge.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { ExtensionRegistryModule } from "../extensions/registry.js";
import { SuperAdminLockModule } from "../identity/super-admin.js";
import { QueueModule } from "../infra/queue/queue.module.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import { ModelEnablementModule } from "../models/enablement.js";
import { OrgLockModule } from "../orgs/org-lock.js";
import { OrgSettingsModule } from "../orgs/settings.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { ProvidersModule } from "../runtime/providers.js";
import { SkillsModule } from "../skills/skills.module.js";
import { StorageModule } from "../storage/storage.module.js";
import { ToolsModule } from "../tools/tools.module.js";
import { CatalogImportModule } from "./catalog-import.module.js";
import { CatalogScopeService } from "./catalog-scope.service.js";
import { ComponentScopeService } from "./component-scope.service.js";
import { PLUGIN_EFFECT_QUEUE } from "./effect-work.js";
import { OrgCatalogService } from "./org-catalog.service.js";
import { OrgPluginUploads } from "./org-plugin-uploads.js";
import { OwnedItems } from "./owned-items.js";
import { PlatformImportUpdate } from "./platform-import-update.js";
import { PluginInstaller } from "./plugin-install.js";
import { PlatformPluginUpdater } from "./plugin-upgrade.js";
import { CatalogRequestsService } from "./requests.service.js";
import { PluginScopeSync } from "./scope-sync.js";
import { ScopeWriter } from "./scope-writer.js";
import { TemplateConnectorEnsurer } from "./template-connector-ensure.js";
import { TemplateConnectorsQueueModule } from "./template-connector-jobs.js";

export { CatalogImportModule };

/** The plugin scope sync's queue registration (re-exported: the admin health reads its counts). */
const PLUGIN_EFFECT_QUEUE_MODULE = QueueModule.registerQueue(PLUGIN_EFFECT_QUEUE);
/** This module's maintenance queue registration (re-exported for the admin health). */
const MAINTENANCE_QUEUE_MODULE = QueueModule.registerQueue(MAINTENANCE_QUEUE_NAME);

/**
 * The plugin catalog (spec §4, §10): {@link CatalogImportModule}, catalog requests, org installs
 * with their dependencies, the platform plugin update (`PlatformPluginUpdater`) and the update to a
 * staged version (`PlatformImportUpdate`), scope and disable controls (`CatalogScopeService`),
 * org plugin uploads (`OrgPluginUploads`), org-owned plugins (`OwnedItems`), template connector
 * convergence (`TemplateConnectorEnsurer`), and the plugin scope sync producer
 * (`PluginScopeSync`). The scope consumer and periodic catalog jobs run in the worker role.
 */
@Module({
  imports: [
    // invalidation hints its writers publish after their commit
    InvalidationHintsModule,
    CatalogImportModule,
    ExtensionsModule,
    SuperAdminLockModule,
    OrgLockModule,
    // approving a network request writes the org's deviceNetwork allowlist
    OrgSettingsModule,
    StorageModule,
    SkillsModule,
    ToolsModule,
    // an approved point-of-use enable request writes an org's model list; a request for a model
    // is checked against the provider's list, one for an extension against the loaded ones
    ModelEnablementModule,
    ProvidersModule,
    ExtensionRegistryModule,
    // the plugin scope sync's queue: the outbox dispatcher adds the owed jobs through it
    // (`PluginScopeWorkersModule` consumes it)
    PLUGIN_EFFECT_QUEUE_MODULE,
    // the queue of a removed org plugin's owed cleanup job (`OwnedItems`, `CatalogScopeService`;
    // consumed by the worker role's `MaintenanceProcessor`)
    MAINTENANCE_QUEUE_MODULE,
    // the template connector ensures owed by installs (`markInstalled`); consumed by the worker
    // role's `TemplateConnectorsWorkersModule`
    TemplateConnectorsQueueModule,
  ],
  providers: [
    CatalogRequestsService,
    PluginInstaller,
    PlatformPluginUpdater,
    OrgCatalogService,
    PluginScopeSync,
    ScopeWriter,
    CatalogScopeService,
    ComponentScopeService,
    OrgPluginUploads,
    OwnedItems,
    PlatformImportUpdate,
    TemplateConnectorEnsurer,
    // "uninstall and delete data" (the extension, its catalog items, the confirmed purge)
    ExtensionDataPurge,
  ],
  exports: [
    PLUGIN_EFFECT_QUEUE_MODULE,
    TemplateConnectorsQueueModule,
    MAINTENANCE_QUEUE_MODULE,
    CatalogImportModule,
    CatalogRequestsService,
    PluginInstaller,
    PlatformPluginUpdater,
    OrgCatalogService,
    PluginScopeSync,
    CatalogScopeService,
    ComponentScopeService,
    OrgPluginUploads,
    OwnedItems,
    PlatformImportUpdate,
    TemplateConnectorEnsurer,
    ExtensionDataPurge,
  ],
})
export class CatalogModule {}
