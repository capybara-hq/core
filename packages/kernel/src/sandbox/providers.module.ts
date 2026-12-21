import { Global, Module } from "@nestjs/common";
import { ExtensionRegistryModule } from "../extensions/registry.js";
import { DeviceEnginePairingModule } from "./device-engine-pairing/device-engine-pairing.module.js";
import { DockerAllocations } from "./docker-allocations.js";
import { DockerDispatch } from "./docker-dispatch.js";
import { E2bDispatch } from "./e2b-dispatch.js";
import { DeviceProviders } from "./providers.js";
@Module({
  imports: [ExtensionRegistryModule],
  providers: [DeviceProviders],
  exports: [DeviceProviders],
})
export class SandboxProviderRegistryModule {}

// Account administration and borrowed-pool CLI contexts also load the provider registry.
// Only the server graph has the locks and configuration needed for Docker dispatch.
@Global()
@Module({
  imports: [ExtensionRegistryModule, DeviceEnginePairingModule],
  providers: [DockerDispatch, DockerAllocations, E2bDispatch],
  exports: [DockerDispatch, DockerAllocations, E2bDispatch],
})
export class DockerDispatchModule {}
