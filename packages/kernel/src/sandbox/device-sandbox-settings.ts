import type { PermissionProfile } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { KernelConfig } from "../config/schema.js";
import {
  AllowedProfilesSchema,
  PermissionProfileSchema,
} from "../conversations/permission-profiles.schemas.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import type { KernelLogger } from "../log.js";
import {
  invalidDeviceNetwork,
  NetworkModeSchema,
  PlatformNetworkHostsSchema,
  StoredDeviceNetworkSettingSchema,
  StoredPlatformNetworkHostsSchema,
} from "../orgs/device-network-setting.js";
import type { DeviceNetworkMode } from "./device-sandbox.js";

export { AllowedProfilesSchema };
export const DEVICES_ALLOWED_PROFILES_SETTING = "devicesAllowedProfiles";
export const DEFAULT_ALLOWED_PROFILES = PermissionProfileSchema.options;
export const DEVICES_ALLOWED_PROFILES_PATCH = z
  .object({ value: AllowedProfilesSchema.nullable() })
  .strict();
/** The `deployment_settings` key of the super admin's network choice. */
export const DEVICES_NETWORK_SETTING = "devicesNetwork";

/** What a deployment with neither the startup config nor the stored choice says. */
export const DEVICE_SANDBOX_DEFAULTS = {
  network: { mode: "allowlist", hosts: [] as string[] },
} as const;

/** A stored policy must contain both leaves, even when a configured winner masks one. */
export const DevicesNetworkStoredSchema = z.strictObject({
  mode: NetworkModeSchema,
  hosts: StoredPlatformNetworkHostsSchema,
});
export type DevicesNetworkStored = z.infer<typeof DevicesNetworkStoredSchema>;

/** Both stored choices. */
export interface StoredDeviceSandbox {
  /** Missing delegates to defaults. Null marks a corrupt stored policy. */
  network: DevicesNetworkStored | null | undefined;
  allowedProfiles?: PermissionProfile[] | undefined;
}

export const DEVICES_NETWORK_PATCH = DevicesNetworkStoredSchema.extend({
  hosts: PlatformNetworkHostsSchema,
})
  .partial()
  .refine((p) => p.mode !== undefined || p.hosts !== undefined, {
    message: "Give mode, hosts or both",
  });
export type DevicesNetworkPatch = z.infer<typeof DEVICES_NETWORK_PATCH>;

/** Where an effective value comes from. */
export type DeviceSandboxSource = "env" | "file" | "nacos" | "db" | "default";
type ConfigSource = Exclude<DeviceSandboxSource, "db" | "default">;

export interface DevicesNetworkView extends DevicesNetworkStored {
  sources: { mode: DeviceSandboxSource; hosts: DeviceSandboxSource };
  locked: { mode: boolean; hosts: boolean };
}

export interface AllowedProfilesView {
  value: PermissionProfile[];
  source: DeviceSandboxSource;
}

export interface DeviceSandboxSettingsView {
  network: DevicesNetworkView;
  allowedProfiles: AllowedProfilesView;
}

/** The startup config's values and where each comes from (undefined: not set there). */
export interface ConfiguredDeviceSandbox {
  networkMode?: DeviceNetworkMode | undefined;
  networkHosts?: string[] | undefined;
  allowedProfiles?: PermissionProfile[] | undefined;
  sources: {
    networkMode?: ConfigSource | undefined;
    networkHosts?: ConfigSource | undefined;
    allowedProfiles?: ConfigSource | undefined;
  };
}

export function parseStoredDevicesNetwork(
  value: unknown,
  log?: Pick<KernelLogger, "warn">,
): StoredDeviceSandbox["network"] {
  if (value === undefined) return undefined;
  const parsed = DevicesNetworkStoredSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  log?.warn("Invalid deployment network policy, denying public access", {
    key: DEVICES_NETWORK_SETTING,
  });
  return null;
}

export function applyDevicesNetworkPatch(
  stored: StoredDeviceSandbox["network"],
  patch: DevicesNetworkPatch,
): DevicesNetworkStored {
  return DevicesNetworkStoredSchema.parse({
    ...(stored ?? DEVICE_SANDBOX_DEFAULTS.network),
    ...DEVICES_NETWORK_PATCH.parse(patch),
  });
}

