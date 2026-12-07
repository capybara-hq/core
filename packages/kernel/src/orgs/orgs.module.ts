import { Module } from "@nestjs/common";
import { CatalogModule } from "../catalog/catalog.module.js";
import { EventLogModule } from "../conversations/event-log.js";
import { ErasureModule } from "../erasure/erasure.module.js";
import { EvalBudgetModule } from "../evals/budget.js";
import { CapabilityAvailabilityModule } from "../extensions/capability-availability.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { LifecycleHooksModule } from "../extensions/lifecycle-hooks.js";
import { IdentityModule } from "../identity/identity.module.js";
import { QueueModule } from "../infra/queue/queue.module.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import { PlatformModule } from "../platform/platform.module.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { RuntimeModule } from "../runtime/runtime.module.js";
import { SandboxModule } from "../sandbox/sandbox.module.js";
import { StorageModule } from "../storage/storage.module.js";
import { ToolsModule } from "../tools/tools.module.js";
import { DirectorySync } from "./directory-sync.js";
import { DirectorySyncStates } from "./directory-sync-state.js";
import { InvitationsService } from "./invitations.service.js";
import { MembersService } from "./members.service.js";
import { OrgNetworkAllowancesModule } from "./network-allowances.service.js";
import { Offboarding } from "./offboarding.js";
import { OrgLockModule } from "./org-lock.js";
import { OrgsService } from "./orgs.service.js";
import { OrgSecuritySettingsService } from "./security-settings.service.js";
import { OrgSettingsModule } from "./settings.service.js";

/**
 * Organizations: orgs, org settings, members, invitations, offboarding (its owed work goes through
 * the outbox), directory sync (the hourly scan cron, one-off syncs on the maintenance queue) and the
 * org network allowances (internal endpoints a super admin lets the org's extension requests reach).
 */
@Module({
  imports: [
    // invalidation hints its writers publish after their commit
    InvalidationHintsModule,
    IdentityModule,
    ErasureModule,
    StorageModule,
    // offboarding publishes the events it cancelled
    EventLogModule,
    OrgLockModule,
    OrgSettingsModule,
    PlatformModule,
    ExtensionsModule,
    CapabilityAvailabilityModule,
    // offboarding and the org delete record lifecycle hook deliveries
    LifecycleHooksModule,
    // offboarding clears credentials and cancels approvals and questions
    ToolsModule,
    // offboarding stops the member's runs
    RuntimeModule,
    // offboarding enqueues the destruction of the member's sandboxes
    SandboxModule,
    // cancels the deleted org's eval runs
    EvalBudgetModule,
    // a new org's plugin scope sync (the producer; the worker role consumes it)
    CatalogModule,
    // the producer side of directory-sync jobs (the maintenance processor consumes them)
    QueueModule.registerQueue(MAINTENANCE_QUEUE_NAME),
    OrgNetworkAllowancesModule,
  ],
  providers: [
    OrgsService,
    MembersService,
    InvitationsService,
    Offboarding,
    DirectorySync,
    DirectorySyncStates,
    OrgSecuritySettingsService,
  ],
  exports: [
    OrgLockModule,
    OrgSettingsModule,
    OrgSecuritySettingsService,
    OrgsService,
    MembersService,
    InvitationsService,
    Offboarding,
    DirectorySync,
    DirectorySyncStates,
    OrgNetworkAllowancesModule,
  ],
})
export class OrgsModule {}
