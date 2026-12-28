import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import {
  PLATFORM_ATTRIBUTION_PATCH,
  type PlatformAttributionView,
} from "../../attribution/platform-attribution.js";
import { OfficialPublisherProofMode } from "../../catalog/publisher-policy.js";
import {
  DEVICES_DEFAULT_PROVIDER_PATCH,
  type DevicesDefaultProviderView,
} from "../../devices/default-provider-setting.js";
import type { KernelLogger } from "../../log.js";
import { PlatformModelBudgetsSchema } from "../../models/budget-policy.js";
import { DEFAULT_PRICE_CURRENCY, PriceCurrency } from "../../models/price-snapshot.js";
import {
  OFF_RETENTION,
  PlatformRetentionSchema,
  StoredPlatformRetentionSchema,
} from "../../retention/policy.js";
import {
  type AllowedProfilesView,
  DEVICES_ALLOWED_PROFILES_PATCH,
  DEVICES_NETWORK_PATCH,
  type DevicesNetworkView,
} from "../../sandbox/device-sandbox-settings.js";
import {
  ExternalSharingValue,
  type ExternalSharingView,
  HTML_CDN_ALLOWLIST_DEFAULT,
  HtmlCdnAllowlistSchema,
  ShareMaxExpiryDays,
  type ShareMaxExpiryView,
} from "../../shares/settings.js";
import { UiArrangementPatchSchema, UiArrangementSchema } from "../../ui/arrangement.js";

/** Allowed ranges for per-organization sandbox CPU (cores) and memory (MB) overrides. */
export const SANDBOX_CPU_RANGE = { min: 0.25, max: 64 } as const;
export const SANDBOX_MEMORY_MB_RANGE = { min: 256, max: 262_144 } as const;

/** One organization's sandbox limit override: provide at least one field; omitted fields use deployment defaults. */
export const SANDBOX_LIMIT_OVERRIDE = z
  .object({
    cpu: z.number().min(SANDBOX_CPU_RANGE.min).max(SANDBOX_CPU_RANGE.max).optional(),
    memoryMb: z
      .number()
      .int()
      .min(SANDBOX_MEMORY_MB_RANGE.min)
      .max(SANDBOX_MEMORY_MB_RANGE.max)
      .optional(),
  })
  .strict()
  .refine((o) => o.cpu !== undefined || o.memoryMb !== undefined, {
    message: "give cpu, memoryMb or both",
  });
export type SandboxLimitOverride = z.infer<typeof SANDBOX_LIMIT_OVERRIDE>;

/**
 * One organization's sub-agent limits (sub-agents spec §8.2, agent map spec §6): any of the
 * `subagents.*` values, within the same bounds (0 for dispatches or tokens: no limit); the ones not
 * given use the deployment's config.
 */
export const SUBAGENT_LIMIT_OVERRIDE = z
  .object({
    maxDepth: z.number().int().min(1).max(5).optional(),
    maxConcurrentPerConversation: z.number().int().min(1).max(20).optional(),
    maxDispatchesPerRun: z
      .number()
      .int()
      .max(500)
      .refine((n) => n === 0 || n >= 1, "0 (no limit) or 1 to 500")
      .optional(),
    maxTokensPerRun: z
      .number()
      .int()
      .refine((n) => n === 0 || n >= 10_000, "0 (no limit) or at least 10,000")
      .optional(),
  })
  .strict()
  .refine((o) => Object.values(o).some((v) => v !== undefined), {
    message: "give maxDepth, maxConcurrentPerConversation, maxDispatchesPerRun or maxTokensPerRun",
  });
export type SubagentLimitOverride = z.infer<typeof SUBAGENT_LIMIT_OVERRIDE>;

/** Whether orgs may create custom connectors or skills; `deny` restricts them to the platform catalog. */
export const CustomPolicy = z.enum(["allow", "deny"]);

/** The deployment setting key of the platform default theme (themes spec §7). */
export const UI_THEME_SETTING = "uiTheme";

/**
 * The platform default theme (themes spec §7): a `platform_themes` id, or null for the built-in
 * theme. Only a platform-owned theme whose effective scope is `all` can be set (checked by
 * {@link SettingsService.update}); every reader goes through {@link readUiTheme} or
 * {@link SettingsService.get}, both parsing with this schema.
 */
export const UiThemeSetting = z.object({ id: z.string().min(1).max(200).nullable() });
export type UiTheme = z.infer<typeof UiThemeSetting>;

/** The deployment setting key of the client code kill switch (client extensions spec §10.2). */
export const CLIENT_EXTENSIONS_SETTING = "clientExtensions";

