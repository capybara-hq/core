import { Module } from "@nestjs/common";
import type { KernelConfig } from "../../config/schema.js";
import type { KernelLogger } from "../../log.js";
import { DeviceKubernetesEnrollment } from "../../sandbox/kubernetes/enrollment.js";
import { openKernelCli } from "./kernel-cli.module.js";

@Module({ providers: [DeviceKubernetesEnrollment] })
class DeviceKubernetesCliModule {}

export async function openDeviceKubernetesCli(
  config: KernelConfig,
  opts: { logger: KernelLogger },
) {
  const app = await openKernelCli(config, {
    logger: opts.logger,
    modules: [DeviceKubernetesCliModule],
  });
  const enrollment = app.get(DeviceKubernetesEnrollment);
  return {
    state: () => enrollment.state(),
    measure: () => enrollment.measure(AbortSignal.timeout(30000)),
    enroll: (confirmation: Parameters<DeviceKubernetesEnrollment["enroll"]>[1]) =>
      enrollment.enroll(AbortSignal.timeout(30000), confirmation),
    close: () => app.close(),
  };
}
