import { Module, type Type } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AdminController } from "../admin/admin.controller.js";
import { AdminModule } from "../admin/admin.module.js";
import { AdminAgentsController } from "../admin/admin-agents.controller.js";
import { AdminConnectorsController } from "../admin/admin-connectors.controller.js";
import { AdminAuditController, OrgAuditController } from "../admin/audit.controller.js";
import { AdminCloudCredentialsController } from "../admin/cloud-credentials.controller.js";
import { AdminExtensionsController } from "../admin/extensions.controller.js";
import { AdminLoginSourcesController } from "../admin/login-sources.controller.js";
import { AdminOrgNetworkController } from "../admin/org-network.controller.js";
import { OutboxDeadController } from "../admin/outbox-dead.controller.js";
import { AdminOverviewController } from "../admin/overview.controller.js";
import { SetupController } from "../admin/setup.controller.js";
import { AgentsController } from "../agents/agents.controller.js";
import { AgentsModule } from "../agents/agents.module.js";
import { ModelsController } from "../agents/models.controller.js";
import { PendingConnectorsController } from "../agents/pending-connectors.controller.js";
import { ReadinessController } from "../agents/readiness.controller.js";
import {
  AgentSaveAsTemplateController,
  AgentTemplatesController,
} from "../agents/templates.controller.js";
import { AcceptanceController } from "../automations/acceptance.controller.js";
import { AutomationsController } from "../automations/automations.controller.js";
import { AutomationsModule } from "../automations/automations.module.js";
import {
  AutomationTemplatesController,
  AutomationTemplateUpdateController,
} from "../automations/templates.controller.js";
import { AutomationTemplatesModule } from "../automations/templates.module.js";
import { BackgroundController } from "../background/background.controller.js";
import { BackgroundModule } from "../background/background.module.js";
import { AdminCatalogController } from "../catalog/admin-catalog.controller.js";
import { AppearanceModule } from "../catalog/appearance.service.js";
import { CatalogModule } from "../catalog/catalog.module.js";
import {
  AdminComponentsController,
  OrgComponentsController,
} from "../catalog/component-scope.controller.js";
import {
  MarketplacesController,
  OrgMarketplacesController,
} from "../catalog/marketplaces.controller.js";
import {
  AdminCatalogRequestsController,
  OrgCatalogController,
} from "../catalog/org-catalog.controller.js";
import {
  OrgExtensionConfigsController,
  OrgExtensionOverridesController,
} from "../catalog/org-extension.controller.js";
import {
  OrgOwnedPluginsController,
  OrgPluginUploadsController,
} from "../catalog/org-plugin-uploads.controller.js";
import { ChannelsModule } from "../channels/channels.module.js";
import { ChannelConnectionsController } from "../channels/connections.controller.js";
import { AdminClientController, OrgClientController } from "../client/client.controller.js";
import { ClientModule } from "../client/client.module.js";
import { ClientDeliveryController } from "../client/client-delivery.controller.js";
import { BrowserKillContainmentModule } from "../client/kill-containment.js";
import { AttachmentsController } from "../conversations/attachments.controller.js";
import { ConversationsController } from "../conversations/conversations.controller.js";
import { ConversationsModule } from "../conversations/conversations.module.js";
import { PermissionProfilesController } from "../conversations/permission-profiles.controller.js";
import { ReadPositionController } from "../conversations/read-position.controller.js";
import { SidebarObservations } from "../conversations/sidebar-observations.js";
import { SidebarPinsController } from "../conversations/sidebar-pins.controller.js";
import { ExtensionDeviceAccessModule } from "../device-access/device-access.module.js";
import { HostDecisionsController } from "../device-access/host-decisions.controller.js";
import { DevicesController } from "../devices/devices.controller.js";
import { DevicesModule } from "../devices/devices.module.js";
import { LocalRestartController } from "../devices/local-restart.controller.js";
import { OwnerDecisionsController } from "../devices/owner-decisions.controller.js";
import { DialInAuthController } from "../dial-in/auth.controller.js";
import { DialInAuthModule } from "../dial-in/auth.module.js";
import { DialInModule } from "../dial-in/dial-in.module.js";
import { CloudCredentialsModule } from "../erasure/cloud-credentials.module.js";
import { EvalsModule } from "../evals/evals.module.js";
import { EvalRunsController } from "../evals/runs.controller.js";
import { EvalSetsController } from "../evals/sets.controller.js";
import { TrajectoryController } from "../evals/trajectory.controller.js";
import {
  OrgCapabilityAvailabilityController,
  PlatformCapabilityAvailabilityController,
} from "../extensions/capability-availability.controller.js";
import { CapabilityAvailabilityModule } from "../extensions/capability-availability.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { CapacityOverridesController } from "../extensions/isolated/capacity-overrides.controller.js";
import { ExtensionPermissionsController } from "../extensions/permissions.controller.js";
import {
  ExtensionPointDefaultsController,
  PlatformPointDefaultsController,
} from "../extensions/point-defaults.controller.js";
import { FilesModule } from "../files/files.module.js";
import { LibraryFilesController } from "../files/library.controller.js";
import { LibraryReadModule } from "../files/library-read.module.js";
import { FilePreviewersController } from "../files/previewers.controller.js";
import { GitModule } from "../git/git.module.js";
import { HandoffController } from "../handoff/handoff.controller.js";
import { HandoffModule } from "../handoff/handoff.module.js";
import { HandoffTicketsModule } from "../handoff/handoff-tickets.js";
import { HtmlModule } from "../html/html.module.js";
import { HtmlDocumentController } from "../html/html-document.controller.js";
import { AccountAvatarController } from "../identity/account-avatar.controller.js";
import { AppAuthController } from "../identity/app-auth.controller.js";
import { AuthController } from "../identity/auth.controller.js";
import { AuthGuard } from "../identity/auth.guard.js";
import { IdentityModule } from "../identity/identity.module.js";
import { InitialPasswordsController } from "../identity/initial-passwords.controller.js";
import { MeController } from "../identity/me.controller.js";
import {
  BindController,
  MeIdentitiesController,
  SsoController,
} from "../identity/sso.controller.js";
import { InboxModule } from "../inbox/inbox.module.js";
import { InboxItemsController } from "../inbox/inbox-items.controller.js";
import { PlatformInboxController } from "../inbox/platform-inbox.controller.js";
import { PrincipalThrottlerGuard } from "../infra/throttler/principal-throttler.guard.js";
import { MeStreamController } from "../invalidation/me-stream.controller.js";
import { MeStreamModule } from "../invalidation/me-stream.module.js";
import { ModelEnablementController } from "../models/enablement.controller.js";
import { ModelsModule } from "../models/models.module.js";
import { ModelPurposesController } from "../models/purposes.controller.js";
import { DirectorySyncController } from "../orgs/directory-sync.controller.js";
import { InvitationsController } from "../orgs/invitations.controller.js";
import { OrgsController } from "../orgs/orgs.controller.js";
import { OrgsModule } from "../orgs/orgs.module.js";
import {
  OrgSecuritySettingsController,
  OrgSettingsController,
} from "../orgs/settings.controller.js";
import { PlatformModule } from "../platform/platform.module.js";
import { SealedRevealsController } from "../platform/sealed-reveals.controller.js";
import { PushHostModule } from "../push/provider-host.js";
import { PushController } from "../push/push.controller.js";
import { PushModule } from "../push/push.module.js";
import { RuntimeModule } from "../runtime/runtime.module.js";
import { ConversationStreamController } from "../runtime/stream.controller.js";
import { SetupModule } from "../setup/setup.module.js";
import { SetupChecksController } from "../setup/setup-checks.controller.js";
import { SetupGuidesController } from "../setup/setup-guides.controller.js";
import { ShareOpenController } from "../shares/share-open.controller.js";
import { SharePreviewsController } from "../shares/share-previews.controller.js";
import { SharesController } from "../shares/shares.controller.js";
import { SharesModule } from "../shares/shares.module.js";
import { AgentSkillsController } from "../skills/agent-skills.controller.js";
import { InboxController, SkillChangesController } from "../skills/changes.controller.js";
import { InvocableSkillsController } from "../skills/invocable.controller.js";
import { SkillsController } from "../skills/skills.controller.js";
import { SkillsModule } from "../skills/skills.module.js";
import { StorageModule } from "../storage/storage.module.js";
import { PlatformIconController } from "../themes/platform-icon.controller.js";
import { PlatformIconPublicController } from "../themes/platform-icon-public.controller.js";
import { OrgThemesController } from "../themes/themes.controller.js";
import { ThemesModule } from "../themes/themes.module.js";
import {
  PlatformThemeController,
  ThemeDeliveryController,
} from "../themes/themes-public.controller.js";
import { ApprovalsController, ToolGrantsController } from "../tools/approvals.controller.js";
import { ConnectorContentController } from "../tools/connector-content.controller.js";
import { ConnectorsController } from "../tools/connectors.controller.js";
import { ExtensionToolsController } from "../tools/extension-tools.controller.js";
import {
  OAuthCallbackController,
  OAuthConnectController,
} from "../tools/oauth/oauth.controller.js";
import { QuestionsController } from "../tools/questions.controller.js";
import { ToolsModule } from "../tools/tools.module.js";
import { AdminUiController } from "../ui/admin-ui.controller.js";
import { SlotsController } from "../ui/slots.controller.js";
import { UiModule } from "../ui/ui.module.js";
import { UiController } from "../ui/views.controller.js";
import { MetaController } from "./meta.controller.js";

