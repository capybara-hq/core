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
  DeviceNetworkSettingSchema,
  invalidDeviceNetwork,
  NetworkModeSchema,
  PlatformNetworkHostsSchema,
} from "../orgs/device-network-setting.js";
import {
  type DeviceNetworkMode,
  type DeviceProjectReach,
  narrowerProjectReach,
} from "./device-sandbox.js";

export { AllowedProfilesSchema };
export const ProjectReachSchema = z.enum(["workspace", "paths", "machine"]);
export const DEVICES_ALLOWED_PROFILES_SETTING = "devicesAllowedProfiles";
export const DEVICES_PROJECT_REACH_SETTING = "devicesProjectReach";
export const DEFAULT_ALLOWED_PROFILES = PermissionProfileSchema.options;
export const DEVICES_ALLOWED_PROFILES_PATCH = z
  .object({ value: AllowedProfilesSchema.nullable() })
  .strict();
export const DEVICES_PROJECT_REACH_PATCH = z
  .object({ ceiling: ProjectReachSchema.nullable() })
  .strict();

export type OutsideSandboxPermission = "allowed" | "off";

/** The `deployment_settings` key of the super admin's outside-sandbox choice. */
export const DEVICES_OUTSIDE_SANDBOX_SETTING = "devicesOutsideSandbox";

/** The `deployment_settings` key of the super admin's network choice. */
export const DEVICES_NETWORK_SETTING = "devicesNetwork";

/** What a deployment with neither the startup config nor the stored choice says. */
export const DEVICE_SANDBOX_DEFAULTS = {
  outsideSandbox: "allowed",
  network: { mode: "allowlist", hosts: [] as string[] },
} as const;

const Permission = z.enum(["allowed", "off"]);

/** The stored outside-sandbox choice: `permission` absent follows the default. */
export const DevicesOutsideSandboxStoredSchema = z
  .object({ permission: Permission.optional() })
  .strict();
export type DevicesOutsideSandboxStored = z.infer<typeof DevicesOutsideSandboxStoredSchema>;

/** A stored policy must contain both leaves, even when a configured winner masks one. */
export const DevicesNetworkStoredSchema = z.strictObject({
  mode: NetworkModeSchema,
  hosts: PlatformNetworkHostsSchema,
});
export type DevicesNetworkStored = z.infer<typeof DevicesNetworkStoredSchema>;

/** Both stored choices. */
export interface StoredDeviceSandbox {
  outsideSandbox: DevicesOutsideSandboxStored;
  /** Missing delegates to defaults. Null marks a corrupt stored policy. */
  network: DevicesNetworkStored | null | undefined;
  allowedProfiles?: PermissionProfile[] | undefined;
  projectReach?: DeviceProjectReach | undefined;
}

/**
 * A change of the stored outside-sandbox choice (`PUT /api/v1/admin/settings`
 * `devicesOutsideSandbox`): `permission: null` clears it, back to the default `allowed`.
 */
export const DEVICES_OUTSIDE_SANDBOX_PATCH = z
  .object({ permission: Permission.nullable() })
  .strict();
export type DevicesOutsideSandboxPatch = z.infer<typeof DEVICES_OUTSIDE_SANDBOX_PATCH>;

export const DEVICES_NETWORK_PATCH = DevicesNetworkStoredSchema.partial().refine(
  (p) => p.mode !== undefined || p.hosts !== undefined,
  { message: "Give mode, hosts or both" },
);
export type DevicesNetworkPatch = z.infer<typeof DEVICES_NETWORK_PATCH>;

/** Where an effective value comes from. */
export type DeviceSandboxSource = "env" | "file" | "nacos" | "db" | "default";
type ConfigSource = Exclude<DeviceSandboxSource, "db" | "default">;

/** The admin console's view of the outside-sandbox ceiling. */
export interface DevicesOutsideSandboxView {
  permission: OutsideSandboxPermission;
  source: DeviceSandboxSource;
}

export interface DevicesNetworkView extends DevicesNetworkStored {
  sources: { mode: DeviceSandboxSource; hosts: DeviceSandboxSource };
  locked: { mode: boolean; hosts: boolean };
}

export interface AllowedProfilesView {
  value: PermissionProfile[];
  source: DeviceSandboxSource;
}

export interface ProjectReachView {
  ceiling: DeviceProjectReach;
  source: { ceiling: DeviceSandboxSource };
}

