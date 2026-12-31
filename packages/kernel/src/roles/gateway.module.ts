import { Module } from "@nestjs/common";
import { ChannelsModule } from "../channels/channels.module.js";
import { ChannelSupervisor } from "../channels/supervisor.js";
import { ChannelWebhooks } from "../channels/webhook.js";
import { ExtensionDeviceAccessModule } from "../device-access/device-access.module.js";
import { DeviceStreamViewers } from "../device-access/viewer.js";
import { DevicesModule } from "../devices/devices.module.js";
import { DialInModule } from "../dial-in/dial-in.module.js";
import { DialInGateway } from "../dial-in/gateway.js";
import { GatewayObservations } from "../dial-in/gateway-observations.js";
import { GatewayRestarts } from "../dial-in/gateway-restarts.js";
import { SessionReadServer } from "../dial-in/session-read-server.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { AccountsModule } from "../identity/accounts.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import { OrgLockModule } from "../orgs/org-lock.js";
import { PermissionAuthorityModule } from "../sandbox/permission-authority.module.js";
import { SandboxModule } from "../sandbox/sandbox.module.js";
import { ServiceNetworksModule } from "../sandbox/service-networks.js";
import { GatewayRole } from "./gateway-role.js";

/**
 * The gateway role (nest kernel spec §2), imported by `KernelModule` only when `roles` includes
 * `gateway`: the channel long-connection supervisor, the webhook inbound (served as a raw Fastify
 * route, `http/gateway-routes.ts`), the device connections ({@link DialInGateway}, `GET
 * /device/connect`), the device stream viewers ({@link DeviceStreamViewers}, `GET /device/stream`)
 * and {@link GatewayRole}, which `KernelLifecycle` drives. It runs
 * no cron and no queue consumer (those are the worker role's).
 */
@Module({
  imports: [
    AccountsModule,
    ChannelsModule,
    DevicesModule,
    OrgLockModule,
    PermissionAuthorityModule,
    ExtensionsModule,
    DialInModule,
    InvalidationHintsModule,
    SandboxModule,
    ServiceNetworksModule,
    ExtensionDeviceAccessModule,
  ],
  providers: [
    ChannelSupervisor,
    ChannelWebhooks,
    GatewayObservations,
    GatewayRestarts,
    SessionReadServer,
    DialInGateway,
    DeviceStreamViewers,
    GatewayRole,
  ],
  exports: [GatewayRole],
})
export class GatewayModule {}
