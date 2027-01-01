import { Module } from "@nestjs/common";
import { DeviceProviderSelectionModule } from "../devices/device-provider-selection.module.js";
import { ExtensionRegistryModule } from "../extensions/registry.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import { SandboxProviderRegistryModule } from "../sandbox/providers.module.js";
import { SandboxModule } from "../sandbox/sandbox.module.js";
import { ServiceNetworksModule } from "../sandbox/service-networks.js";
import { DialInHandlers } from "./handlers.js";
import { IsolatedDeviceWiring } from "./isolated-wiring.js";
import { MachineConsents } from "./machine-consent.js";
import { DialInMachines } from "./machines.js";
import { DialInRelayModule } from "./relay.module.js";

/**
 * The dial-in side of signed-in machines (device provider spec §5): the caller side of the
 * relay ({@link DialInRelayModule}), the machines and their credentials ({@link DialInMachines}),
 * the consent their owners report ({@link MachineConsents}) and the providers' dial-in handlers
 * ({@link DialInHandlers}). Imported on every role: any
 * replica may run an operation on a device (the socket itself is held by the gateway role,
 * `DialInGateway`).
 */
@Module({
  imports: [
    InvalidationHintsModule,
    ServiceNetworksModule,
    DialInRelayModule,
    DeviceProviderSelectionModule,
    ExtensionRegistryModule,
    SandboxModule,
    SandboxProviderRegistryModule,
  ],
  providers: [DialInMachines, MachineConsents, DialInHandlers, IsolatedDeviceWiring],
  exports: [DialInRelayModule, DialInMachines, MachineConsents, DialInHandlers],
})
export class DialInModule {}
