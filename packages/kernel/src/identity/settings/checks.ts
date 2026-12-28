import {
  applyPlatformAttributionPatch,
  PLATFORM_ATTRIBUTION_FIELDS,
  type PlatformAttributionPatch,
  type PlatformAttributionSource,
  type PlatformAttributionStored,
  type PlatformAttributionView,
  readStoredPlatformAttribution,
  resolvePlatformAttribution,
} from "../../attribution/platform-attribution.js";
import { productName } from "../../config/product-name.js";
import type { DevicesDefaultProviderPatch } from "../../devices/default-provider-setting.js";
import { ApiError } from "../../errors.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { KernelLogger } from "../../log.js";
import {
  applyDevicesNetworkPatch,
  configuredDeviceSandbox,
  type DeviceSandboxSettingsView,
  readStoredDeviceSandbox,
  resolveDeviceSandboxSettings,
  type StoredDeviceSandbox,
} from "../../sandbox/device-sandbox-settings.js";
import type { PermissionConfigPublication } from "../../sandbox/permission-config-publication.js";
import { within } from "../../sandbox/public-network.js";
import {
  readExternalSharing,
  readHtmlCdnAllowlist,
  readShareMaxExpiry,
  SHARE_MAX_EXPIRY_DEFAULT,
} from "../../shares/settings.js";
import type { DeploymentSettingsPatch } from "./schemas.js";

export type SettingsConfigReader = Pick<KernelConfigService, "get" | "fieldSource">;

export interface SettingsChecksDeps {
  readonly db: KernelDb;
  readonly log: Pick<KernelLogger, "warn">;
  readonly config: SettingsConfigReader;
  readonly publication: Pick<PermissionConfigPublication, "assertCurrent">;
}

const externalSharingWidenRefused = (): ApiError =>
  new ApiError(
    "deployment.external_sharing_not_allowed",
    "Allowing external sharing at the platform level (externalSharing) needs a super admin in the admin console; an API token or the Platform tool may only turn it off.",
  );

const sharingWidenRefused = (field: string, message: string): ApiError =>
  new ApiError("deployment.sharing_widen_not_allowed", message, [{ path: field }]);

/**
 * An org's sandbox size override stays within the platform maxima (`sandbox.limits.maxCpu`,
 * `maxMemoryMb`), which the device-engine guard enforces on every Docker instance too: refused
 * at save time, so no device is ever sized above what its Engine admits.
 */
export function assertWithinSandboxMaxima(
  config: SettingsConfigReader,
  patch: Record<string, { cpu?: number | undefined; memoryMb?: number | undefined } | null>,
): void {
  const { maxCpu, maxMemoryMb } = config.get().sandbox.limits;
  for (const [orgId, override] of Object.entries(patch)) {
    if (override?.cpu !== undefined && override.cpu > maxCpu) {
      throw new ApiError(
        "deployment.sandbox_limit_above_maximum",
        `The CPU override for org ${orgId} (${override.cpu}) is above sandbox.limits.maxCpu (${maxCpu}). Lower it, or raise the maximum in the startup config together with the device-engine guard's DEVICE_ENGINE_MAX_CPUS.`,
        [{ path: `sandboxLimitOverrides.${orgId}.cpu` }],
      );
    }
    if (override?.memoryMb !== undefined && override.memoryMb > maxMemoryMb) {
      throw new ApiError(
        "deployment.sandbox_limit_above_maximum",
        `The memory override for org ${orgId} (${override.memoryMb} MiB) is above sandbox.limits.maxMemoryMb (${maxMemoryMb}). Lower it, or raise the maximum in the startup config together with the device-engine guard's DEVICE_ENGINE_MAX_MEMORY_MB.`,
        [{ path: `sandboxLimitOverrides.${orgId}.memoryMb` }],
      );
    }
  }
}

export function buildAttributionView(
  config: SettingsConfigReader,
  stored: PlatformAttributionStored,
): PlatformAttributionView {
  const current = config.get();
  const sources = Object.fromEntries(
    PLATFORM_ATTRIBUTION_FIELDS.map((f): [string, PlatformAttributionSource] => [
      f,
      config.fieldSource(`attribution.${f}`) ?? (stored[f] !== undefined ? "db" : "default"),
    ]),
  ) as PlatformAttributionView["sources"];
  return {
    ...resolvePlatformAttribution(current.attribution, stored, productName(current)),
    sources,
  };
}

