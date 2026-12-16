import { type SandboxLimits, UI_CONTRIBUTION_KEY_RE } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module, Optional } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { z } from "zod";
import {
  type PlatformAttribution,
  readPlatformAttribution,
} from "../attribution/platform-attribution.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { DeviceProviderName } from "../devices/default-provider-setting.js";
import type { DeviceProviderSelection } from "../devices/device-provider-selection.js";
import { ApiError } from "../errors.js";
import { blobUnreferenced } from "../files/blob-references.js";
import { audit } from "../identity/audit.js";
import {
  COMPACTION_SETTINGS_PARTIAL,
  COMPACTION_SETTINGS_PATCH,
  type CompactionSettings,
  PROMPT_CACHE_SETTINGS_PARTIAL,
  PROMPT_CACHE_SETTINGS_PATCH,
  type PromptCacheSettings,
  readPlatformCompactionSettings,
  readPlatformPromptCacheSettings,
  readPromptSuggestions,
  readSandboxLimitOverride,
  type SandboxLimitOverride,
} from "../identity/settings.js";
import { CacheService } from "../infra/cache/cache.service.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost, withOrderedLocks } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { readSettledModelUsage, type SettledModelUsage } from "../models/budget-counters.js";
import {
  OrgModelBudgetsSchema,
  orgModelBudgetCacheKey,
  type PlatformModelBudgets,
  readPlatformModelBudgets,
  resolveModelBudgets,
} from "../models/budget-policy.js";
import {
  confirmRetentionChange,
  mergeOrgRetention,
  OFF_RETENTION,
  type OrgRetention,
  OrgRetentionSchema,
  platformRetentionRow,
  readOrgRetention,
  readPlatformRetention,
  resolveRetention,
} from "../retention/policy.js";
import { narrowerProjectReach } from "../sandbox/device-sandbox.js";
import {
  AllowedProfilesSchema,
  type DeviceSandboxSettingsView,
  type DevicesNetworkView,
  effectiveAllowedProfiles,
  effectiveProjectReach,
  OrgDeviceSandboxStoredSchema,
  orgDeviceSandboxOf,
  ProjectReachSchema,
  readDeviceSandboxSettingsView,
} from "../sandbox/device-sandbox-settings.js";
import { PermissionAuthorityModule } from "../sandbox/permission-authority.module.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionCeilingWrites, reachNarrowed } from "../sandbox/permission-ceiling-writes.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import { resolvePublicNetwork, within } from "../sandbox/public-network.js";
import {
  type ExternalSharingView,
  readExternalSharing,
  readShareMaxExpiry,
} from "../shares/settings.js";
import { assertThemeOnIn } from "../themes/theme-state.js";
import { IanaTimeZone } from "../time-zone.js";
import {
  mergeArrangement,
  OrgUiArrangementPatchSchema,
  UiArrangementSchema,
} from "../ui/arrangement.js";
import { type DeviceNetworkSetting, DeviceNetworkSettingSchema } from "./device-network-setting.js";
import { OrgLock, OrgLockModule } from "./org-lock.js";
import { can, type OrgRole } from "./roles.js";

/**
 * Org settings (`capybara.orgs.settings` jsonb). Read leniently: a missing or invalid field reads
 * as its default and unknown keys are kept (merged with the stored value on update), so a new
 * field needs no migration.
 * - `toolSearch`: whether to switch to a catalog + `ToolSearch` once the tools pass the threshold
 *   (D11, default on).
 * - `locale`: the org's default language (`zh` / `en`, default en); the bot's fixed phrases in IM
 *   follow it.
 * - `wakeOnBackgroundTask`: the org's override of `runtime.wakeOnBackgroundTask` (absent follows
 *   the deployment), see {@link effectiveWakeOnBackgroundTask}.
 * - `deviceNetwork`: a restriction on the platform's public hosts for ownerless devices.
 *   Missing or null follows the platform. Malformed data denies public access.
 * - `deviceDefaultProvider`: the org's override of the platform's default device provider (the
 *   `device-provider@2` extension that makes a member's default device); absent follows the
 *   platform, an invalid stored value reads as absent. Only a provider that is on in the org may
 *   be set (400 `org.device_provider_not_available`).
 * - `platformTool`: the `Platform` builtin for the whole org (Platform tool spec §3): `on`,
 *   `read-only` (writes listed as unavailable) or `off` (default `on`).
 * - `timeZone`: the org's default time zone (IANA; absent = UTC) for senders without one of their
 *   own (run context spec §3.3); an invalid stored value reads as absent.
 * - `theme`: the org's default theme and whether members may pick their own (themes spec §7);
 *   absent (or an invalid stored value) = follow the platform, personal picks allowed.
 * - `uiArrangement`: per slot, the extension contributions the org hides and their order (UI slots
 *   spec §5); a slot with no entry follows the platform's; an invalid stored value reads as absent.
 * - `navigation`: where the org's plugin pages sit in the navigation (`pluginPages`: per contribution
 *   key the section an admin chose, at most 3 primary); absent follows each page's `nav` suggestion.
 * - `gitGateway`: the org's git gateway switch and host sources (sandbox git credentials spec §9);
 *   not in the PATCH yet; an invalid stored value reads as `{ enabled: false }` (fails closed).
 */

export {
  type DeviceNetworkSetting,
  DeviceNetworkSettingSchema,
  invalidDeviceNetwork,
  ORG_SANDBOX_ALLOW_HOSTS_MAX,
} from "./device-network-setting.js";
/**
 * The org's theme setting (themes spec §7): `id` a theme on in the org (a `platform_themes` id),
 * null = follow the platform's default; `personal: "locked"` hides the personal picker in the org
 * and resolution ignores personal picks there.
 */
export const OrgThemeSettingSchema = z
  .object({
    id: z.string().min(1).max(200).nullable(),
    personal: z.enum(["allowed", "locked"]),
  })
  .strict();

export type OrgThemeSetting = z.infer<typeof OrgThemeSettingSchema>;

/** The theme setting of an org that has none: follow the platform, personal picks allowed. */
export const DEFAULT_ORG_THEME: OrgThemeSetting = { id: null, personal: "allowed" };

const posInt = (max: number, def: number) =>
  z.number().int().min(1).max(max).default(def).catch(def);

