import type { DialInHandler } from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { Inject, Injectable } from "@nestjs/common";
import { DeviceProviderSelection } from "../devices/device-provider-selection.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { type DeviceProviderEntry, DeviceProviders } from "../sandbox/providers.js";

/** The provider serving a device over the dial-in channel, and the protocol its machines speak. */
export interface DialInServing {
  plugin: string;
  protocol: string;
  handler: DialInHandler;
}

/**
 * Why a device has no dial-in handler: its provider declares no `permissions.dialIn` (or the
 * device has none); is switched off (`off`, {@link DialInHandlers.switchedOff}: the only kind on
 * which the gateway closes the machine with 4004 and owes its host service stops); is not loaded
 * in this process for another reason (`unloaded`); or is on but does not serve the org now
 * (`unconfigured`: an effective config that is not valid or could not be read, `configured()`
 * false or throwing; never destructive).
 */
export interface DialInUnavailable {
  unavailable: "not-dial-in" | "off" | "unloaded" | "unconfigured";
}

/**
 * The dial-in handlers of devices: the device's provider (`devices.provider`), the protocol its
 * manifest declares (`permissions.dialIn.protocol`) and its `DeviceProvider.dialIn`, served only
 * while the provider is on in the device's org ({@link switchedOff}, {@link DeviceProviderSelection.isOnInOrgEnabled}). Read
 * at every call (PG and the process's extension registry; nothing cached).
 */
@Injectable()
export class DialInHandlers {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(DeviceProviders)
    private readonly providers: Pick<DeviceProviders, "forDevice" | "loaded" | "registered">,
    @Inject(DeviceProviderSelection)
    private readonly selection: Pick<
      DeviceProviderSelection,
      "isOnInOrgEnabled" | "provisioningFor"
    >,
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "current">,
  ) {}

  // org-filter: deviceId is the device of an authenticated machine connection (the gateway); the
  // device row supplies its org
  async forDevice(deviceId: string): Promise<DialInServing | DialInUnavailable> {
    const row = await this.kdb.db
      .selectFrom("devices")
      .select(["org_id", "provider"])
      .where("id", "=", deviceId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!row || row.provider === null) return { unavailable: "not-dial-in" };
    const plugin = row.provider;
    const entry = this.providers.forDevice(plugin);
    const protocol = entry === undefined ? undefined : this.protocolOf(entry);
    if (entry !== undefined && protocol === undefined) return { unavailable: "not-dial-in" };
    if (await this.switchedOff(row.org_id, plugin)) return { unavailable: "off" };
    if (entry === undefined || protocol === undefined) return { unavailable: "unloaded" };
    // switchedOff just read the intent as on (or the provider is kernel-internal): only its
    // candidacy is checked here, the intent query does not run twice
    if (!(await this.selection.isOnInOrgEnabled(row.org_id, plugin)))
      return { unavailable: "unconfigured" };
    return { plugin, protocol, handler: entry.impl.dialIn as DialInHandler };
  }

  /**
   * Whether `plugin` is switched off for `orgId`, read from the switch state only (the caller's
   * org scope): disabled on the deployment (its install record not `enabled`), uninstalled (no
   * install record, not loaded here and no replica declaring it in its startup config), or its
   * extension intent off in the org (the org's switch, the catalog item's scope and switch, the
   * grant's reach: `isExtensionEnabled`). A kernel-internal provider is never off. Config, secret
   * and `configured()` state take no part (a provider on but unconfigured is not off), and a read
   * that fails throws: nothing destructive follows from an error.
   */
  async switchedOff(orgId: string, plugin: string): Promise<boolean> {
    if (this.providers.registered(plugin)) return false;
    const db = this.kdb.db;
    const install = await db
      .selectFrom("extension_installs")
      .select("desired_state")
      .where("name", "=", plugin)
      .executeTakeFirst();
    if (install !== undefined && install.desired_state !== "enabled") return true;
    if (install === undefined && this.providers.forDevice(plugin) === undefined) {
      const declared = await db
        .selectFrom("extension_replica_status")
        .select("plugin")
        .where("plugin", "=", plugin)
        .where("source", "=", "config")
        .executeTakeFirst();
      if (declared === undefined) return true;
    }
    return !(await isExtensionEnabled(db, orgId, plugin));
  }

  /**
   * The dial-in providers admitted in this org, their protocol and whether new devices may
   * be created. A provisioning pause leaves re-pairing an existing device available.
   */
  async onInOrg(
    orgId: string,
  ): Promise<{ plugin: string; protocol: string; canCreate: boolean }[]> {
    const out: { plugin: string; protocol: string; canCreate: boolean }[] = [];
    for (const { entry, paused } of await this.selection.provisioningFor(orgId)) {
      const protocol = this.protocolOf(entry);
      if (protocol !== undefined) out.push({ plugin: entry.plugin, protocol, canCreate: !paused });
    }
    return out;
  }

  /**
   * The dial-in providers loaded in this process, in any org or none, each with the protocol its
   * machines speak (registry order). Read at every call; `GET /api/v1/meta` reports from it
   * whether machines running `capybara-device` can connect at all.
   */
  loaded(): { plugin: string; protocol: string }[] {
    const out: { plugin: string; protocol: string }[] = [];
    for (const e of this.providers.loaded()) {
      const protocol = this.protocolOf(e);
      if (protocol !== undefined) out.push({ plugin: e.plugin, protocol });
    }
    return out;
  }

  /**
   * The protocol a provider's machines speak, when it serves devices over the dial-in channel:
   * its manifest's `permissions.dialIn.protocol` and a `DeviceProvider.dialIn` handler (an
   * in-process provider has no manifest, so none). Undefined otherwise.
   */
  private protocolOf(entry: DeviceProviderEntry): string | undefined {
    if (entry.impl.dialIn === undefined) return undefined;
    const protocol = this.registry.current(entry.plugin)?.manifest.permissions?.dialIn?.protocol;
    if (protocol?.startsWith("capybara-device/") && protocol !== DEVICE_DIAL_IN_PROTOCOL)
      return undefined;
    return protocol;
  }
}
