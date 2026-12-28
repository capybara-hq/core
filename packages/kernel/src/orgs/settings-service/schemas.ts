import { type SandboxLimits, UI_CONTRIBUTION_KEY_RE } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { PlatformAttribution } from "../../attribution/platform-attribution.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { DeviceProviderName } from "../../devices/default-provider-setting.js";
import { ApiError } from "../../errors.js";
import {
  COMPACTION_SETTINGS_PARTIAL,
  COMPACTION_SETTINGS_PATCH,
  type CompactionSettings,
  LOOP_SETTINGS_PARTIAL,
  LOOP_SETTINGS_PATCH,
  type LoopSettings,
  PROMPT_CACHE_SETTINGS_PARTIAL,
  PROMPT_CACHE_SETTINGS_PATCH,
  type PromptCacheSettings,
} from "../../identity/settings.js";
import type { SettledModelUsage } from "../../models/budget-counters.js";
import {
  OrgModelBudgetsSchema,
  type PlatformModelBudgets,
  type resolveModelBudgets,
} from "../../models/budget-policy.js";
import { type OrgRetention, OrgRetentionSchema } from "../../retention/policy.js";
import {
  AllowedProfilesSchema,
  type DeviceSandboxSettingsView,
  type DevicesNetworkView,
  OrgDeviceSandboxStoredSchema,
  orgDeviceSandboxOf,
} from "../../sandbox/device-sandbox-settings.js";
import type { ExternalSharingView } from "../../shares/settings.js";
import { IanaTimeZone } from "../../time-zone.js";
import { OrgUiArrangementPatchSchema, UiArrangementSchema } from "../../ui/arrangement.js";
import {
  DeviceNetworkSettingSchema,
  StoredDeviceNetworkSettingSchema,
} from "../device-network-setting.js";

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
} from "../device-network-setting.js";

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
  // The runs one member's automations may start per hour (collaboration spec §4.7: per person).
  maxRunsPerHour: posInt(1_000_000, 60),
  defaultExpiryDays: z.number().int().min(1).max(36_500).nullable().default(null).catch(null),
  catchUpWindowMinutes: posInt(1_000_000, 60),
  unattendedAsk: z.enum(["fail", "wait"]).default("fail").catch("fail"),
  pauseAfterFailures: posInt(1000, 5),
  // Event automations (collaboration spec §4.7): chain depth limit, per-subject coalesce window,
  // and per-subject hourly run limit.
  maxEventDepth: posInt(1000, 8),
  coalesceSeconds: posInt(86_400, 30),
  maxEventRunsPerSubjectPerHour: posInt(1_000_000, 12),
  // Default behavior for a directed event (collaboration spec §4.4) when a member set no rule.
  directedDefault: z.enum(["auto", "confirm", "off"]).default("auto").catch("auto"),
  // Trigger sources (extension names) disabled for the org; invalid entries are dropped.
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
  loopDetection: LOOP_SETTINGS_PARTIAL.optional().catch(undefined),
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
});
export type OrgSecurityCeilingsPatch = z.infer<typeof OrgSecurityCeilingsPatchSchema>;

export type OrgSettings = z.infer<typeof OrgSettingsSchema>;

export type OrgSettingsView = OrgSettings;

/** PATCH body: updates only provided fields; unknown fields -> 400. */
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
    loopDetection: LOOP_SETTINGS_PATCH.nullable().optional(),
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

/** Read-only sandbox limits returned by org settings GET: effective values and source (`override` when set by a super admin). */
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
  loopDetection: LoopSettings;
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
export const sameSettings = (a: OrgSettings, b: OrgSettings): boolean =>
  JSON.stringify(OrgSettingsSchema.parse(a)) === JSON.stringify(OrgSettingsSchema.parse(b));

export const isSettingsObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export const asObject = (v: unknown): Record<string, unknown> => (isSettingsObject(v) ? v : {});

/** A non-object root cannot be merged safely, even for a change unrelated to networking. */
export function writableSettings(raw: unknown): Record<string, unknown> {
  if (!isSettingsObject(raw)) {
    throw new ApiError(
      "conflict",
      "Stored organization settings are invalid. Ask a super admin to repair them before editing.",
    );
  }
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
  return v != null && !StoredDeviceNetworkSettingSchema.safeParse(v).success;
}