/** A stored `eventSourcesOff` entry worth keeping: an extension name of the length the PATCH accepts. */
const isEventSourceEntry = (v: unknown): v is string =>
  typeof v === "string" && v.length >= 1 && v.length <= 214;

/** Organization automation settings with per-field defaults. */
export const AutomationsSettingsSchema = z.object({
  enabled: z.boolean().default(true).catch(true),
  minIntervalMinutes: posInt(1_000_000, 60),
  maxTasksPerMember: posInt(1_000_000, 20),
  maxTasksPerOrg: posInt(1_000_000, 200),
  // the runs one member's automations may start per hour (collaboration spec §4.7: per person)
  maxRunsPerHour: posInt(1_000_000, 60),
  defaultExpiryDays: z.number().int().min(1).max(36_500).nullable().default(null).catch(null),
  catchUpWindowMinutes: posInt(1_000_000, 60),
  unattendedAsk: z.enum(["fail", "wait"]).default("fail").catch("fail"),
  pauseAfterFailures: posInt(1000, 5),
  // event automations (collaboration spec §4.7): the chain depth past which an event is stored
  // but not dispatched, the window that coalesces one subject's events into one run, and how many
  // runs (up to this many, not skipped) one automation may make for one subject per hour
  maxEventDepth: posInt(1000, 8),
  coalesceSeconds: posInt(86_400, 30),
  maxEventRunsPerSubjectPerHour: posInt(1_000_000, 12),
  // what a directed event (work assigned to a member and their agent, collaboration spec §4.4)
  // does for a member who set no acceptance rule for its source
  directedDefault: z.enum(["auto", "confirm", "off"]).default("auto").catch("auto"),
  // the trigger sources (extension names) whose events fire no automation of the org; an invalid
  // entry is dropped, the valid ones stay off
  eventSourcesOff: z
    .preprocess(
      (v) => (Array.isArray(v) ? v.filter(isEventSourceEntry).slice(0, 200) : v),
      z.array(z.string()).max(200).default([]),
    )
    .catch([]),
});

export type AutomationsSettings = z.infer<typeof AutomationsSettingsSchema>;

/**
 * The PATCH form: a partial merge into the group (fields left out keep their stored value; see
 * `OrgSettingsService.update`). A supplied field replaces that field.
 */
export const AutomationsPatchSchema = z
  .object({
    enabled: z.boolean(),
    minIntervalMinutes: z.number().int().min(1).max(1_000_000),
    maxTasksPerMember: z.number().int().min(1).max(1_000_000),
    maxTasksPerOrg: z.number().int().min(1).max(1_000_000),
    maxRunsPerHour: z.number().int().min(1).max(1_000_000),
    defaultExpiryDays: z.number().int().min(1).max(36_500).nullable(),
    catchUpWindowMinutes: z.number().int().min(1).max(1_000_000),
    unattendedAsk: z.enum(["fail", "wait"]),
    pauseAfterFailures: z.number().int().min(1).max(1000),
    maxEventDepth: z.number().int().min(1).max(1000),
    coalesceSeconds: z.number().int().min(1).max(86_400),
    maxEventRunsPerSubjectPerHour: z.number().int().min(1).max(1_000_000),
    directedDefault: z.enum(["auto", "confirm", "off"]),
    eventSourcesOff: z.array(z.string().min(1).max(214)).max(200),
  })
  .partial()
  .strict();

/**
 * The org's git gateway setting (sandbox git credentials spec §9): `enabled: false` switches the
 * gateway off for the org (absent = on); `hostSources` names, per git host, the connector whose
 * credential the gateway uses there. Reads fail closed: an invalid stored value (not an object, or
 * a field of the wrong type) reads as {@link GIT_GATEWAY_INVALID} (off), never wider than stored.
 */
export const GitGatewaySettingSchema = z.object({
  enabled: z.boolean().optional(),
  hostSources: z.record(z.string(), z.string()).optional(),
});

/** What an invalid stored `gitGateway` reads as: the gateway off for the org. */
export const GIT_GATEWAY_INVALID = { enabled: false } as const;

export type GitGatewaySetting = z.infer<typeof GitGatewaySettingSchema>;

/** At most this many plugin pages in the primary navigation (plugin full pages spec §9). */
export const NAV_PRIMARY_MAX = 3;

/**
 * The org's placement of plugin pages in the navigation (plugin full pages spec §9): per
 * contribution key `<plugin>/<id>` the section an org admin chose. A page with no entry follows
 * the contribution's `nav` suggestion (default `more`). Replaced whole by the PATCH; at most
 * {@link NAV_PRIMARY_MAX} entries with section `primary`.
 */
export const NavigationSettingSchema = z
  .object({
    pluginPages: z
      .array(
        z
          .object({
            contribution: z
              .string()
              .regex(UI_CONTRIBUTION_KEY_RE, "must be a contribution key <plugin>/<id>"),
            section: z.enum(["primary", "more"]),
          })
          .strict(),
      )
      .max(200)
      .refine((l) => new Set(l.map((e) => e.contribution)).size === l.length, {
        message: "a contribution is listed once",
      }),
  })
  .strict();

export type NavigationSetting = z.infer<typeof NavigationSettingSchema>;

const ExternalSharingSetting = z.enum(["on", "off"]);
const PromptSuggestionsSetting = z.enum(["on", "off"]);

/** Whether prompt suggestions run for an org: the platform is on and the org has not turned it off. */
export function effectivePromptSuggestions(
  platform: "on" | "off",
  org: "on" | "off" | undefined,
): boolean {
  return platform === "on" && org !== "off";
}

