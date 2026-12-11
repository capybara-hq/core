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
} from "../orgs/device-network-setting.js";
import {
  type DeviceNetworkMode,
  type DeviceProjectReach,
  type DeviceSandboxSettings,
  narrowerProjectReach,
} from "./device-sandbox.js";

/**
 * The platform's device sandbox settings (approval-only profiles design, "Settings model"): the
 * outside-sandbox ceiling (`devices.outsideSandbox`) and the sandbox network's default and ceiling
 * (`devices.network.default`, `devices.network.ceiling`). Each is both a startup config field and
 * a deployment setting ({@link DEVICES_OUTSIDE_SANDBOX_SETTING}, {@link DEVICES_NETWORK_SETTING}),
 * read live at every use: environment > config file / Nacos > the super admin's choice in the admin
 * console > {@link DEVICE_SANDBOX_DEFAULTS}. A field set in the startup config is read-only in the
 * admin console. An invalid stored value reads narrower with a warning (fail closed): `off`, and
 * the allowlist.
 */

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
export const DEVICE_SANDBOX_DEFAULTS: DeviceSandboxSettings = {
  outsideSandbox: "allowed",
  network: { default: "open", ceiling: "open" },
};

const Permission = z.enum(["allowed", "off"]);
const Mode = z.enum(["open", "allowlist"]) satisfies z.ZodType<DeviceNetworkMode>;

/** The stored outside-sandbox choice: `permission` absent follows the default. */
export const DevicesOutsideSandboxStoredSchema = z
  .object({ permission: Permission.optional() })
  .strict();
export type DevicesOutsideSandboxStored = z.infer<typeof DevicesOutsideSandboxStoredSchema>;

/** The stored network choice: a field absent follows the default. */
export const DevicesNetworkStoredSchema = z
  .object({ default: Mode.optional(), ceiling: Mode.optional() })
  .strict();
export type DevicesNetworkStored = z.infer<typeof DevicesNetworkStoredSchema>;