/** Every controller of the kernel API. */
const CONTROLLERS: Type[] = [
  AuthController,
  AppAuthController,
  MetaController,
  MeController,
  AccountAvatarController,
  PushController,
  InitialPasswordsController,
  // the invitation link an org admin's agent created, read once by its approver (web parity §7.2)
  SealedRevealsController,
  OrgsController,
  OrgSettingsController,
  OrgSecuritySettingsController,
  InvitationsController,
  SetupController,
  AdminController,
  AdminAgentsController,
  AdminConnectorsController,
  AdminAuditController,
  OrgAuditController,
  AdminCloudCredentialsController,
  AdminOverviewController,
  OutboxDeadController,
  AdminOrgNetworkController,
  AdminLoginSourcesController,
  AdminExtensionsController,
  CapacityOverridesController,
  ExtensionPermissionsController,
  AdminCatalogController,
  AdminComponentsController,
  MarketplacesController,
  OrgMarketplacesController,
  OrgExtensionConfigsController,
  OrgExtensionOverridesController,
  AgentsController,
  AgentTemplatesController,
  AgentSaveAsTemplateController,
  PendingConnectorsController,
  ModelsController,
  ModelEnablementController,
  ReadinessController,
  ConversationsController,
  ReadPositionController,
  SidebarPinsController,
  PermissionProfilesController,
  BackgroundController,
  DevicesController,
  HostDecisionsController,
  // before AutomationsController: its `:id` routes would take `templates`
  AutomationTemplatesController,
  AutomationTemplateUpdateController,
  AutomationsController,
  AcceptanceController,
  AttachmentsController,
  LibraryFilesController,
  SkillsController,
  SkillChangesController,
  AgentSkillsController,
  InvocableSkillsController,
  InboxController,
  InboxItemsController,
  PlatformInboxController,
  // the account invalidation stream (inbox, request and capability hints)
  MeStreamController,
  ConversationStreamController,
  ConnectorContentController,
  ConnectorsController,
  ApprovalsController,
  LocalRestartController,
  OwnerDecisionsController,
  ToolGrantsController,
  QuestionsController,
  ExtensionToolsController,
  OAuthConnectController,
  OAuthCallbackController,
  SsoController,
  // a shell's browser handoff redeemed in the person's signed-in browser
  HandoffController,
  BindController,
  MeIdentitiesController,
  ChannelConnectionsController,
  DirectorySyncController,
  UiController,
  AdminUiController,
  SlotsController,
  FilePreviewersController,
  SharesController,
  ShareOpenController,
  SharePreviewsController,
  HtmlDocumentController,
  ExtensionPointDefaultsController,
  PlatformPointDefaultsController,
  OrgCapabilityAvailabilityController,
  PlatformCapabilityAvailabilityController,
  TrajectoryController,
  EvalSetsController,
  EvalRunsController,
  ModelPurposesController,
  OrgCatalogController,
  SetupChecksController,
  SetupGuidesController,
  OrgPluginUploadsController,
  OrgOwnedPluginsController,
  OrgComponentsController,
  AdminCatalogRequestsController,
  OrgThemesController,
  ThemeDeliveryController,
  PlatformThemeController,
  PlatformIconController,
  PlatformIconPublicController,
  DialInAuthController,
  ClientDeliveryController,
  OrgClientController,
  AdminClientController,
];