function assertDeviceSandboxReadonly(
  configured: ReturnType<typeof configuredDeviceSandbox>,
  patch: DeploymentSettingsPatch,
): void {
  const readonly = [
    [
      "devicesAllowedProfiles.value",
      patch.devicesAllowedProfiles !== undefined,
      configured.sources.allowedProfiles,
      configured.allowedProfiles !== undefined,
    ],
    [
      "devicesNetwork.mode",
      patch.devicesNetwork?.mode !== undefined,
      configured.sources.networkMode,
      configured.networkMode !== undefined,
    ],
    [
      "devicesNetwork.hosts",
      patch.devicesNetwork?.hosts !== undefined,
      configured.sources.networkHosts,
      configured.networkHosts !== undefined,
    ],
  ] as const;
  const fixed = readonly.filter(([, given, , locked]) => given && locked);
  if (fixed.length > 0) {
    throw new ApiError(
      "deployment.setting_readonly",
      `These device sandbox settings are set in the startup config (file, Nacos or environment) and are read-only here: ${fixed.map(([path]) => path).join(", ")}`,
      fixed.map(([path, , source]) => ({ path, source })),
    );
  }
}

function assertDeviceSandboxOnlyNarrows(
  patch: DeploymentSettingsPatch,
  stored: StoredDeviceSandbox,
  next: StoredDeviceSandbox,
  before: DeviceSandboxSettingsView,
  after: DeviceSandboxSettingsView,
): void {
  if (
    after.allowedProfiles.value.some((profile) => !before.allowedProfiles.value.includes(profile))
  ) {
    throw new ApiError(
      "deployment.security_widen_not_allowed",
      "A super admin can widen device security settings in the web admin settings at /admin/settings.",
    );
  }
  if (patch.devicesNetwork === undefined || !next.network) return;
  // A list can become active later, even when open mode currently hides it.
  const previous = stored.network ?? { mode: "allowlist" as const, hosts: [] };
  const hosts = { mode: "allowlist" as const, hosts: next.network.hosts };
  const latent =
    patch.devicesNetwork.hosts !== undefined &&
    (!within(hosts, { mode: "allowlist", hosts: previous.hosts }) ||
      !within(hosts, before.network));
  if (latent || !within(next.network, previous) || !within(after.network, before.network)) {
    throw new ApiError(
      "deployment.network_not_allowed",
      "A super admin can widen public network access at /admin/settings. Tokens and the Platform tool may only narrow access.",
      [{ path: latent ? "devicesNetwork.hosts" : "devicesNetwork.mode" }],
    );
  }
}

export async function checkDeviceSandboxLocked(
  deps: SettingsChecksDeps,
  patch: DeploymentSettingsPatch,
  opts: { onlyNarrows?: boolean },
): Promise<{
  next: StoredDeviceSandbox;
  before: DeviceSandboxSettingsView;
  after: DeviceSandboxSettingsView;
  networkChanged: boolean;
}> {
  await deps.publication.assertCurrent();
  const configured = configuredDeviceSandbox(deps.config);
  assertDeviceSandboxReadonly(configured, patch);
  const stored = await readStoredDeviceSandbox(deps.db.db, deps.log);
  const next: StoredDeviceSandbox = {
    ...stored,
    allowedProfiles:
      patch.devicesAllowedProfiles === undefined
        ? stored.allowedProfiles
        : (patch.devicesAllowedProfiles.value ?? undefined),
    network:
      patch.devicesNetwork === undefined
        ? stored.network
        : applyDevicesNetworkPatch(stored.network, patch.devicesNetwork),
  };
  const before = resolveDeviceSandboxSettings(configured, stored);
  const after = resolveDeviceSandboxSettings(configured, next);
  if (opts.onlyNarrows) {
    assertDeviceSandboxOnlyNarrows(patch, stored, next, before, after);
  }
  return {
    next,
    before,
    after,
    networkChanged: JSON.stringify(stored.network) !== JSON.stringify(next.network),
  };
}

/**
 * The refusals of an `externalSharing` / `shareMaxExpiryDays` / `htmlRenderCdnAllowlist` change:
 * a field set in the startup config (`deployment.setting_readonly`) and, with `onlyNarrows` (an
 * API token, the Platform tool), any widening: allowing external sharing where it is denied
 * (`deployment.external_sharing_not_allowed`; clearing it goes back to deny, a narrowing), an
 * expiry maximum above the effective one (null counts as the default, 30) or an allowlist origin
 * the effective list does not hold (`deployment.sharing_widen_not_allowed`). Only a person widens.
 */