export const OrgSettingsSchema = z.object({
  toolSearch: z.enum(["on", "off"]).default("on").catch("on"),
  locale: z.enum(["zh", "en"]).default("en").catch("en"),
  /** Absent = `allow`; an invalid stored value reads as `ask` (narrower, never wider). */
  platformTool: z.enum(["on", "read-only", "off"]).default("on").catch("on"),
  allowedProfiles: OrgDeviceSandboxStoredSchema.shape.allowedProfiles,
  projectReach: OrgDeviceSandboxStoredSchema.shape.projectReach,
  /** The org's device sandbox network; absent follows the platform. */
  deviceNetwork: OrgDeviceSandboxStoredSchema.shape.deviceNetwork,
  /** The org's default device provider; absent follows the platform. */
  deviceDefaultProvider: DeviceProviderName.optional().catch(undefined),
  // Workers validate raw policy before deleting. Unrelated org settings remain readable.
  retention: OrgRetentionSchema.partial().optional().catch(undefined),
  // Admission validates the raw policy separately. General org reads tolerate malformed budgets.
  modelBudgets: OrgModelBudgetsSchema.optional().catch(undefined),
  memberRunConcurrency: z.number().int().nonnegative().optional().catch(undefined),
  /** Overrides `runtime.wakeOnBackgroundTask`; absent follows the deployment. */
  wakeOnBackgroundTask: z.boolean().optional().catch(undefined),
  /** The org's default time zone (run context spec §3.3); absent = UTC. */
  timeZone: IanaTimeZone.optional().catch(undefined),
  /** The org's default theme and personal lock (themes spec §7); absent = {@link DEFAULT_ORG_THEME}. */
  theme: OrgThemeSettingSchema.optional().catch(undefined),
  /** Hidden and ordered extension contributions per slot; absent = follow the platform. */
  uiArrangement: UiArrangementSchema.optional().catch(undefined),
  /** Where the org's plugin pages sit in the navigation; absent = follow the suggestions. */
  navigation: NavigationSettingSchema.optional().catch(undefined),
  /** The org's git gateway switch and host sources; absent = on, sources chosen by default. */
  gitGateway: GitGatewaySettingSchema.optional().catch({ ...GIT_GATEWAY_INVALID }),
  /** Automations (spec §9); the platform bounds clamp it, see `effectiveAutomationSettings`. */
  automations: AutomationsSettingsSchema.prefault({}).catch(AutomationsSettingsSchema.parse({})),
  /**
   * Conversation compaction overrides (context compaction spec §4.8): every field given wins, the
   * rest follow the platform; absent (or an invalid stored value) follows the platform entirely.
   */
  compaction: COMPACTION_SETTINGS_PARTIAL.optional().catch(undefined),
  /** Prompt cache override (idle compaction spec): absent or invalid follows the platform. */
  promptCache: PROMPT_CACHE_SETTINGS_PARTIAL.optional().catch(undefined),
  /**
   * The org's external sharing switch (file sharing spec §8); absent = off. An invalid stored
   * value reads as `off` (never wider). The platform's switch must allow it too.
   */
  externalSharing: ExternalSharingSetting.optional().catch("off"),
  /**
   * The org's prompt suggestions switch; absent follows the platform (on). An invalid stored value
   * reads as `off`. The platform's switch must be on too ({@link effectivePromptSuggestions}).
   */
  promptSuggestions: PromptSuggestionsSetting.optional().catch("off"),
  /**
   * Whether members may connect channels to agents they own (workspace nav spec §4.1); absent =
   * on. An invalid stored value reads as `off` (never wider). Read it with
   * {@link membersConnectChannels}.
   */
  channelsMemberConnect: z.enum(["on", "off"]).optional().catch("off"),
});

export const OrgSecurityCeilingsPatchSchema = z.object({
  allowedProfiles: AllowedProfilesSchema.nullable().optional(),
  projectReach: ProjectReachSchema.nullable().optional(),
});
export type OrgSecurityCeilingsPatch = z.infer<typeof OrgSecurityCeilingsPatchSchema>;

export type OrgSettings = z.infer<typeof OrgSettingsSchema>;

export type OrgSettingsView = OrgSettings;

/** PATCH 体：只改给出的字段；未知字段 → 400。 */
export const OrgSettingsPatchSchema = z
  .object({
    toolSearch: z.enum(["on", "off"]).optional(),
    locale: z.enum(["zh", "en"]).optional(),
    platformTool: z.enum(["on", "read-only", "off"]).optional(),
    /**
     * The org's default device provider; null clears it (follow the platform). A provider that is
     * not on in the org -> 400 `org.device_provider_not_available`.
     */
    deviceDefaultProvider: DeviceProviderName.nullable().optional(),
    /** null clears (follow the deployment again). */
    retention: OrgRetentionSchema.partial().optional(),
    confirmRetentionShortening: z.literal(true).optional(),
    modelBudgets: OrgModelBudgetsSchema.nullable().optional(),
    memberRunConcurrency: z.number().int().nonnegative().nullable().optional(),
    wakeOnBackgroundTask: z.boolean().nullable().optional(),
    /** Replace the entire restriction. Only a person can clear it to follow the platform. */
    deviceNetwork: DeviceNetworkSettingSchema.nullable().optional(),
    /** The org's default time zone (IANA); null clears it (UTC). */
    timeZone: IanaTimeZone.nullable().optional(),
    /**
     * The org's default theme (`id`: a theme on in the org, else 400 `theme.not_available`; null
     * follows the platform) and whether members may pick their own; null clears it.
     */
    theme: OrgThemeSettingSchema.nullable().optional(),
    /**
     * Per slot, the entry to hide / order contributions with (replaces that slot's stored entry);
     * null removes a slot's entry (it follows the platform again). `platform.page` is refused.
     */
    uiArrangement: OrgUiArrangementPatchSchema.optional(),
    /**
     * Where the org's plugin pages sit in the navigation, replaced whole; null clears it (every
     * page follows its suggestion). More than 3 primary -> 400 `org_settings.nav_primary_limit`.
     */
    navigation: NavigationSettingSchema.nullable().optional(),
    /** Fields to change in the automations group; the rest keep their value. */
    automations: AutomationsPatchSchema.optional(),
    /**
     * Conversation compaction overrides (context compaction spec §4.8): a partial object merges
     * into the stored fields (absent fields keep their value); null clears the whole override
     * (follow the platform again). Strict: a misspelled field is a 400, not a silent no-op.
     */
    compaction: COMPACTION_SETTINGS_PATCH.nullable().optional(),
    /** Prompt cache override: a partial object merges; null clears it (follow the platform). */
    promptCache: PROMPT_CACHE_SETTINGS_PATCH.nullable().optional(),
    /**
     * The org's external sharing switch; null clears it (off). `on` while the platform denies it
     * -> 400 `org.external_sharing_not_allowed`; through the Platform tool or an API token it may
     * only be turned off (the same code).
     */
    externalSharing: ExternalSharingSetting.nullable().optional(),
    /** The org's prompt suggestions switch (on or off); null clears it (follow the platform). */
    promptSuggestions: PromptSuggestionsSetting.nullable().optional(),
    /**
     * Whether members may connect channels to agents they own; null clears it (on). Through the
     * Platform tool or an API token it may only be turned off (`org.member_channels_not_allowed`).
     */
    channelsMemberConnect: z.enum(["on", "off"]).nullable().optional(),
  })
  .strict();

