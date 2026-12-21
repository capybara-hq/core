import { Global, Module } from "@nestjs/common";
import { ExtensionRegistryModule } from "../extensions/registry.js";
import { DeviceEnginePairingModule } from "./device-engine-pairing/device-engine-pairing.module.js";
import { DockerAllocations } from "./docker-allocations.js";
import { DockerDispatch } from "./docker-dispatch.js";
import { E2bDispatch } from "./e2b-dispatch.js";
import { DeviceKubernetesEnrollment } from "./kubernetes/enrollment.js";
import { KubernetesAllocations } from "./kubernetes-allocations.js";
import { KubernetesDispatch } from "./kubernetes-dispatch.js";
import { DeviceProviders } from "./providers.js";
@Module({
  imports: [ExtensionRegistryModule],
  providers: [DeviceProviders],
  exports: [DeviceProviders],
})
export class SandboxProviderRegistryModule {}

// Enrollment is shared by device creation and dispatch. Neither needs to import
// the other or depend on the server registering a global dispatch module.
@Module({
  providers: [DeviceKubernetesEnrollment],
  exports: [DeviceKubernetesEnrollment],
})
export class DeviceKubernetesEnrollmentModule {}

// Account administration and borrowed-pool CLI contexts also load the provider registry.
// Only the server graph has the locks and configuration needed for Docker dispatch.
@Global()
@Module({
  imports: [ExtensionRegistryModule, DeviceEnginePairingModule, DeviceKubernetesEnrollmentModule],
  providers: [
    DockerDispatch,
    DockerAllocations,
    E2bDispatch,
    KubernetesDispatch,
    KubernetesAllocations,
  ],
  exports: [
    DockerDispatch,
    DockerAllocations,
    E2bDispatch,
    KubernetesDispatch,
    KubernetesAllocations,
  ],
})
export class DockerDispatchModule {}
