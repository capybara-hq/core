import { Inject, Injectable } from "@nestjs/common";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { ExtensionHost } from "./host.js";

@Injectable()
export class SandboxSweepJob {
  constructor(
    @Inject(ExtensionHost) private readonly host: ExtensionHost,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}
  @LockedInterval("extension-kubernetes-probe", () => 600000)
  async probe(signal?: AbortSignal) {
    await this.host.refreshKubernetesIsolation(signal);
  }
  @LockedInterval("device-kubernetes-probe", () => 600000, { runOnStart: true })
  async probeDevice(signal?: AbortSignal) {
    await this.host.refreshDeviceIsolation(signal);
  }
  @LockedInterval("extension-kubernetes-sweep", () => 30000, { runOnStart: true })
  async sweep(signal?: AbortSignal) {
    await this.host.sweepKubernetesSandboxes(signal);
  }
}
