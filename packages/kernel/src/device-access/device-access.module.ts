import { Module } from "@nestjs/common";
import { DevicesModule } from "../devices/devices.module.js";
import { ExtensionRegistryModule } from "../extensions/registry.js";
import { PermissionAuthorityModule } from "../sandbox/permission-authority.module.js";
import { PermissionFactsModule } from "../sandbox/permission-facts.module.js";
import { SandboxProviderRegistryModule } from "../sandbox/providers.module.js";
import { SandboxModule } from "../sandbox/sandbox.module.js";
import { ToolsModule } from "../tools/tools.module.js";
import { DeviceAccessService } from "./device-access.service.js";
import { HostServiceGate } from "./host-gate.js";
import { HostServiceAccess } from "./host-services.js";
import { DeviceSiteGrantsModule } from "./site-grants.module.js";
import { DEVICE_ACCESS_BACKEND } from "./token.js";

/**
 * `ctx.deviceAccess` (browser use spec §7): {@link DeviceAccessService}. The extension host finds
 * it at the time of use (`ModuleRef`, {@link DEVICE_ACCESS_BACKEND}), since this module sits
 * above the host (sandbox, devices and tools all import the extensions module).
 */
@Module({
  // SandboxModule: device services and the command review; DevicesModule: the conversation's
  // device, who may use it and its allowlist write; ToolsModule: the questions;
  // ExtensionRegistryModule: an extension's approved manifest when a viewer opens;
  // PermissionFactsModule: the host gate's device sandbox; PermissionAuthorityModule: the locks and
  // the published config its admission reads under
  imports: [
    SandboxModule,
    SandboxProviderRegistryModule,
    DevicesModule,
    ToolsModule,
    ExtensionRegistryModule,
    DeviceSiteGrantsModule,
    PermissionFactsModule,
    PermissionAuthorityModule,
  ],
  providers: [
    HostServiceGate,
    HostServiceAccess,
    DeviceAccessService,
    { provide: DEVICE_ACCESS_BACKEND, useExisting: DeviceAccessService },
  ],
  exports: [DeviceAccessService, HostServiceAccess, DEVICE_ACCESS_BACKEND],
})
export class ExtensionDeviceAccessModule {}
