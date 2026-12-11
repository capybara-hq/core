import { Module } from "@nestjs/common";
import { PermissionAuthorityModule } from "./permission-authority.module.js";
import { DevicePrivateHosts } from "./private-hosts.js";
import { DEVICE_PRIVATE_HOSTS } from "./private-hosts.token.js";

/** A device's remembered private hosts ({@link DevicePrivateHosts}). */
@Module({
  imports: [PermissionAuthorityModule],
  providers: [
    DevicePrivateHosts,
    { provide: DEVICE_PRIVATE_HOSTS, useExisting: DevicePrivateHosts },
  ],
  exports: [DevicePrivateHosts, DEVICE_PRIVATE_HOSTS],
})
export class PrivateHostsModule {}