export type OrgSettingsPatch = z.infer<typeof OrgSettingsPatchSchema>;

/** Whether a finished background task wakes an idle conversation: the org's setting, else the deployment's. */
export function effectiveWakeOnBackgroundTask(
  deployment: boolean,
  org: OrgSettings["wakeOnBackgroundTask"],
): boolean {
  return org ?? deployment;
}

/**
 * The org's effective sandbox limits (C19 / Ruling M16): the super admin's override (deployment
 * setting `sandboxLimitOverrides[orgId]`) replaces the deployment's cpu / memoryMb; fields it does
 * not give, disk and the network, stay as in `deployment`. Read only when an instance is created.
 */
export function effectiveSandboxLimits<L extends SandboxLimits>(
  deployment: L,
  override: { cpu?: number | undefined; memoryMb?: number | undefined } | undefined,
): L {
  return {
    ...deployment,

    ...(override?.cpu !== undefined && { cpu: override.cpu }),
    ...(override?.memoryMb !== undefined && { memoryMb: override.memoryMb }),
  };
}

/** 组织设置 GET 带回的只读沙箱限额：实际生效值与来源（有超级管理员的覆盖为 `override`）。 */
export interface OrgSandboxLimits {
  cpu: number;
  memoryMb: number;
  source: "deployment" | "override";
}

/** The org's effective sandbox-mode network (`effectiveNetwork` of the settings responses). */
export interface OrgEffectiveNetwork {
  mode: "open" | "allowlist";
  hosts: string[];
}

/** The deployment defaults the settings page shows for "follow the platform" (`GET` returns them). */
export interface OrgSettingsDeployment {
  allowedProfiles: DeviceSandboxSettingsView["allowedProfiles"];
  projectReach: DeviceSandboxSettingsView["projectReach"];
  deviceNetwork: DevicesNetworkView;
  /** The platform's effective attribution defaults for agent-created commits and pull requests. */
  attribution: PlatformAttribution;
  /**
   * Whether the deployment set `http.publicUrl`. Without it a requested conversation link cannot be
   * added to a pull request, so the agent page can say why the link setting has no effect.
   */
  publicUrl: boolean;
  /** The platform's conversation compaction settings (what "follow the platform" means). */
  compaction: CompactionSettings;
  /** The platform's prompt cache settings (what "follow the platform" means). */
  promptCache: PromptCacheSettings;
  /** The platform's external sharing switch and its source (deny: the org cannot turn it on). */
  externalSharing: ExternalSharingView;
  /** The longest expiry a share may take, in days. */
  shareMaxExpiryDays: number;
  retention: OrgRetention;
  modelBudgets: PlatformModelBudgets;
  memberRunConcurrency: number;
  /** The platform's prompt suggestions switch (off: the org's own switch has no effect). */
  promptSuggestions: "on" | "off";
}

/** The settings read and the effective values displayed in the org's settings pages. */
export interface OrgSettingsResponse {
  settings: OrgSettingsView;
  deployment: OrgSettingsDeployment;
  effectiveRetention: OrgRetention;
  effectiveModelBudgets: ReturnType<typeof resolveModelBudgets>;
  effectiveNetwork: OrgEffectiveNetwork;
  sandboxLimits: OrgSandboxLimits;
  /** Distinct ready blobs referenced by an org file or share, for user admins only. */
  fileLibraryBytes?: number;
  modelBudgetUsage?: SettledModelUsage;
}

/** Compare by value (`deviceNetwork` is an object); the schema fixes the key order. */
const sameSettings = (a: OrgSettings, b: OrgSettings): boolean =>
  JSON.stringify(OrgSettingsSchema.parse(a)) === JSON.stringify(OrgSettingsSchema.parse(b));

const isSettingsObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const asObject = (v: unknown): Record<string, unknown> => (isSettingsObject(v) ? v : {});

/** A non-object root cannot be merged safely, even for a change unrelated to networking. */
function writableSettings(raw: unknown): Record<string, unknown> {
  if (!isSettingsObject(raw))
    throw new ApiError(
      "conflict",
      "Stored organization settings are invalid. Ask a super admin to repair them before editing.",
    );
  return raw;
}

/** Use the same closed network as admission for corrupt JSON roots. Undefined means no row. */
export function parseOrgSettings(raw: unknown): OrgSettings {
  return OrgSettingsSchema.parse(isSettingsObject(raw) ? raw : orgDeviceSandboxOf(raw));
}