/** The plugins listed in `clientExtensions.disabled`: at most this many. */
export const CLIENT_DISABLED_MAX = 200;

const ClientDisabledList = z
  .array(z.string().regex(EXTENSION_NAME_RE, "must be an extension name"))
  .max(CLIENT_DISABLED_MAX);

/**
 * The client code kill switch (client extensions spec §10.2): `enabled: false` stops every plugin's
 * client code (the shell reads list nothing, delivery is 404); `disabled` names the plugins whose
 * client code alone is stopped while their server side keeps running. Every reader goes through
 * {@link readClientExtensions} or {@link SettingsService.get}.
 */
export const ClientExtensionsSetting = z.object({
  enabled: z.boolean(),
  disabled: ClientDisabledList,
});
export type ClientExtensionsKillSwitch = z.infer<typeof ClientExtensionsSetting>;

/** The kill switch's default (and what a missing or invalid stored value reads as): everything on. */
export const clientExtensionsDefault = (): ClientExtensionsKillSwitch => ({
  enabled: true,
  disabled: [],
});

/**
 * Parses a stored `clientExtensions` value (the `deployment_settings` row's `value`, undefined when
 * the row is missing): the default when missing; when invalid the default too, with a warning naming
 * the key (a kill switch that fails open is worth a log line, as {@link SettingsService.get} logs
 * every other invalid key). The one parser of the setting: the settings service and every access
 * check read through it.
 */
export function parseClientExtensions(
  value: unknown,
  log?: Pick<KernelLogger, "warn">,
): ClientExtensionsKillSwitch {
  if (value === undefined) return clientExtensionsDefault();
  const parsed = ClientExtensionsSetting.safeParse(value);
  if (parsed.success) return parsed.data;
  log?.warn("invalid deployment setting; using default", {
    key: CLIENT_EXTENSIONS_SETTING,
    issues: parsed.error.issues.map((i) => i.message),
  });
  return clientExtensionsDefault();
}

const loopCount = z.number().int().min(2).max(32);
const LOOP_FIELDS = {
  enabled: z.boolean(),
  sameToolThreshold: loopCount,
  alternatingCycles: loopCount,
  repeatedTextThreshold: loopCount,
  repeatedErrorThreshold: loopCount,
  sideModelEnabled: z.boolean(),
  noProgressSteps: loopCount,
};

export const LOOP_SETTINGS = z.object({
  enabled: LOOP_FIELDS.enabled.default(true),
  sameToolThreshold: loopCount.default(5),
  alternatingCycles: loopCount.default(4),
  repeatedTextThreshold: loopCount.default(4),
  repeatedErrorThreshold: loopCount.default(4),
  sideModelEnabled: z.boolean().default(false),
  noProgressSteps: loopCount.default(12),
});
export type LoopSettings = z.infer<typeof LOOP_SETTINGS>;
// A partial override must never fill in defaults for fields the organization inherits.
export const LOOP_SETTINGS_PARTIAL = z.object(LOOP_FIELDS).partial();
export const LOOP_SETTINGS_PATCH = LOOP_SETTINGS_PARTIAL.strict();

/**
 * The compaction field schemas and their bounds, before defaults: the partial form below shares
 * them, so a patch validates the same ranges as a stored value without filling defaults for the
 * fields it leaves out.
 */
const COMPACTION_FIELDS = {
  enabled: z.boolean(),
  threshold: z.number().min(0.5).max(0.95),
  keepRecentTurns: z.number().int().min(0).max(20),
  reserveTokens: z.number().int().min(0).max(50_000),
  maxOutputTokens: z.number().int().min(1024).max(32_000),
  idleEnabled: z.boolean(),
  idleMinTokensFloor: z.number().int().min(50_000).max(2_000_000),
  idleMinWindowRatio: z.number().min(0.1).max(0.9),
  idleDelayMinutes: z.number().int().min(5).max(1440),
};

/**
 * Conversation compaction (context compaction spec §4.8): the platform's defaults and the bounds
 * every organization's override is validated against. `enabled: false` turns proactive early
 * compaction off; the hard line, hard fit guard and reactive path stay armed. `reserveTokens` is
 * the safety margin left below the window, `maxOutputTokens` the summary call's output cap.
 */
