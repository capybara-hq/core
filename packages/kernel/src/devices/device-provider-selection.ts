import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { CapabilityAvailability } from "../extensions/capability-availability.js";
import { ExtensionPointDefaults } from "../extensions/point-defaults.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { OrgSettingsService } from "../orgs/settings.service.js";
import { type DeviceProviderEntry, DeviceProviders } from "../sandbox/providers.js";
import { readPlatformDefaultProvider } from "./default-provider-setting.js";

/**
 * Which device providers serve an org: the loaded `device-provider@1` extensions switched on in it
 * (valid config), and the provider a new device gets by default. Everything is read at every call
 * (PG; no in-process cache). In-process providers (`DeviceProviders.register`) are never listed.
 */
@Injectable()
export class DeviceProviderSelection {
  constructor(
    @Inject(DeviceProviders)
    private readonly providers: Pick<DeviceProviders, "forDevice" | "registered">,
    @Inject(ExtensionPointDefaults)
    private readonly points: Pick<
      ExtensionPointDefaults,
      "providersFor" | "serves" | "servesEnabled"
    >,
    @Inject(OrgSettingsService) private readonly orgSettings: Pick<OrgSettingsService, "get">,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "fieldSource">,
    @Inject(KernelDb) private readonly kdb: Pick<KernelDb, "db">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(CapabilityAvailability) private readonly availability: CapabilityAvailability,
  ) {}

  /** The providers available for discovery and new devices, in extension-name order. */
  async onInOrg(orgId: string): Promise<DeviceProviderEntry[]> {
    const providers = await this.provisioningFor(orgId);
    return providers.filter(({ paused }) => !paused).map(({ entry }) => entry);
  }

  /** Admitted providers, including those that can only serve existing devices. */
  async provisioningFor(orgId: string): Promise<{ entry: DeviceProviderEntry; paused: boolean }[]> {
    const { providers } = await this.points.providersFor<DeviceProvider>(orgId, "device-provider");
    const entries = providers
      .map(({ extension }) => this.providers.forDevice(extension))
      .filter((entry) => entry !== undefined);
    return Promise.all(
      entries.map(async (entry) => ({
        entry,
        paused: await this.provisioningPaused(entry.plugin),
      })),
    );
  }

  async provisioningPaused(plugin: string): Promise<boolean> {
    return !(await this.availability.platformAllows("device-provider", plugin));
  }

  /**
   * Whether an existing device's provider still serves the org. A provisioning pause leaves
   * bound devices usable. Kernel-internal providers are available while registered locally.
   */
  async isOnInOrg(orgId: string, plugin: string): Promise<boolean> {
    if (this.providers.registered(plugin)) return true;
    if (this.providers.forDevice(plugin) === undefined) return false;
    return this.points.serves(orgId, "device-provider", plugin);
  }

  /**
   * {@link isOnInOrg} for a caller that has just read the provider's extension intent in the org
   * as on (`DialInHandlers.forDevice`): the intent query does not run again.
   */
  async isOnInOrgEnabled(orgId: string, plugin: string): Promise<boolean> {
    if (this.providers.registered(plugin)) return true;
    if (this.providers.forDevice(plugin) === undefined) return false;
    return this.points.servesEnabled(orgId, "device-provider", plugin);
  }

  /**
   * The provider a new device of `orgId` gets: the org's `deviceDefaultProvider`, else the
   * platform's `devices.defaultProvider`, returned only while it serves the org (the setting is
   * validated at write time and can go stale: unknown, unloaded or off in the org is none, never
   * another provider).
   */
  async defaultFor(orgId: string): Promise<DeviceProviderEntry | undefined> {
    const name = await this.defaultNameFor(orgId);
    if (name == null) return undefined;
    return (await this.onInOrg(orgId)).find((e) => e.plugin === name);
  }

  /** The saved default, before checking whether its provider can provision. */
  async defaultNameFor(orgId: string): Promise<string | null | undefined> {
    return (
      (await this.orgSettings.get(orgId)).deviceDefaultProvider ??
      (await readPlatformDefaultProvider(this.config, this.kdb.db, this.log)).provider
    );
  }
}