export interface DeviceSandboxSettingsView {
  outsideSandbox: DevicesOutsideSandboxView;
  network: DevicesNetworkView;
  allowedProfiles: AllowedProfilesView;
  projectReach: ProjectReachView;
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

/**
 * Parses a stored outside-sandbox choice: missing -> `{}`; invalid -> `{ permission: "off" }` with
 * a warning, narrower, never wider.
 */
export function parseStoredDevicesOutsideSandbox(
  value: unknown,
  log?: Pick<KernelLogger, "warn">,
): DevicesOutsideSandboxStored {
  if (value === undefined) return {};
  const parsed = DevicesOutsideSandboxStoredSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  log?.warn("invalid deployment setting; it reads as running outside the sandbox off", {
    key: DEVICES_OUTSIDE_SANDBOX_SETTING,
  });
  return { permission: "off" };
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

/** The stored outside-sandbox choice with `patch` applied (`permission: null` clears it). */
export function applyDevicesOutsideSandboxPatch(
  _stored: DevicesOutsideSandboxStored,
  patch: DevicesOutsideSandboxPatch,
): DevicesOutsideSandboxStored {
  return patch.permission === null ? {} : { permission: patch.permission };
}

export function applyDevicesNetworkPatch(
  stored: StoredDeviceSandbox["network"],
  patch: DevicesNetworkPatch,
): DevicesNetworkStored {
  return DevicesNetworkStoredSchema.parse({
    ...(stored ?? DEVICE_SANDBOX_DEFAULTS.network),
    ...patch,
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
  ): { value: T; source: DeviceSandboxSource } =>
    value !== undefined && source !== undefined
      ? { value, source }
      : fromDb !== undefined
        ? { value: fromDb, source: "db" }
        : { value: fallback, source: "default" };
  const outside = pick(
    undefined,
    undefined,
    stored.outsideSandbox.permission,
    DEVICE_SANDBOX_DEFAULTS.outsideSandbox,
  );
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
  const reach = pick<DeviceProjectReach>(undefined, undefined, stored.projectReach, "machine");
  return {
    allowedProfiles: profiles,
    projectReach: { ceiling: reach.value, source: { ceiling: reach.source } },
    outsideSandbox: { permission: outside.value, source: outside.source },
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
  outsideSandbox: view.outsideSandbox.permission,
  allowedProfiles: view.allowedProfiles.value,
  projectReach: view.projectReach.ceiling,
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
    .where("key", "in", [
      DEVICES_OUTSIDE_SANDBOX_SETTING,
      DEVICES_NETWORK_SETTING,
      DEVICES_ALLOWED_PROFILES_SETTING,
      DEVICES_PROJECT_REACH_SETTING,
    ])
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
    outsideSandbox: parseStoredDevicesOutsideSandbox(
      values.get(DEVICES_OUTSIDE_SANDBOX_SETTING),
      log,
    ),
    network: parseStoredDevicesNetwork(values.get(DEVICES_NETWORK_SETTING), log),
    allowedProfiles: stored(
      DEVICES_ALLOWED_PROFILES_SETTING,
      z
        .object({ value: AllowedProfilesSchema.optional() })
        .strict()
        .transform(({ value }) => value),
      ["request-approval"],
    ),
    projectReach: stored(
      DEVICES_PROJECT_REACH_SETTING,
      z
        .object({ ceiling: ProjectReachSchema.optional() })
        .strict()
        .transform(({ ceiling }) => ceiling),
      "workspace",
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

/** The platform's effective device sandbox settings (the layer `effectiveDeviceSandbox` takes). */
export async function readDeviceSandboxSettings(
  db: KernelSchemaDb,
  config: Pick<KernelConfigService, "get" | "fieldSource">,
  log?: Pick<KernelLogger, "warn">,
) {
  return deviceSandboxSettingsOf(await readDeviceSandboxSettingsView(db, config, log));
}

export const OrgDeviceSandboxStoredSchema = z.object({
  allowedProfiles: AllowedProfilesSchema.optional().catch(["request-approval"]),
  projectReach: ProjectReachSchema.optional().catch("workspace"),
  outsideSandbox: Permission.optional().catch("off"),
  deviceNetwork: DeviceNetworkSettingSchema.nullish()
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

export function effectiveProjectReach(
  platform: DeviceProjectReach,
  org: DeviceProjectReach | undefined,
): DeviceProjectReach {
  return org === undefined ? platform : narrowerProjectReach(platform, org);
}