export async function checkSharingSettings(
  deps: Pick<SettingsChecksDeps, "db" | "log" | "config">,
  patch: Pick<
    DeploymentSettingsPatch,
    "externalSharing" | "shareMaxExpiryDays" | "htmlRenderCdnAllowlist"
  >,
  opts: { onlyNarrows?: boolean } = {},
): Promise<void> {
  const fields = [
    ["externalSharing", "sharing.external"],
    ["shareMaxExpiryDays", "sharing.maxExpiryDays"],
  ] as const;
  const readonly = fields.filter(
    ([key, path]) => patch[key] !== undefined && deps.config.fieldSource(path) !== undefined,
  );
  if (readonly.length > 0) {
    throw new ApiError(
      "deployment.setting_readonly",
      `These sharing settings are set in the startup config (file, Nacos or environment) and are read-only here: ${readonly.map(([key]) => key).join(", ")}`,
      readonly.map(([key, path]) => ({ path: key, source: deps.config.fieldSource(path) })),
    );
  }
  if (!opts.onlyNarrows) return;
  if (patch.externalSharing === "allow") {
    const before = await readExternalSharing(deps.db.db, deps.config, deps.log);
    if (before.value !== "allow") throw externalSharingWidenRefused();
  }
  if (patch.shareMaxExpiryDays !== undefined) {
    const before = await readShareMaxExpiry(deps.db.db, deps.config, deps.log);
    const after = patch.shareMaxExpiryDays ?? SHARE_MAX_EXPIRY_DEFAULT;
    if (after > before.value) {
      throw sharingWidenRefused(
        "shareMaxExpiryDays",
        `Raising the share expiry maximum (now ${before.value} days) needs a super admin in the admin console; an API token or the Platform tool may only lower it.`,
      );
    }
  }
  if (patch.htmlRenderCdnAllowlist !== undefined) {
    // Both sides are lower-cased by the schema; a Set compares them without duplicates.
    const current = new Set(await readHtmlCdnAllowlist(deps.db.db, deps.log));
    const added = [...new Set(patch.htmlRenderCdnAllowlist)].filter((o) => !current.has(o));
    if (added.length > 0) {
      throw sharingWidenRefused(
        "htmlRenderCdnAllowlist",
        `Adding origins to the HTML CDN allowlist (${added.join(", ")}) needs a super admin in the admin console; an API token or the Platform tool may only remove origins.`,
      );
    }
  }
}

/** Refuses a `devicesDefaultProvider` change while the startup config sets it. */
export function checkDefaultProviderSetting(
  config: SettingsConfigReader,
  _patch: DevicesDefaultProviderPatch,
): void {
  const source = config.fieldSource("devices.defaultProvider");
  if (source === undefined) return;
  throw new ApiError(
    "deployment.setting_readonly",
    "The default device provider is set in the startup config (file, Nacos or environment) and is read-only here: devicesDefaultProvider",
    [{ path: "devicesDefaultProvider.provider", source }],
  );
}

/**
 * The refusals of an `attribution` change against the stored choice: a field set in the startup
 * config (`deployment.setting_readonly`). Returns the next stored choice.
 */
export async function checkAttributionSetting(
  deps: Pick<SettingsChecksDeps, "db" | "log" | "config">,
  patch: PlatformAttributionPatch,
): Promise<PlatformAttributionStored> {
  const readonly = PLATFORM_ATTRIBUTION_FIELDS.filter(
    (f) => patch[f] !== undefined && deps.config.fieldSource(`attribution.${f}`) !== undefined,
  );
  if (readonly.length > 0) {
    throw new ApiError(
      "deployment.setting_readonly",
      `These attribution settings are set in the startup config (file, Nacos or environment) and are read-only here: ${readonly.map((f) => `attribution.${f}`).join(", ")}`,
      readonly.map((f) => ({
        path: `attribution.${f}`,
        source: deps.config.fieldSource(`attribution.${f}`),
      })),
    );
  }
  const stored = await readStoredPlatformAttribution(deps.db.db, deps.log);
  return applyPlatformAttributionPatch(stored, patch);
}
