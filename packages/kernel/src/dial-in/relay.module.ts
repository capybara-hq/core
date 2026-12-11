import { Module } from "@nestjs/common";
import { DialInAccess } from "./access.js";
import { DeviceSettingsPush } from "./device-settings.js";
import { DialInRelay } from "./relay.js";
import { DeviceTargets } from "./targets.js";

/**
 * The caller side of the dial-in relay ({@link DialInRelay}, {@link DeviceTargets}), the
 * extensions' access to it ({@link DialInAccess}, behind `ctx.dialIn`) and the device settings
 * sent through it ({@link DeviceSettingsPush}). It needs only the global
 * infrastructure (PG, Redis, locks, config), so the extension host's module can import it.
 */
@Module({
  providers: [DeviceTargets, DialInRelay, DialInAccess, DeviceSettingsPush],
  exports: [DeviceTargets, DialInRelay, DialInAccess, DeviceSettingsPush],
})
export class DialInRelayModule {}
