import { Module } from "@nestjs/common";
import { AgentLookupModule } from "../agents/agent-lookup.js";
import { BackgroundModule } from "../background/background.module.js";
import { DevicesModule } from "../devices/devices.module.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { LibraryReadModule } from "../files/library-read.module.js";
import { InboxItemsModule } from "../inbox/inbox-items.service.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import { OrgLockModule } from "../orgs/org-lock.js";
import { ProvidersModule } from "../runtime/providers.js";
import { RuntimeModule } from "../runtime/runtime.module.js";
import { OperationAuthorityModule } from "../sandbox/operation-authority.module.js";
import { PermissionAuthorityModule } from "../sandbox/permission-authority.module.js";
import { PermissionFactsModule } from "../sandbox/permission-facts.module.js";
import { ServiceNetworksModule } from "../sandbox/service-networks.js";
import { SkillsModule } from "../skills/skills.module.js";
import { StorageModule } from "../storage/storage.module.js";
import { ToolsModule } from "../tools/tools.module.js";
import { ConversationAccessModule } from "./access.js";
import { ConversationArtifacts } from "./artifacts.js";
import { AttachmentsModule } from "./attachments.module.js";
import { ConversationLocationsModule } from "./conversation-locations.js";
import { ConversationsService } from "./conversations.service.js";
import { ConversationDeviceStatus } from "./device-status.js";
import { EventLogModule } from "./event-log.js";
import { ExternalConversationsModule } from "./external/external-conversations.service.js";
import { ConversationFiles } from "./files.js";
import { ConversationLeakCheckModule } from "./leak-check.js";
import { ConversationOutputs } from "./outputs-read.js";
import { PermissionProfileStoreModule } from "./permission-profile-store.module.js";
import { PermissionProfilesService } from "./permission-profiles.service.js";
import { ConversationQueue } from "./queue.service.js";
import { ReadPositions } from "./read-positions.js";
import { SidebarPinsService } from "./sidebar-pins.service.js";

/**
 * Conversations: the one {@link ConversationsService} (messages, model switches, skill
 * invocations, sub-agent views, abort), the queue, the file / artifact / output reads and the
 * conversation's device. The event log, the access check and the attachments are their own modules (the
 * skills and tools use them too) and are re-exported here.
 */
@Module({
  imports: [
    OrgLockModule,
    InvalidationHintsModule,
    ConversationLocationsModule,
    ServiceNetworksModule,
    OperationAuthorityModule,
    PermissionFactsModule,
    PermissionProfileStoreModule,
    PermissionAuthorityModule,
    EventLogModule,
    ConversationAccessModule,
    AttachmentsModule,
    // the files messages attach and the conversation's files read (file library)
    LibraryReadModule,
    AgentLookupModule,
    StorageModule,
    SkillsModule,
    ToolsModule,
    // the run control (start a run after a message, stop runs) and the model provider registry
    RuntimeModule,
    ProvidersModule,
    // the device a conversation is bound to, and its view
    DevicesModule,
    // the stop of a deleted conversation's background tasks
    BackgroundModule,
    // the leak check of a person's card values (its own module: the tools module uses it too)
    ConversationLeakCheckModule,
    // external conversations (their deletion is the conversation's; their routes share ours)
    ExternalConversationsModule,
    // a deleted external conversation's open request items leave the owner's inbox
    InboxItemsModule,
    // whether an external conversation's target serves the org
    ExtensionsModule,
  ],
  providers: [
    PermissionProfilesService,
    ConversationsService,
    ConversationQueue,
    ConversationOutputs,
    ConversationArtifacts,
    ConversationFiles,
    ConversationDeviceStatus,
    ReadPositions,
    SidebarPinsService,
  ],
  exports: [
    ConversationLocationsModule,
    OperationAuthorityModule,
    PermissionProfilesService,
    EventLogModule,
    ConversationAccessModule,
    AttachmentsModule,
    LibraryReadModule,
    ConversationsService,
    ConversationQueue,
    ConversationOutputs,
    ConversationArtifacts,
    ConversationFiles,
    ConversationDeviceStatus,
    ReadPositions,
    SidebarPinsService,
    ConversationLeakCheckModule,
    ExternalConversationsModule,
  ],
})
export class ConversationsModule {}