/** Both stored choices. */
export interface StoredDeviceSandbox {
  outsideSandbox: DevicesOutsideSandboxStored;
  network: DevicesNetworkStored;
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

/**
 * A change of the stored network choice (`devicesNetwork`): each given field replaces the stored
 * one, null clears it (back to the default `open`); at least one field.
 */
export const DEVICES_NETWORK_PATCH = z
  .object({ default: Mode.nullable().optional(), ceiling: Mode.nullable().optional() })
  .strict()
  .refine((p) => p.default !== undefined || p.ceiling !== undefined, {
    message: "give default, ceiling or both",
  });
export type DevicesNetworkPatch = z.infer<typeof DEVICES_NETWORK_PATCH>;

/** Where an effective value comes from. */
export type DeviceSandboxSource = "env" | "file" | "nacos" | "db" | "default";
type ConfigSource = Exclude<DeviceSandboxSource, "db" | "default">;

/** The admin console's view of the outside-sandbox ceiling. */
export interface DevicesOutsideSandboxView {
  permission: OutsideSandboxPermission;
  source: DeviceSandboxSource;
}

/** The admin console's view of the network: effective values (the default within the ceiling). */
export interface DevicesNetworkView {
  default: DeviceNetworkMode;
  ceiling: DeviceNetworkMode;
  sources: { default: DeviceSandboxSource; ceiling: DeviceSandboxSource };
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
  outsideSandbox?: OutsideSandboxPermission | undefined;
  networkDefault?: DeviceNetworkMode | undefined;
  networkCeiling?: DeviceNetworkMode | undefined;
  allowedProfiles?: PermissionProfile[] | undefined;
  projectReach?: DeviceProjectReach | undefined;
  sources: {
    outsideSandbox?: ConfigSource | undefined;
    networkDefault?: ConfigSource | undefined;
    networkCeiling?: ConfigSource | undefined;
    allowedProfiles?: ConfigSource | undefined;
    projectReach?: ConfigSource | undefined;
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

/**
 * Parses a stored network choice: missing -> `{}`; invalid -> the allowlist for both with a
 * warning, narrower, never wider.
 */
export function parseStoredDevicesNetwork(
  value: unknown,
  log?: Pick<KernelLogger, "warn">,
): DevicesNetworkStored {
  if (value === undefined) return {};
  const parsed = DevicesNetworkStoredSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  log?.warn("invalid deployment setting; it reads as the allowlist", {
    key: DEVICES_NETWORK_SETTING,
  });
  return { default: "allowlist", ceiling: "allowlist" };
}

/** The stored outside-sandbox choice with `patch` applied (`permission: null` clears it). */
export function applyDevicesOutsideSandboxPatch(
  _stored: DevicesOutsideSandboxStored,
  patch: DevicesOutsideSandboxPatch,
): DevicesOutsideSandboxStored {
  return patch.permission === null ? {} : { permission: patch.permission };
}

/** The stored network choice with `patch` applied (a null field clears it). */
export function applyDevicesNetworkPatch(
  stored: DevicesNetworkStored,
  patch: DevicesNetworkPatch,
): DevicesNetworkStored {
  const next: DevicesNetworkStored = { ...stored };
  for (const field of ["default", "ceiling"] as const) {
    const value = patch[field];
    if (value === null) delete next[field];
    else if (value !== undefined) next[field] = value;
  }
  return next;
}

/**
 * The effective settings and their sources, pure (the reader below adds the database read). The
 * startup config fields are optional with no schema default, so a defined value with a source
 * means the config sets it: it wins over the stored choice. The effective default never exceeds
 * the effective ceiling (the narrower of the two is shown and applied).
 */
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
    configured.outsideSandbox,
    configured.sources.outsideSandbox,
    stored.outsideSandbox.permission,
    DEVICE_SANDBOX_DEFAULTS.outsideSandbox,
  );
  const ceiling = pick(
    configured.networkCeiling,
    configured.sources.networkCeiling,
    stored.network.ceiling,
    DEVICE_SANDBOX_DEFAULTS.network.ceiling,
  );
  const def = pick(
    configured.networkDefault,
    configured.sources.networkDefault,
    stored.network.default,
    DEVICE_SANDBOX_DEFAULTS.network.default,
  );
  const profiles = pick(
    configured.allowedProfiles,
    configured.sources.allowedProfiles,
    stored.allowedProfiles,
    [...DEFAULT_ALLOWED_PROFILES],
  );
  const reach = pick<DeviceProjectReach>(
    configured.projectReach,
    configured.sources.projectReach,
    stored.projectReach,
    "machine",
  );
  return {
    allowedProfiles: profiles,
    projectReach: { ceiling: reach.value, source: { ceiling: reach.source } },
    outsideSandbox: { permission: outside.value, source: outside.source },
    network: {
      default: ceiling.value === "allowlist" ? "allowlist" : def.value,
      ceiling: ceiling.value,
      sources: { default: def.source, ceiling: ceiling.source },
    },
  };
}

/** The plain settings of a view. */
export const deviceSandboxSettingsOf = (
  view: DeviceSandboxSettingsView,
): DeviceSandboxSettings => ({
  outsideSandbox: view.outsideSandbox.permission,
  allowedProfiles: view.allowedProfiles.value,
  projectReach: view.projectReach.ceiling,
  network: { default: view.network.default, ceiling: view.network.ceiling },
});

/** The startup config's values and sources. */
export function configuredDeviceSandbox(
  config: Pick<KernelConfigService, "get" | "fieldSource">,
): ConfiguredDeviceSandbox {
  // optional chaining: partial config stubs (tests, the CLI) may leave the section out
  const d = config.get().devices as Partial<KernelConfig["devices"]> | undefined;
  return {
    outsideSandbox: d?.outsideSandbox,
    networkDefault: d?.network?.default,
    networkCeiling: d?.network?.ceiling,
    allowedProfiles: d?.allowedProfiles,
    projectReach: d?.projectReach?.ceiling,
    sources: {
      outsideSandbox: config.fieldSource("devices.outsideSandbox"),
      networkDefault: config.fieldSource("devices.network.default"),
      networkCeiling: config.fieldSource("devices.network.ceiling"),
      allowedProfiles: config.fieldSource("devices.allowedProfiles"),
      projectReach: config.fieldSource("devices.projectReach.ceiling"),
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
): Promise<DeviceSandboxSettings> {
  return deviceSandboxSettingsOf(await readDeviceSandboxSettingsView(db, config, log));
}

const asObject = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export const OrgDeviceSandboxStoredSchema = z.object({
  allowedProfiles: AllowedProfilesSchema.optional().catch(["request-approval"]),
  projectReach: ProjectReachSchema.optional().catch("workspace"),
  outsideSandbox: Permission.optional().catch("off"),
  deviceNetwork: DeviceNetworkSettingSchema.catch(invalidDeviceNetwork)
    .transform((network) => (Object.keys(network).length > 0 ? network : undefined))
    .optional(),
});

/** Read the org's current choices. A missing choice follows the platform. */
export function orgDeviceSandboxOf(raw: unknown): z.infer<typeof OrgDeviceSandboxStoredSchema> {
  return OrgDeviceSandboxStoredSchema.parse(asObject(raw));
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
