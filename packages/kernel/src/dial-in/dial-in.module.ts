import { Module } from "@nestjs/common";
import { DeviceProviderSelectionModule } from "../devices/device-provider-selection.module.js";
import { ExtensionRegistryModule } from "../extensions/registry.js";
import { SandboxProviderRegistryModule } from "../sandbox/providers.module.js";
import { SandboxModule } from "../sandbox/sandbox.module.js";
import { SignedOpsModule } from "../signing/signed-ops.js";
import { SigningModule } from "../signing/signing.module.js";
import { DialInHandlers } from "./handlers.js";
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
    SignedOpsModule,
    SigningModule,
    DialInRelayModule,
    DeviceProviderSelectionModule,
    ExtensionRegistryModule,
    SandboxModule,
    SandboxProviderRegistryModule,
  ],
  providers: [DialInMachines, MachineConsents, DialInHandlers],
  exports: [DialInRelayModule, DialInMachines, MachineConsents, DialInHandlers],
})
export class DialInModule {}
