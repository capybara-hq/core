import { Module } from "@nestjs/common";
import { BackgroundStoreModule } from "../background/store.module.js";
import { EventLogModule } from "../conversations/event-log.js";
import { DeviceProviderSelectionModule } from "../devices/device-provider-selection.module.js";
import { DialInRelayModule } from "../dial-in/relay.module.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { QueueModule } from "../infra/queue/queue.module.js";
import { ModelsModule } from "../models/models.module.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { StepLogModule } from "../runtime/step-log.js";
import { SigningModule } from "../signing/signing.module.js";
import { DeviceReportsModule } from "./device-reports.module.js";
import { DeviceServices } from "./device-services.js";
import { SandboxJobs } from "./jobs.js";
import { SandboxLeases } from "./leases.js";
import { LoopbackGrantLock, LoopbackGrants } from "./loopback-grants.js";
import { LoopbackLivePorts } from "./loopback-live-ports.js";
import { OperationAuthorityModule } from "./operation-authority.module.js";
import { OperationIntentsModule } from "./operation-intents.module.js";
import { PermissionAuthorityModule } from "./permission-authority.module.js";
import { PermissionFactsModule } from "./permission-facts.module.js";
import { SandboxProviderRegistryModule } from "./providers.module.js";
import { CommandReviewService } from "./review/review.service.js";
import { SandboxService } from "./sandbox.service.js";
import { ServiceNetworkAuthority } from "./service-network-authority.js";
import { ServiceNetworkDelivery } from "./service-network-delivery.js";
import { NetworkLedger } from "./service-network-ledger.js";

/**
 * Sandboxes: the one {@link SandboxService} (a device's file system and instance over the
 * `device-provider@1` provider, with the shared / exclusive leases of {@link SandboxLeases}), the review
 * every command passes in auto mode ({@link CommandReviewService}), device services
 * ({@link DeviceServices}) with their loopback port grants ({@link LoopbackGrants}), and the producer of the
 * one-off `sandbox-destroy-for` jobs (`MaintenanceProcessor` consumes them). The sweeps
 * (`SandboxSweepJobs`) are the worker role's (`WorkerModule`).
 */
@Module({
  imports: [
    SigningModule,
    // which providers serve an org: a use needs the device's provider on in its org
    DeviceProviderSelectionModule,
    SandboxProviderRegistryModule,
    // whether a dial-in device's machine is connected before a dispatch is recorded
    DialInRelayModule,
    DeviceReportsModule,
    PermissionAuthorityModule,
    PermissionFactsModule,
    OperationIntentsModule,
    OperationAuthorityModule,
    BackgroundStoreModule,
    // the command review's classifier: the `review` purpose, its hooks, usage and audit writes
    ModelsModule,
    ExtensionsModule,
    EventLogModule,
    StepLogModule,
    QueueModule.registerQueue(MAINTENANCE_QUEUE_NAME),
  ],
  providers: [
    SandboxService,
    SandboxLeases,
    SandboxJobs,
    CommandReviewService,
    ServiceNetworkAuthority,
    ServiceNetworkDelivery,
    NetworkLedger,
    DeviceServices,
    LoopbackLivePorts,
    LoopbackGrantLock,
    LoopbackGrants,
  ],
  exports: [
    SandboxProviderRegistryModule,
    PermissionAuthorityModule,
    SandboxService,
    SandboxLeases,
    ServiceNetworkDelivery,
    DeviceServices,
    LoopbackGrants,
    OperationIntentsModule,
    OperationAuthorityModule,
    SandboxJobs,
    CommandReviewService,
    DeviceReportsModule,
  ],
})
export class SandboxModule {}
