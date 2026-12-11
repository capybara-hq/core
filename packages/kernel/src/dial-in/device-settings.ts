import {
  DEVICE_DIAL_IN_PROTOCOL,
  type DeviceKeepAwake,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { Inject, Injectable } from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { DialInRelay } from "./relay.js";

/**
 * The settings of a device with an owner that its machine applies (device model simplification
 * design, §6.1): keep awake. They carry no security meaning, so they travel best effort, as a
 * `settings` request the machine answers with null: after each hello of a `capybara-device`
 * connection ({@link sendCurrent}) and on every change ({@link send}). No outbox: a machine that
 * misses one gets the current value with its next hello.
 */
@Injectable()
export class DeviceSettingsPush {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(DialInRelay) private readonly relay: Pick<DialInRelay, "notify">,
  ) {}

  /** Sends `keepAwake` to the device's connected machine; false when none took it. */
  send(deviceId: string, keepAwake: DeviceKeepAwake): Promise<boolean> {
    return this.relay.notify(deviceId, { op: "settings", args: { keepAwake } });
  }

  /**
   * After the hello of a connection speaking `protocol` (in the device's org scope): sends the
   * stored setting when one is set (the machine's default otherwise). Only `capybara-device`
   * understands the request.
   */
  async sendCurrent(orgId: string, deviceId: string, protocol: string): Promise<boolean> {
    if (protocol !== DEVICE_DIAL_IN_PROTOCOL) return false;
    const row = await this.db
      .selectFrom("devices")
      .select(["keep_awake"])
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!row?.keep_awake) return false;
    return this.send(deviceId, row.keep_awake);
  }
}