export const COMPACTION_SETTINGS = z.object({
  enabled: COMPACTION_FIELDS.enabled.default(true),
  threshold: COMPACTION_FIELDS.threshold.default(0.8),
  keepRecentTurns: COMPACTION_FIELDS.keepRecentTurns.default(4),
  reserveTokens: COMPACTION_FIELDS.reserveTokens.default(8000),
  maxOutputTokens: COMPACTION_FIELDS.maxOutputTokens.default(20_000),
  idleEnabled: COMPACTION_FIELDS.idleEnabled.default(true),
  idleMinTokensFloor: COMPACTION_FIELDS.idleMinTokensFloor.default(200_000),
  idleMinWindowRatio: COMPACTION_FIELDS.idleMinWindowRatio.default(0.3),
  idleDelayMinutes: COMPACTION_FIELDS.idleDelayMinutes.default(30),
});

export type CompactionSettings = z.infer<typeof COMPACTION_SETTINGS>;

/**
 * The partial form the platform and org patches carry: only the given fields, validated against
 * the same bounds, so merging them into the stored settings never injects a default for a field
 * the caller left out.
 */
export const COMPACTION_SETTINGS_PARTIAL = z.object(COMPACTION_FIELDS).partial();

/**
 * The patch form both settings writers take: the partial form above, strict, so a misspelled
 * field (`treshold`) is a 400 instead of being silently stripped into an empty no-op. Stored
 * values stay lenient ({@link COMPACTION_SETTINGS_PARTIAL}); only the request bodies are strict.
 */
export const COMPACTION_SETTINGS_PATCH = COMPACTION_SETTINGS_PARTIAL.strict();

export type CompactionSettingsPatch = z.infer<typeof COMPACTION_SETTINGS_PARTIAL>;

/**
 * The compaction settings in effect for an organization (spec §4.8): every field the org gives wins,
 * the rest follow the platform's settings, which are themselves the built-in defaults when unset.
 */
export function effectiveCompactionSettings(
  platform: CompactionSettings,
  org: CompactionSettingsPatch | undefined,
): CompactionSettings {
  return {
    enabled: org?.enabled ?? platform.enabled,
    threshold: org?.threshold ?? platform.threshold,
    keepRecentTurns: org?.keepRecentTurns ?? platform.keepRecentTurns,
    reserveTokens: org?.reserveTokens ?? platform.reserveTokens,
    maxOutputTokens: org?.maxOutputTokens ?? platform.maxOutputTokens,
    idleEnabled: org?.idleEnabled ?? platform.idleEnabled,
    idleMinTokensFloor: org?.idleMinTokensFloor ?? platform.idleMinTokensFloor,
    idleMinWindowRatio: org?.idleMinWindowRatio ?? platform.idleMinWindowRatio,
    idleDelayMinutes: org?.idleDelayMinutes ?? platform.idleDelayMinutes,
  };
}

/**
 * Prompt cache settings (idle compaction spec): `longTtl` asks the model call for the longer
 * cache tier, which costs more per write and keeps a conversation's prefix warm longer.
 */
export const PROMPT_CACHE_SETTINGS = z.object({ longTtl: z.boolean().default(false) });

export type PromptCacheSettings = z.infer<typeof PROMPT_CACHE_SETTINGS>;

/** The partial form the platform and org patches carry: only the given fields. */
export const PROMPT_CACHE_SETTINGS_PARTIAL = z.object({ longTtl: z.boolean() }).partial();

/** The strict request-body form: a misspelled field is a 400, not a silent no-op. */
export const PROMPT_CACHE_SETTINGS_PATCH = PROMPT_CACHE_SETTINGS_PARTIAL.strict();

/** The prompt cache settings in effect for an organization: its override over the platform. */
export function effectivePromptCacheSettings(
  platform: PromptCacheSettings,
  org: z.infer<typeof PROMPT_CACHE_SETTINGS_PARTIAL> | undefined,
): PromptCacheSettings {
  return { longTtl: org?.longTtl ?? platform.longTtl };
}

