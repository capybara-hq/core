import { Module } from "@nestjs/common";
import { EventLogModule } from "../conversations/event-log.js";
import { DevicesModule } from "../devices/devices.module.js";
import { ExtensionRegistryModule } from "../extensions/registry.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import { PermissionAuthorityModule } from "../sandbox/permission-authority.module.js";
import { SandboxProviderRegistryModule } from "../sandbox/providers.module.js";
import { SandboxModule } from "../sandbox/sandbox.module.js";
import { ToolsModule } from "../tools/tools.module.js";
import { DeviceAccessService } from "./device-access.service.js";
import { HostServiceGate } from "./host-gate.js";
import { HostIntents } from "./host-intents.js";
import { HostPlacements } from "./host-placements.js";
import { HostServiceAccess } from "./host-services.js";
import { ListingHistoryReader } from "./listing-history.js";
import { LocalAdmissions } from "./local-admissions.js";
import { DeviceSiteGrantsModule } from "./site-grants.module.js";
import { DEVICE_ACCESS_BACKEND, LISTING_HISTORY_BACKEND } from "./token.js";

/**
 * `ctx.deviceAccess` (browser use spec §7): {@link DeviceAccessService}. The extension host finds
 * it at the time of use (`ModuleRef`, {@link DEVICE_ACCESS_BACKEND}), since this module sits
 * above the host (sandbox, devices and tools all import the extensions module).
 */
@Module({
  // SandboxModule: device services and the command review; DevicesModule: the conversation's
  // device, who may use it and its allowlist write; ToolsModule: the questions;
  // ExtensionRegistryModule: an extension's approved manifest when a viewer opens;
  // PermissionAuthorityModule: the locks and the published config the host gate's admission reads
  // under
  imports: [
    EventLogModule,
    InvalidationHintsModule,
    SandboxModule,
    SandboxProviderRegistryModule,
    DevicesModule,
    ToolsModule,
    ExtensionRegistryModule,
    DeviceSiteGrantsModule,
    PermissionAuthorityModule,
  ],
  providers: [
    HostPlacements,
    LocalAdmissions,
    HostIntents,
    HostServiceGate,
    HostServiceAccess,
    DeviceAccessService,
    // the listing's change counters (isolated device access routes design, PR 3a)
    ListingHistoryReader,
    { provide: DEVICE_ACCESS_BACKEND, useExisting: DeviceAccessService },
    { provide: LISTING_HISTORY_BACKEND, useExisting: ListingHistoryReader },
  ],
  exports: [
    HostIntents,
    HostPlacements,
    DeviceAccessService,
    HostServiceAccess,
    ListingHistoryReader,
    DEVICE_ACCESS_BACKEND,
    LISTING_HISTORY_BACKEND,
  ],
})
export class ExtensionDeviceAccessModule {}
