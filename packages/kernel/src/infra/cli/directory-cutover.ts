import { Module } from "@nestjs/common";
import type { KernelConfig } from "../../config/schema.js";
import {
  type CutoverInput,
  DirectoryCutover,
  DirectoryOutbox,
} from "../../devices/directory-cutover.js";
import { DirectoryCutoverGuard } from "../../devices/directory-cutover-guard.js";
import type { KernelLogger } from "../../log.js";
import { PermissionCeilingWritesModule } from "../../sandbox/permission-authority.module.js";
import { OutboxService } from "../outbox/outbox.service.js";
import { openKernelCli } from "./kernel-cli.module.js";

@Module({
  imports: [PermissionCeilingWritesModule],
  providers: [DirectoryCutoverGuard, DirectoryCutover],
})
class DirectoryMaintenanceModule {}

export async function openDirectoryMaintenance(config: KernelConfig, logger: KernelLogger) {
  const rejectOutbox = new DirectoryOutbox();
  const app = await openKernelCli(config, {
    logger,
    redis: false,
    rejectOutbox,
    modules: [DirectoryMaintenanceModule],
  });
  try {
    const services = app.get(OutboxService, { each: true });
    if (services.length !== 1 || !Object.is(services[0], rejectOutbox))
      throw new Error("Unexpected maintenance outbox");
    rejectOutbox.assertClean();
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

export async function withdrawDeviceDirectories(
  config: KernelConfig,
  logger: KernelLogger,
  input: CutoverInput,
) {
  const app = await openDirectoryMaintenance(config, logger);
  try {
    return await app.get(DirectoryCutover).run(input);
  } finally {
    await app.close();
  }
}