export const DEPLOYMENT_SETTINGS = z.object({
  orgCreation: z.enum(["anyone", "super_admin"]).default("anyone"),
  /** Per-organization run concurrency cap (orgId -> cap); unlisted orgs use `runtime.orgConcurrency`. */
  runConcurrencyOverrides: z.record(z.string().min(1), z.number().int().positive()).default({}),
  retention: StoredPlatformRetentionSchema.default(OFF_RETENTION),
  modelBudgets: PlatformModelBudgetsSchema.default({}),
  officialPublisherProof: OfficialPublisherProofMode.default("require"),
  /** The currency of model prices used for cost estimates, without conversion. */
  priceCurrency: PriceCurrency.default(DEFAULT_PRICE_CURRENCY),
  /** Per-organization sandbox CPU and memory overrides (orgId -> override); applies to new sandboxes only. */
  sandboxLimitOverrides: z.record(z.string().min(1), SANDBOX_LIMIT_OVERRIDE).default({}),
  /**
   * Per-organization sub-agent limits (orgId -> override); organizations not listed, and values
   * not given, use `subagents.*`. Read live on every dispatch and tool resolution.
   */
  subagentLimitOverrides: z.record(z.string().min(1), SUBAGENT_LIMIT_OVERRIDE).default({}),
  /** Whether organizations may create custom connectors outside the platform catalog. */
  customConnectors: CustomPolicy.default("allow"),
  /**
   * Whether the org can create its own skills (not through the platform catalog): on deny org admins
   * cannot upload skill packages. An agent registering its own skill (`agents.register-skill`) is not
   * governed by it; only sharing a skill to the org is refused.
   */
  customSkills: CustomPolicy.default("allow"),
  /**
   * Org admins may browse the marketplaces read-only and ask for an entry to be imported (plugin
   * scope spec §5.1 rule 3). false hides the browse route and refuses those requests.
   */
  orgMarketplaceBrowse: z.boolean().default(true),
  /** The platform default theme (themes spec §7); `{ id: null }`: the built-in theme. */
  uiTheme: UiThemeSetting.default({ id: null }),
  /**
   * The platform default arrangement of UI slots (UI slots spec §5): `{ hidden, order }` per list
   * slot, `{ use }` per single slot (client extensions spec §6.3); orgs override per slot.
   */
  uiArrangement: UiArrangementSchema.default({}),
  /** The client code kill switch (client extensions spec §10.2). */
  clientExtensions: ClientExtensionsSetting.default(clientExtensionsDefault),
  /**
   * Conversation compaction (context compaction spec §4.8): the platform defaults, with the built-in
   * values; an organization may override any field in its own settings.
   */
  compaction: COMPACTION_SETTINGS.prefault({}),
  loopDetection: LOOP_SETTINGS.prefault({}),
  /** Prompt cache tier (idle compaction spec): the platform default; an org may override it. */
  promptCache: PROMPT_CACHE_SETTINGS.prefault({}),
  /**
   * The CDN origins a rendered HTML file may load scripts, styles, fonts and images from (file
   * sharing spec §4): `https://` origins only; applies to the next document load. No org level.
   */
  htmlRenderCdnAllowlist: HtmlCdnAllowlistSchema.default(() => [...HTML_CDN_ALLOWLIST_DEFAULT]),
});
export type DeploymentSettings = z.infer<typeof DEPLOYMENT_SETTINGS>;

export const DEPLOYMENT_SETTINGS_DEFAULTS: DeploymentSettings = DEPLOYMENT_SETTINGS.parse({});

/**
 * What `GET /api/v1/admin/settings` answers: the stored settings, the platform's device sandbox
 * settings as they are in effect with where each comes from (`env` / `file` / `nacos`: the startup
 * config, read-only here; `db`: chosen in the admin console; `default`), and the platform's
 * effective attribution defaults with their sources the same way.
 */
export type DeploymentSettingsView = DeploymentSettings & {
  /** Public access for devices without an owner, before org restrictions. */
  devicesNetwork: DevicesNetworkView;
  devicesAllowedProfiles: AllowedProfilesView;
  /** The device provider that makes a person's default device (null: none) and its source. */
  devicesDefaultProvider: DevicesDefaultProviderView;
  attribution: PlatformAttributionView;
  /** The platform's external sharing switch in effect and where it comes from. */
  externalSharing: ExternalSharingView;
  /** The longest expiry a share may take, in days, and where it comes from. */
  shareMaxExpiryDays: ShareMaxExpiryView;
  /** The platform's prompt suggestions switch (absent reads `on`). */
  promptSuggestions: "on" | "off";
};

/** The `deployment_settings` key of the platform's prompt suggestions switch (`"on" | "off"`). */
export const PROMPT_SUGGESTIONS_SETTING = "promptSuggestions";

export const PromptSuggestionsValue = z.enum(["on", "off"]);

/**
 * Settings patch (`PUT /api/v1/admin/settings` request body): updates only the provided keys.
 * `runConcurrencyOverrides` merges by organization: a positive integer sets the org's cap, null
 * removes its override (reverting to `runtime.orgConcurrency`), and unlisted orgs stay unchanged.
 * `sandboxLimitOverrides` merges by organization the same way: a given org's entry is replaced
 * whole (omitted `cpu` / `memoryMb` revert to deployment defaults), and null removes it.
 * `subagentLimitOverrides` merges by organization the same way: a given organization's entry is
 * replaced whole (values left out go back to `subagents.*`), null removes it.
 */