/** Resolve both network leaves from the same locked snapshot. */
export function resolveDeviceSandboxSettings(
  configured: ConfiguredDeviceSandbox,
  stored: StoredDeviceSandbox,
): DeviceSandboxSettingsView {
  const pick = <T>(
    value: T | undefined,
    source: ConfigSource | undefined,
    fromDb: T | undefined,
    fallback: T,
  ): { value: T; source: DeviceSandboxSource } => {
    if (value !== undefined && source !== undefined) return { value, source };
    if (fromDb !== undefined) return { value: fromDb, source: "db" };
    return { value: fallback, source: "default" };
  };
  const defaults = DEVICE_SANDBOX_DEFAULTS.network;
  const mode = pick(
    configured.networkMode,
    configured.sources.networkMode,
    stored.network?.mode,
    defaults.mode,
  );
  const hosts = pick(
    configured.networkHosts,
    configured.sources.networkHosts,
    stored.network?.hosts,
    defaults.hosts,
  );
  const corrupt = stored.network === null;
  const profiles = pick(
    configured.allowedProfiles,
    configured.sources.allowedProfiles,
    stored.allowedProfiles,
    [...DEFAULT_ALLOWED_PROFILES],
  );
  return {
    allowedProfiles: profiles,
    network: {
      mode: corrupt ? defaults.mode : mode.value,
      hosts: corrupt ? [] : [...hosts.value],
      sources: corrupt ? { mode: "db", hosts: "db" } : { mode: mode.source, hosts: hosts.source },
      locked: {
        mode: configured.networkMode !== undefined,
        hosts: configured.networkHosts !== undefined,
      },
    },
  };
}

/** The plain settings of a view. */
export const deviceSandboxSettingsOf = (view: DeviceSandboxSettingsView) => ({
  allowedProfiles: view.allowedProfiles.value,
  network: { mode: view.network.mode, hosts: view.network.hosts },
});

/** The startup config's values and sources. */
export function configuredDeviceSandbox(
  config: Pick<KernelConfigService, "get" | "fieldSource">,
): ConfiguredDeviceSandbox {
  // optional chaining: partial config stubs (tests, the CLI) may leave the section out
  const d = config.get().devices as Partial<KernelConfig["devices"]> | undefined;
  return {
    networkMode: d?.network?.mode,
    networkHosts: d?.network?.hosts,
    allowedProfiles: d?.allowedProfiles,
    sources: {
      networkMode: config.fieldSource("devices.network.mode"),
      networkHosts: config.fieldSource("devices.network.hosts"),
      allowedProfiles: config.fieldSource("devices.allowedProfiles"),
    },
  };
}

/** Read the current deployment choices in the caller's transaction. */
export async function readStoredDeviceSandbox(
  db: KernelSchemaDb,
  log?: Pick<KernelLogger, "warn">,
): Promise<StoredDeviceSandbox> {
  const rows = await db
    .selectFrom("deployment_settings")
    .select(["key", "value"])
    .where("key", "in", [DEVICES_NETWORK_SETTING, DEVICES_ALLOWED_PROFILES_SETTING])
    .execute();
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const stored = <T>(key: string, schema: z.ZodType<T>, fallback: T): T | undefined => {
    if (!values.has(key)) return undefined;
    const parsed = schema.safeParse(values.get(key));
    if (parsed.success) return parsed.data;
    log?.warn("invalid deployment setting; using its narrowest value", { key });
    return fallback;
  };
  return {
    network: parseStoredDevicesNetwork(values.get(DEVICES_NETWORK_SETTING), log),
    allowedProfiles: stored(
      DEVICES_ALLOWED_PROFILES_SETTING,
      z
        .object({ value: AllowedProfilesSchema.optional() })
        .strict()
        .transform(({ value }) => value),
      ["request-approval"],
    ),
  };
}

/**
 * The platform's effective device sandbox settings with their sources, read live from PG at every
 * use (so a change applies on every replica at once): see {@link resolveDeviceSandboxSettings}.
 */
export async function readDeviceSandboxSettingsView(
  db: KernelSchemaDb,
  config: Pick<KernelConfigService, "get" | "fieldSource">,
  log?: Pick<KernelLogger, "warn">,
): Promise<DeviceSandboxSettingsView> {
  const configured = configuredDeviceSandbox(config);
  return resolveDeviceSandboxSettings(configured, await readStoredDeviceSandbox(db, log));
}

/** The platform's effective device sandbox settings. */
export async function readDeviceSandboxSettings(
  db: KernelSchemaDb,
  config: Pick<KernelConfigService, "get" | "fieldSource">,
  log?: Pick<KernelLogger, "warn">,
) {
  return deviceSandboxSettingsOf(await readDeviceSandboxSettingsView(db, config, log));
}

export const OrgDeviceSandboxStoredSchema = z.object({
  allowedProfiles: AllowedProfilesSchema.optional().catch(["request-approval"]),
  deviceNetwork: StoredDeviceNetworkSettingSchema.nullish()
    .transform((v) => v ?? undefined)
    .catch(invalidDeviceNetwork)
    .optional(),
});

/** Read the org's current choices. A missing choice follows the platform. */
export function orgDeviceSandboxOf(raw: unknown): z.infer<typeof OrgDeviceSandboxStoredSchema> {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return { deviceNetwork: invalidDeviceNetwork() };
  return OrgDeviceSandboxStoredSchema.parse(raw);
}

export function effectiveAllowedProfiles(
  platform: readonly PermissionProfile[],
  org: readonly PermissionProfile[] | undefined,
): PermissionProfile[] {
  return org === undefined ? [...platform] : platform.filter((profile) => org.includes(profile));
}