/** The org's stored settings jsonb, read live; undefined when the org is missing or deleted. */
export async function readStoredOrgSettings(db: KernelSchemaDb, orgId: string): Promise<unknown> {
  const row = await db
    .selectFrom("orgs")
    .select("settings")
    .where("id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  return row?.settings;
}

/** Reads the org settings live; a missing or deleted org reads as the defaults. */
export async function readOrgSettings(db: KernelSchemaDb, orgId: string): Promise<OrgSettings> {
  return parseOrgSettings(await readStoredOrgSettings(db, orgId));
}

const externalSharingNotAllowed = (message: string): ApiError =>
  new ApiError("org.external_sharing_not_allowed", message);

/** Whether members of an org with these settings may connect channels (absent = on). */
export function membersConnectChannels(
  settings: Pick<OrgSettings, "channelsMemberConnect">,
): boolean {
  return settings.channelsMemberConnect !== "off";
}

/** Whether a stored settings object holds an `externalSharing` this version reads as `off`. */
export function invalidStoredExternalSharing(raw: unknown): boolean {
  const v = asObject(raw).externalSharing;
  return v !== undefined && !ExternalSharingSetting.safeParse(v).success;
}

/** Whether a stored settings object holds a `promptSuggestions` this version reads as `off`. */
export function invalidStoredPromptSuggestions(raw: unknown): boolean {
  const v = asObject(raw).promptSuggestions;
  return v !== undefined && !PromptSuggestionsSetting.safeParse(v).success;
}

/** Whether a stored settings object holds a `deviceNetwork` this version reads as an empty allowlist. */
export function invalidStoredDeviceNetwork(raw: unknown): boolean {
  if (!isSettingsObject(raw)) return raw !== undefined;
  const v = raw.deviceNetwork;
  return v != null && !DeviceNetworkSettingSchema.safeParse(v).success;
}

/** Validate stored coverage as well as current reach. A platform restriction can hide a
 * widening that would become active when the platform changes. */
function checkNetwork(
  platform: DevicesNetworkView,
  current: DeviceNetworkSetting | undefined,
  next: DeviceNetworkSetting | null,
  onlyNarrows: boolean,
): void {
  if (next === null) {
    if (onlyNarrows)
      throw new ApiError(
        "org.network_not_allowed",
        "Following the platform requires a person in the organization settings.",
        [{ path: "deviceNetwork" }],
      );
    return;
  }
  const requested = { mode: "allowlist" as const, hosts: next.hosts };
  if (!within(requested, platform))
    throw new ApiError(
      "org.sandbox_egress_not_allowed",
      "The requested public hosts exceed the platform allowlist. Ask a super admin to review it.",
      [{ path: "deviceNetwork.hosts" }],
    );
  if (
    onlyNarrows &&
    ((current !== undefined && !within(requested, { mode: "allowlist", hosts: current.hosts })) ||
      !within(resolvePublicNetwork(platform, next), resolvePublicNetwork(platform, current)))
  )
    throw new ApiError(
      "org.sandbox_egress_not_allowed",
      "Widening public access needs a person in the organization settings.",
      [{ path: "deviceNetwork.hosts" }],
    );
}

/** Org settings: read and update (an update needs `org.update`, re-checks the role under the lock and is audited). */
@Injectable()
export class OrgSettingsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "fieldSource">,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
    @Inject(PermissionConfigPublication)
    private readonly publication: Pick<PermissionConfigPublication, "assertCurrent">,
    @Optional() @Inject(KERNEL_LOGGER) private readonly log?: KernelLogger,
    /**
     * Finds {@link DeviceProviderSelection} (`deviceDefaultProvider` is checked against the
     * providers on in the org) at the time of use: the extensions module cannot be imported here
     * without a module cycle.
     */
    @Optional()
    @Inject(ModuleRef)
    private readonly modules?: {
      get(
        token: typeof DeviceProviderSelection,
        opts: { strict: false },
      ): Pick<DeviceProviderSelection, "provisioningFor">;
    },
    @Optional() @Inject(CacheService) private readonly budgetCache?: CacheService,
  ) {}

  /** Parses stored settings and warns when malformed network or capability fields narrow. */
  private parseStored(orgId: string, raw: unknown): OrgSettings {
    if (invalidStoredExternalSharing(raw)) {
      this.log?.warn("org settings: stored externalSharing is invalid; it reads as off", { orgId });
    }
    if (invalidStoredPromptSuggestions(raw)) {
      this.log?.warn("org settings: stored promptSuggestions is invalid; it reads as off", {
        orgId,
      });
    }
    if (invalidStoredDeviceNetwork(raw)) {
      this.log?.warn(
        "org settings: stored deviceNetwork is invalid; it reads as an empty allowlist",
        {
          orgId,
        },
      );
    }
    return parseOrgSettings(raw);
  }

  /** The deployment defaults (what "follow the platform" means on the settings page). */
  async deployment(): Promise<OrgSettingsDeployment> {
    const [
      deviceSandbox,
      attribution,
      compaction,
      promptCache,
      externalSharing,
      shareMaxExpiry,
      promptSuggestions,
      modelBudgets,
      retention,
    ] = await Promise.all([
      readDeviceSandboxSettingsView(this.db.db, this.config, this.log),
      readPlatformAttribution(this.db.db, this.config, this.log),
      readPlatformCompactionSettings(this.db.db),
      readPlatformPromptCacheSettings(this.db.db),
      readExternalSharing(this.db.db, this.config, this.log),
      readShareMaxExpiry(this.db.db, this.config, this.log),
      readPromptSuggestions(this.db.db, this.log),
      readPlatformModelBudgets(this.db.db),
      readPlatformRetention(this.db.db),
    ]);
    return {
      allowedProfiles: deviceSandbox.allowedProfiles,
      projectReach: deviceSandbox.projectReach,
      deviceNetwork: deviceSandbox.network,
      attribution,
      modelBudgets,
      retention: resolveRetention(retention),
      memberRunConcurrency: this.config.get().runtime.memberRunConcurrency,
      publicUrl: this.config.get().http.publicUrl !== undefined,
      compaction,
      promptCache,
      externalSharing,
      shareMaxExpiryDays: shareMaxExpiry.value,
      promptSuggestions,
    };
  }

  async securityCeilings(orgId: string) {
    const [settings, platform] = await Promise.all([
      this.get(orgId),
      readDeviceSandboxSettingsView(this.db.db, this.config, this.log),
    ]);
    return {
      allowedProfiles: {
        configured: settings.allowedProfiles ?? null,
        platform: platform.allowedProfiles.value,
        effective: effectiveAllowedProfiles(
          platform.allowedProfiles.value,
          settings.allowedProfiles,
        ),
        source: platform.allowedProfiles.source,
      },
      projectReach: {
        configured: settings.projectReach ?? null,
        platform: platform.projectReach.ceiling,
        effective: effectiveProjectReach(platform.projectReach.ceiling, settings.projectReach),
        source: platform.projectReach.source.ceiling,
        limitingLayer:
          settings.projectReach !== undefined &&
          narrowerProjectReach(platform.projectReach.ceiling, settings.projectReach) !==
            platform.projectReach.ceiling
            ? ("org" as const)
            : ("platform" as const),
      },
    };
  }

  @Transactional({ propagation: "mandatory" })
  async updateSecurityCeilingsLocked(
    orgId: string,
    patch: OrgSecurityCeilingsPatch,
    actor: string,
    token: string | undefined,
    onlyNarrows: boolean,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (patch.allowedProfiles === undefined && patch.projectReach === undefined) return;
    const before = await this.securityCeilings(orgId);
    const nextProfiles = patch.allowedProfiles ?? before.allowedProfiles.platform;
    const nextReach = patch.projectReach ?? before.projectReach.platform;
    if (
      patch.allowedProfiles?.some(
        (profile) => !before.allowedProfiles.platform.includes(profile),
      ) ||
      (patch.projectReach != null &&
        narrowerProjectReach(patch.projectReach, before.projectReach.platform) !==
          patch.projectReach)
    )
      throw new ApiError(
        "org.security_ceiling_not_allowed",
        "The organization security settings exceed the platform ceiling",
      );
    if (
      onlyNarrows &&
      ((patch.allowedProfiles !== undefined &&
        nextProfiles.some((profile) => !before.allowedProfiles.effective.includes(profile))) ||
        (patch.projectReach !== undefined &&
          narrowerProjectReach(nextReach, before.projectReach.effective) !== nextReach))
    )
      throw new ApiError(
        "org.security_widening_not_allowed",
        "Open /settings/security on the web to widen the organization security settings",
      );
    await this.updateIn(orgId, patch, actor, token, auditDetail, undefined);
    if (patch.allowedProfiles !== undefined)
      await this.ceilings.reconcileAllowedProfilesLocked(
        { orgId },
        "org",
        before.allowedProfiles.effective,
        nextProfiles,
      );
    const previousReach = before.projectReach.effective;
    const reachChanged = patch.projectReach !== undefined && nextReach !== previousReach;
    const reachTightened = narrowerProjectReach(previousReach, nextReach) !== previousReach;
    if (reachChanged) {
      await this.ceilings.publishLocked(
        { orgId },
        "org",
        (scope, row) => reachTightened && reachNarrowed(scope, row, nextReach),
        !reachTightened,
        reachTightened,
      );
    }
  }

  /** Whether prompt suggestions run for the org now: one read of the platform and of the org. */
  async promptSuggestionsEnabled(orgId: string): Promise<boolean> {
    const [platform, row] = await Promise.all([
      readPromptSuggestions(this.db.db, this.log),
      this.db
        .selectFrom("orgs")
        .select("settings")
        .where("id", "=", orgId)
        .where("deleted_at", "is", null)
        .executeTakeFirst(),
    ]);
    if (!row) return false;
    return effectivePromptSuggestions(platform, parseOrgSettings(row.settings).promptSuggestions);
  }

  /** 组织实际生效的沙箱 cpu / 内存（只读；由超级管理员在部署设置里覆盖）。 */
  async sandboxLimits(orgId: string): Promise<OrgSandboxLimits> {
    const lim = this.config.get().sandbox.limits;
    const override: SandboxLimitOverride | undefined = await readSandboxLimitOverride(
      this.db.db,
      orgId,
    );
    return {
      cpu: override?.cpu ?? lim.cpu,
      memoryMb: override?.memoryMb ?? lim.memoryMb,
      source: override === undefined ? "deployment" : "override",
    };
  }

  effectiveRetention(orgId: string): Promise<OrgRetention> {
    return readOrgRetention(this.db.db, orgId);
  }

  async view(orgId: string, role: OrgRole | null): Promise<OrgSettingsResponse> {
    return withOrderedLocks(
      () => this.authority.acquire({ orgId }, { kind: "admit" }),
      () => this.viewLocked(orgId, role),
    );
  }

  @Transactional()
  private async viewLocked(orgId: string, role: OrgRole | null): Promise<OrgSettingsResponse> {
    await this.publication.assertCurrent();
    const settings = await this.get(orgId);
    const deployment = await this.deployment();
    const effective = resolvePublicNetwork(deployment.deviceNetwork, settings.deviceNetwork);
    return {
      settings,
      deployment,
      effectiveRetention: resolveRetention(deployment.retention, settings.retention),
      effectiveModelBudgets: resolveModelBudgets(deployment.modelBudgets, settings),
      effectiveNetwork: { mode: effective.mode, hosts: [...effective.hosts] },
      sandboxLimits: await this.sandboxLimits(orgId),
      ...(role !== null && can(role, "org.update")
        ? {
            fileLibraryBytes: await this.fileLibraryBytes(orgId),
            modelBudgetUsage: await readSettledModelUsage(this.db.db, orgId, null, new Date()),
          }
        : {}),
    };
  }

  private async fileLibraryBytes(orgId: string): Promise<number> {
    const row = await this.db.db
      .selectFrom("blobs")
      .select(({ fn }) => fn.sum<string | null>("size").as("bytes"))
      .where("org_id", "=", orgId)
      .where("status", "=", "ready")
      .where((eb) => eb.not(blobUnreferenced(orgId)(eb)))
      .executeTakeFirstOrThrow();
    return Number(row.bytes ?? 0);
  }

  async get(orgId: string): Promise<OrgSettingsView> {
    const row = await this.db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!row) throw new ApiError("org.not_found", "Organization not found");
    return this.parseStored(orgId, row.settings);
  }

  /** Checks independent of the stored network restriction. */
  async check(patch: OrgSettingsPatch): Promise<void> {
    const primary = patch.navigation?.pluginPages.filter((e) => e.section === "primary").length;
    if (primary !== undefined && primary > NAV_PRIMARY_MAX) {
      throw new ApiError(
        "org_settings.nav_primary_limit",
        `At most ${NAV_PRIMARY_MAX} plugin pages can be in the primary navigation`,
        [{ path: "navigation.pluginPages" }],
      );
    }
    if (patch.externalSharing === "on") {
      const platform = await readExternalSharing(this.db.db, this.config, this.log);
      if (platform.value !== "allow") {
        throw externalSharingNotAllowed(
          "The platform does not allow external sharing; a super admin must allow it in the admin console settings first",
        );
      }
    }
  }

  async update(
    orgId: string,
    patch: OrgSettingsPatch,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
    /**
     * `onlyNarrows` (the Platform tool, API tokens): refuse a `deviceNetwork` or
     * `externalSharing` change that widens (see {@link assertOnlyNarrows}); only a person in a
     * session widens.
     */
    opts?: { onlyNarrows?: boolean },
  ): Promise<OrgSettingsView> {
    await this.check(patch);
    await this.assertDeviceProviderOn(orgId, patch);
    // the org row, then (for a device sandbox change) the org's permission authority lock:
    // the ordered prelude, so inside a run's fence (the Platform tool's `org-settings.update`) they
    // precede the conversation rows; the patch decides the lock, so nothing can change it
    return withOrderedLocks(
      () => this.lockFor(orgId, patch, actorAccountId),
      () => this.updateIn(orgId, patch, actorAccountId, actorTokenId, auditDetail, opts),
    );
  }

  /** HTTP and Platform return the policy from the same transaction as the edit. */
  async updateAndView(
    ...args: Parameters<OrgSettingsService["update"]>
  ): Promise<OrgSettingsResponse> {
    const [orgId, patch, actor, token, detail, opts] = args;
    await this.check(patch);
    await this.assertDeviceProviderOn(orgId, patch);
    return withOrderedLocks(
      () => this.lockFor(orgId, patch, actor, true),
      () =>
        this.txHost.run(async () => {
          await this.updateIn(orgId, patch, actor, token, detail, opts);
          return this.viewLocked(orgId, null);
        }),
    );
  }

  /** Refuses a `deviceDefaultProvider` that is not a `device-provider@2` extension on in the org. */
  private async assertDeviceProviderOn(orgId: string, patch: OrgSettingsPatch): Promise<void> {
    const name = patch.deviceDefaultProvider;
    if (name === undefined || name === null) return;
    // loaded here, not at the top: the extension host imports this file's settings readers
    const { DeviceProviderSelection } = await import("../devices/device-provider-selection.js");
    const selection = this.modules?.get(DeviceProviderSelection, { strict: false });
    const entries = (await selection?.provisioningFor(orgId)) ?? [];
    const chosen = entries.find(({ entry }) => entry.plugin === name);
    if (chosen && !chosen.paused) return;
    const providers = entries.filter(({ paused }) => !paused).map(({ entry }) => entry.plugin);
    throw new ApiError(
      "org.device_provider_not_available",
      chosen?.paused
        ? `The platform has paused new devices from ${name}. Ask a super admin to resume it or choose another provider.`
        : `The device provider ${name} is not on in this organization; switch it on first or choose another`,
      [{ path: "deviceDefaultProvider", providers }],
    );
  }

  @Transactional({ propagation: "mandatory" })
  private async lockFor(
    orgId: string,
    patch: OrgSettingsPatch,
    actorAccountId: string,
    readNetwork = false,
  ): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "org.update");
    if (patch.deviceNetwork !== undefined) await this.ceilings.lock({ orgId }, "org");
    else if (readNetwork) await this.authority.acquire({ orgId }, { kind: "admit" });
    if (patch.retention !== undefined) await platformRetentionRow(this.db.db, "share");
  }

  /** Platform precheck. The writer repeats these checks under the authority lock. */
  async assertOnlyNarrows(orgId: string, patch: OrgSettingsPatch): Promise<void> {
    const raw = await readStoredOrgSettings(this.db.db, orgId);
    if (raw === undefined) throw new ApiError("org.not_found", "Organization not found");
    const before = this.parseStored(orgId, writableSettings(raw));
    if (patch.deviceNetwork !== undefined) {
      await this.publication.assertCurrent();
      const platform = await readDeviceSandboxSettingsView(this.db.db, this.config, this.log);
      checkNetwork(platform.network, before.deviceNetwork, patch.deviceNetwork, true);
    }
    this.checkOtherRestrictions(before, patch);
  }

  private checkOtherRestrictions(before: OrgSettings, patch: OrgSettingsPatch): void {
    if (patch.externalSharing === "on" && before.externalSharing !== "on") {
      throw externalSharingNotAllowed(
        "Turning external sharing on needs a person in the organization settings on the web; an API token or the Platform tool may only turn it off.",
      );
    }
    if (
      (patch.channelsMemberConnect === "on" || patch.channelsMemberConnect === null) &&
      !membersConnectChannels(before)
    ) {
      throw new ApiError(
        "org.member_channels_not_allowed",
        "Letting members connect channels needs a person in the organization settings on the web; an API token or the Platform tool may only turn it off.",
      );
    }
  }

  @Transactional()
  private async updateIn(
    orgId: string,
    patch: OrgSettingsPatch & OrgSecurityCeilingsPatch,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
    opts: { onlyNarrows?: boolean } | undefined,
  ): Promise<OrgSettingsView> {
    // held since the prelude (`lockFor`); naming them again re-checks the actor's role
    await this.lockFor(orgId, patch, actorAccountId);
    const row = await this.db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .executeTakeFirstOrThrow();
    const stored = writableSettings(row.settings);
    const before = this.parseStored(orgId, stored);
    // again under the org lock: a hot config reload may have lowered the platform since
    await this.check(patch);
    const onlyNarrows = actorTokenId !== undefined || opts?.onlyNarrows === true;
    if (onlyNarrows) this.checkOtherRestrictions(before, patch);
    let platform: DeviceSandboxSettingsView | undefined;
    if (patch.deviceNetwork !== undefined) {
      await this.publication.assertCurrent();
      platform = await readDeviceSandboxSettingsView(this.db.db, this.config, this.log);
      checkNetwork(platform.network, before.deviceNetwork, patch.deviceNetwork, onlyNarrows);
    }
    const changes = Object.fromEntries(
      Object.entries(patch)
        .filter(([key, v]) => key !== "confirmRetentionShortening" && v !== undefined)
        // null clears deviceNetwork / wakeOnBackgroundTask (follow the deployment
        // again), externalSharing (off) and promptSuggestions (follow the platform)
        .map(([k, v]) => [k, v === null ? undefined : v]),
    ) as Partial<OrgSettings>;
    const arrangementPatch = patch.uiArrangement;
    const compactionPatch = patch.compaction;
    const promptCachePatch = patch.promptCache;
    delete changes.promptCache;
    delete changes.uiArrangement;
    delete changes.automations;
    delete changes.compaction;
    const after: OrgSettings = { ...before, ...changes };
    let retentionAudit = {};
    let repairsRetention = false;
    if (patch.retention !== undefined) {
      const platform = await readPlatformRetention(this.db.db);
      repairsRetention = Object.hasOwn(stored, "retention") && before.retention === undefined;
      const merged = mergeOrgRetention(platform, before.retention, patch.retention);
      retentionAudit = confirmRetentionChange(
        repairsRetention
          ? resolveRetention(OFF_RETENTION)
          : resolveRetention(platform, before.retention),
        resolveRetention(platform, merged),
        patch.confirmRetentionShortening === true &&
          !opts?.onlyNarrows &&
          actorTokenId === undefined,
      );
      if (Object.keys(merged).length) after.retention = merged;
      else delete after.retention;
    }
    if (patch.automations !== undefined) {
      after.automations = AutomationsSettingsSchema.parse({
        ...before.automations,
        ...Object.fromEntries(Object.entries(patch.automations).filter(([, v]) => v !== undefined)),
      });
    }
    if (compactionPatch !== undefined) {
      // a partial object merges into the stored fields; null clears the whole override
      if (compactionPatch === null) delete after.compaction;
      else after.compaction = { ...before.compaction, ...compactionPatch };
    }
    if (promptCachePatch !== undefined) {
      if (promptCachePatch === null) delete after.promptCache;
      else after.promptCache = { ...before.promptCache, ...promptCachePatch };
    }
    if (arrangementPatch !== undefined) {
      after.uiArrangement = mergeArrangement(before.uiArrangement, arrangementPatch);
      if (Object.keys(after.uiArrangement).length === 0) delete after.uiArrangement;
    }
    if (after.memberRunConcurrency === undefined) delete after.memberRunConcurrency;
    if (after.modelBudgets === undefined) delete after.modelBudgets;
    if (after.allowedProfiles === undefined) delete after.allowedProfiles;
    if (after.projectReach === undefined) delete after.projectReach;
    if (after.deviceNetwork === undefined) delete after.deviceNetwork;
    if (after.deviceDefaultProvider === undefined) delete after.deviceDefaultProvider;
    if (after.wakeOnBackgroundTask === undefined) delete after.wakeOnBackgroundTask;
    if (after.timeZone === undefined) delete after.timeZone;
    if (after.theme === undefined) delete after.theme;
    if (after.uiArrangement === undefined) delete after.uiArrangement;
    if (after.navigation === undefined) delete after.navigation;
    if (after.gitGateway === undefined) delete after.gitGateway;
    // an empty compaction override is the same as none: follow the platform
    if (after.compaction !== undefined && Object.keys(after.compaction).length === 0) {
      delete after.compaction;
    }
    if (after.compaction === undefined) delete after.compaction;
    if (after.promptCache !== undefined && Object.keys(after.promptCache).length === 0) {
      delete after.promptCache;
    }
    if (after.promptCache === undefined) delete after.promptCache;
    if (after.externalSharing === undefined) delete after.externalSharing;
    if (after.promptSuggestions === undefined) delete after.promptSuggestions;
    if (after.channelsMemberConnect === undefined) delete after.channelsMemberConnect;
    const clearsStoredBudget = patch.modelBudgets === null && Object.hasOwn(stored, "modelBudgets");
    if (!repairsRetention && !clearsStoredBudget && sameSettings(before, after)) return before;
    // Lock order: the org row (orgLock above), then the theme's catalog item and its row FOR
    // SHARE (assertThemeOnIn), then the check, so no scope writer changes what it read first
    if (patch.theme?.id != null && patch.theme.id !== before.theme?.id) {
      await assertThemeOnIn(this.db.db, orgId, patch.theme.id);
    }
    // Preserve unknown settings and apply cleared optional fields.
    const {
      memberRunConcurrency: _oldMemberConcurrency,
      modelBudgets: _oldBudgets,
      retention: _oldRetention,
      allowedProfiles: _oldProfiles,
      projectReach: _oldReach,
      outsideSandbox: _oldOutside,
      deviceNetwork: _oldNetwork,
      deviceDefaultProvider: _oldDeviceProvider,
      wakeOnBackgroundTask: _oldWake,
      timeZone: _oldZone,
      theme: _oldTheme,
      uiArrangement: _oldArrangement,
      navigation: _oldNavigation,
      automations: _oldAutomations,
      compaction: _oldCompaction,
      promptCache: _oldPromptCache,
      externalSharing: _oldExternalSharing,
      promptSuggestions: _oldPromptSuggestions,
      channelsMemberConnect: _oldChannelsMemberConnect,
      ...rest
    } = stored;
    const written: Record<string, unknown> = { ...rest, ...after };
    if (patch.retention === undefined && Object.hasOwn(stored, "retention")) {
      written.retention = stored.retention;
    }
    // Only an explicit budget change may repair a malformed raw policy and reopen admission.
    if (patch.modelBudgets === undefined && Object.hasOwn(stored, "modelBudgets")) {
      written.modelBudgets = stored.modelBudgets;
    }
    written.automations =
      patch.automations === undefined && Object.hasOwn(stored, "automations")
        ? stored.automations
        : { ...asObject(stored.automations), ...after.automations };
    await this.db
      .updateTable("orgs")
      .set({ settings: JSON.stringify(written) })
      .where("id", "=", orgId)
      .execute();
    if (patch.modelBudgets !== undefined) {
      afterCommit(() => this.budgetCache?.del(orgModelBudgetCacheKey(orgId)));
    }
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "org.settings_updated",
      target: orgId,
      detail: { before, after, ...retentionAudit, ...auditDetail },
    });
    if (platform) {
      const previous = resolvePublicNetwork(platform.network, before.deviceNetwork);
      const next = resolvePublicNetwork(platform.network, parseOrgSettings(written).deviceNetwork);
      await this.ceilings.publishNetworkLocked({
        orgId,
        origin: "org",
        conversion: false,
        profiles: platform.allowedProfiles.value,
        policies: new Map([[orgId, { before: previous, after: next }]]),
      });
    }
    return after;
  }
}

/**
 * The one {@link OrgSettingsService}: the orgs module re-exports it, and the catalog imports it
 * directly for appearance settings without a cycle through OrgsModule.
 */
@Module({
  imports: [OrgLockModule, PermissionAuthorityModule],
  providers: [OrgSettingsService],
  exports: [OrgSettingsService],
})
export class OrgSettingsModule {}