/**
 * The api role (nest kernel spec §2): the kernel API (`/api/v1/*`), imported by `KernelModule` only
 * when `roles` includes `api`. The global `AuthGuard` denies by default: every route without
 * `@Public()` requires credentials (the root module's health endpoints are marked `@Public()`).
 */
@Module({
  // Every domain module the controllers' services come from
  imports: [
    StorageModule,
    ModelsModule,
    SkillsModule,
    IdentityModule,
    OrgsModule,
    // the sealed reveals (SealedRevealsController)
    PlatformModule,
    AdminModule,
    CloudCredentialsModule,
    ExtensionsModule,
    CapabilityAvailabilityModule,
    PushHostModule,
    // push registrations and preferences under /api/v1/me
    PushModule,
    CatalogModule,
    // a plugin's suggested appearance (its own module: it writes through the org settings)
    AppearanceModule,
    ToolsModule,
    AgentsModule,
    ConversationsModule,
    BackgroundModule,
    DevicesModule,
    ExtensionDeviceAccessModule,
    DialInAuthModule,
    // the loaded dial-in providers GET /api/v1/meta reports (MetaController)
    DialInModule,
    RuntimeModule,
    ChannelsModule,
    EvalsModule,
    FilesModule,
    // the person's files: uploads, drafts, blobs
    LibraryReadModule,
    UiModule,
    InboxModule,
    // the account invalidation streams (me/stream): api role only
    MeStreamModule,
    ThemesModule,
    ClientModule,
    SetupModule,
    // automations (the controller comes with the HTTP routes)
    AutomationsModule,
    AutomationTemplatesModule,
    // the git gateway (run tickets; the gateway route comes with it)
    GitModule,
    // file sharing (shares of conversation files)
    SharesModule,
    BrowserKillContainmentModule,
    // HTML files rendered as sandboxed documents (the document token and route)
    HtmlModule,
    // the connect and link starts' handoff tickets (OAuthConnectController, SsoController)
    HandoffTicketsModule,
    HandoffModule,
  ],
  controllers: CONTROLLERS,
  providers: [
    SidebarObservations,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useExisting: PrincipalThrottlerGuard },
  ],
})
export class ApiModule {}