export const DEPLOYMENT_SETTINGS_PATCH = z
  .object({
    orgCreation: z.enum(["anyone", "super_admin"]).optional(),
    runConcurrencyOverrides: z
      .record(z.string().min(1), z.number().int().positive().nullable())
      .optional(),
    retention: PlatformRetentionSchema.partial().optional(),
    confirmRetentionShortening: z.literal(true).optional(),
    modelBudgets: PlatformModelBudgetsSchema.nullable().optional(),
    officialPublisherProof: OfficialPublisherProofMode.optional(),
    priceCurrency: PriceCurrency.optional(),
    sandboxLimitOverrides: z
      .record(z.string().min(1), SANDBOX_LIMIT_OVERRIDE.nullable())
      .optional(),
    subagentLimitOverrides: z
      .record(z.string().min(1), SUBAGENT_LIMIT_OVERRIDE.nullable())
      .optional(),
    customConnectors: CustomPolicy.optional(),
    customSkills: CustomPolicy.optional(),
    orgMarketplaceBrowse: z.boolean().optional(),
    /**
     * The platform default theme: a platform-owned theme whose effective scope is `all`, not
     * disabled (else 400 `theme.not_available`), or `{ id: null }` for the built-in theme.
     */
    uiTheme: UiThemeSetting.strict().optional(),
    /**
     * Per slot, the entry to hide / order contributions with (`{ use }` on a single slot); null
     * removes a slot's entry.
     */
    uiArrangement: UiArrangementPatchSchema.optional(),
    /**
     * The client code kill switch: each given field replaces the stored one (`disabled` is the
     * whole list, stored sorted without duplicates); at least one field.
     */
    clientExtensions: z
      .object({ enabled: z.boolean().optional(), disabled: ClientDisabledList.optional() })
      .strict()
      .refine((o) => o.enabled !== undefined || o.disabled !== undefined, {
        message: "give enabled, disabled or both",
      })
      .optional(),
    /** Merge unlocked fields into the stored network choice. */
    devicesNetwork: DEVICES_NETWORK_PATCH.optional(),
    devicesAllowedProfiles: DEVICES_ALLOWED_PROFILES_PATCH.optional(),
    /**
     * The platform's default device provider (the `device-provider@2` extension that makes a
     * person's default device): `provider` replaced, null clears it (back to none). A value set in
     * the startup config is read-only (409 `deployment.setting_readonly`).
     */
    devicesDefaultProvider: DEVICES_DEFAULT_PROVIDER_PATCH.optional(),
    /**
     * The platform's attribution defaults for agent-created git commits and pull requests (spec
     * 2026-11-14-agent-attribution): each given field replaces the stored one, null clears it
     * (back to the default), `""` turns that line off. A field set in the startup config is
     * read-only (409 `deployment.setting_readonly`).
     */
    attribution: PLATFORM_ATTRIBUTION_PATCH.optional(),
    /**
     * Conversation compaction (context compaction spec §4.8): each given field replaces the stored
     * one, fields left out keep their value.
     */
    compaction: COMPACTION_SETTINGS_PATCH.optional(),
    loopDetection: LOOP_SETTINGS_PATCH.optional(),
    /** Prompt cache settings: each given field replaces the stored one. */
    promptCache: PROMPT_CACHE_SETTINGS_PATCH.optional(),
    /**
     * The platform's external sharing switch (file sharing spec §8): allow or deny; null clears it
     * (back to the default, deny). A value set in the startup config is read-only (409
     * `deployment.setting_readonly`); an API token or the Platform tool may only turn it off (400
     * `deployment.external_sharing_not_allowed`).
     */
    externalSharing: ExternalSharingValue.nullable().optional(),
    /**
     * The longest expiry a share may take, in days (1 to 365); null clears it (back to 30). A
     * value set in the startup config is read-only (409 `deployment.setting_readonly`).
     */
    shareMaxExpiryDays: ShareMaxExpiryDays.nullable().optional(),
    /**
     * Whether the composer suggests the person's next message after a completed run, for the whole
     * platform; null clears it (back to the default, on). An org's own switch must be on too.
     */
    promptSuggestions: PromptSuggestionsValue.nullable().optional(),
    /** The CDN allowlist of rendered HTML files, replaced whole (stored without duplicates). */
    htmlRenderCdnAllowlist: HtmlCdnAllowlistSchema.optional(),
  })
  .strict();
export type DeploymentSettingsPatch = z.infer<typeof DEPLOYMENT_SETTINGS_PATCH>;
