import { PERMISSION_PROFILES } from "../../../../components/conversation/PermissionPicker";
import {
  ATTRIBUTION_FIELDS,
  type AttributionField,
  type AttributionPatch,
  CLIENT_EXTENSIONS_DEFAULT,
  type ClientExtensionsSetting,
  cdnOriginOf,
  type DeploymentSettings,
  type DeploymentSettingsPatch,
  isCdnOrigin,
  isCurrencyCode,
  type PlatformAttributionView,
} from "../../../../lib/admin";
import {
  COMPACTION_DEFAULTS,
  type CompactionSettings,
  type CompactionSettingsPatch,
} from "../../../../lib/compaction";
import { LOOP_DEFAULTS, type LoopSettings } from "../../../../lib/loop-detection";
import { type BudgetDraft, platformBudgetKeys, readBudgets } from "../../../../lib/model-budgets";
import { allowHostProblem } from "../../../../lib/network-hosts";
import {
  type DeviceNetworkMode,
  type DevicesNetworkView,
  parseHostList,
  lockedSource as startupLocked,
} from "../../../../lib/org-settings";
import type { PermissionProfile } from "../../../../lib/permissions";
import {
  PLATFORM_RETENTION_FIELDS,
  type PlatformRetention,
  type RetentionDraft,
  readRetentionDraft,
} from "../../../../lib/retention";

export type Simple = Pick<
  DeploymentSettings,
  "orgCreation" | "priceCurrency" | "customConnectors" | "customSkills" | "officialPublisherProof"
>;

/** The sharing section's edits: the switch, the expiry maximum (text) and the allowlist (text). */
export interface SharingDraft {
  external?: "allow" | "deny";
  maxDays?: string;
  allowlist?: string;
}

export type NetworkDraft = { mode?: DeviceNetworkMode; text?: string };

/** The attribution section's edits over the saved values. */
export type AttributionDraft = Partial<Pick<PlatformAttributionView, AttributionField>>;

export interface AdminSettingsDrafts {
  simple: Partial<Simple>;
  retention: RetentionDraft<keyof PlatformRetention>;
  budget: Partial<Record<(typeof platformBudgetKeys)[number], BudgetDraft>>;
  theme: string | null | undefined;
  client: ClientExtensionsSetting | undefined;
  attribution: AttributionDraft;
  network: NetworkDraft;
  profiles: PermissionProfile[] | undefined;
  loop: Partial<LoopSettings>;
  compaction: CompactionSettingsPatch;
  promptCache: boolean | undefined;
  suggestions: "on" | "off" | undefined;
  sharing: SharingDraft;
}

/** The startup config's source of a field (read-only here), or null when it can be changed. */
export const lockedSource = (s: string): "env" | "file" | "nacos" | null =>
  s === "env" || s === "file" || s === "nacos" ? s : null;

/** The entries of an allowlist text (one per line, commas and spaces too): trimmed, lower case. */
const originsOf = (text: string): string[] => [
  ...new Set(
    text
      .split(/[\s,]+/)
      .map(cdnOriginOf)
      .filter((o) => o !== ""),
  ),
];

/**
 * What the sharing section shows (the draft over the saved values, a locked field always its
 * startup-config value), the first invalid allowlist entry, the number of errors and the patch:
 * changed fields only, never one the startup config sets. The allowlist is sent whole.
 */
export function sharingOf(saved: DeploymentSettings, draft: SharingDraft) {
  const ext = saved.externalSharing;
  const max = saved.shareMaxExpiryDays;
  const list = saved.htmlRenderCdnAllowlist ?? [];
  const external =
    ext === undefined || lockedSource(ext.source) !== null
      ? (ext?.value ?? "deny")
      : (draft.external ?? ext.value);
  const maxText =
    max === undefined || lockedSource(max.source) !== null
      ? String(max?.value ?? 30)
      : (draft.maxDays ?? String(max.value));
  const days = Number(maxText);
  const maxValid = /^\d+$/.test(maxText) && days >= 1 && days <= 365;
  const allowText = draft.allowlist ?? list.join("\n");
  const origins = originsOf(allowText);
  const badOrigin = origins.find((o) => !isCdnOrigin(o));
  const patch: DeploymentSettingsPatch = {};
  if (ext !== undefined && lockedSource(ext.source) === null && external !== ext.value) {
    patch.externalSharing = external;
  }
  if (max !== undefined && lockedSource(max.source) === null && maxValid && days !== max.value) {
    patch.shareMaxExpiryDays = days;
  }
  if (
    draft.allowlist !== undefined &&
    badOrigin === undefined &&
    origins.join("\n") !== list.join("\n")
  ) {
    patch.htmlRenderCdnAllowlist = origins;
  }
  return {
    external,
    maxText,
    maxValid,
    allowText,
    badOrigin,
    errors: (maxValid ? 0 : 1) + (badOrigin === undefined ? 0 : 1),
    patch,
  };
}

/** The compaction patch: only the fields that differ from the saved platform settings, or null. */
export function compactionChange(
  saved: CompactionSettings,
  next: CompactionSettings,
): CompactionSettingsPatch | null {
  const change: CompactionSettingsPatch = {};
  for (const f of [
    "enabled",
    "threshold",
    "keepRecentTurns",
    "reserveTokens",
    "maxOutputTokens",
    "idleEnabled",
    "idleMinTokensFloor",
    "idleMinWindowRatio",
    "idleDelayMinutes",
  ] as const) {
    if (next[f] !== saved[f]) Object.assign(change, { [f]: next[f] });
  }
  return Object.keys(change).length > 0 ? change : null;
}

/** The kill switch patch: only the fields that differ from the saved setting, or null. */
export function clientChange(
  saved: ClientExtensionsSetting,
  next: ClientExtensionsSetting,
): Partial<ClientExtensionsSetting> | null {
  const sorted = (l: string[]) => [...new Set(l)].sort();
  const disabledChanged = sorted(saved.disabled).join("\n") !== sorted(next.disabled).join("\n");
  const change: Partial<ClientExtensionsSetting> = {
    ...(next.enabled !== saved.enabled && { enabled: next.enabled }),
    ...(disabledChanged && { disabled: sorted(next.disabled) }),
  };
  return Object.keys(change).length > 0 ? change : null;
}

export function networkOf(saved: DevicesNetworkView, draft: NetworkDraft) {
  const mode = saved.locked.mode ? saved.mode : (draft.mode ?? saved.mode);
  const text = saved.locked.hosts ? saved.hosts.join("\n") : (draft.text ?? saved.hosts.join("\n"));
  const hosts = parseHostList(text).sort();
  const changed =
    !saved.locked.hosts &&
    draft.text !== undefined &&
    (hosts.length !== saved.hosts.length || hosts.some((h, i) => h !== saved.hosts[i]));
  const invalid =
    changed &&
    (hosts.length > 4096 || hosts.some((h) => allowHostProblem(h, { wildcard: true }) !== null));
  const patch = {
    ...(mode !== saved.mode && { mode }),
    ...(changed && !invalid && { hosts }),
  };
  return { mode, text, invalid, patch: Object.keys(patch).length ? patch : null };
}

/**
 * The values the attribution section shows (the draft over the saved ones) and the patch: the
 * changed fields only, never one set in the startup config. A locked field always shows its
 * read-only (startup config) value, whatever a draft edit tried to put there.
 */
export function attributionOf(
  saved: PlatformAttributionView,
  draft: AttributionDraft,
): { value: Omit<PlatformAttributionView, "sources">; patch: AttributionPatch | null } {
  const shown = <F extends AttributionField>(f: F): PlatformAttributionView[F] =>
    lockedSource(saved.sources[f]) === null ? (draft[f] ?? saved[f]) : saved[f];
  const value = {
    commit: shown("commit"),
    pr: shown("pr"),
    sessionUrl: shown("sessionUrl"),
  };
  const patch: AttributionPatch = {};
  for (const f of ATTRIBUTION_FIELDS) {
    if (value[f] !== saved[f] && lockedSource(saved.sources[f]) === null) {
      Object.assign(patch, { [f]: value[f] });
    }
  }
  return { value, patch: Object.keys(patch).length > 0 ? patch : null };
}

const SIMPLE_KEYS = [
  "orgCreation",
  "priceCurrency",
  "customConnectors",
  "customSkills",
  "officialPublisherProof",
] as const;

function applySimpleDraft(
  patch: DeploymentSettingsPatch,
  saved: DeploymentSettings,
  draft: Partial<Simple>,
): void {
  for (const k of SIMPLE_KEYS) {
    const v = draft[k];
    if (v !== undefined && v !== saved[k]) Object.assign(patch, { [k]: v });
  }
}

function applyProfilesDraft(
  patch: DeploymentSettingsPatch,
  saved: DeploymentSettings,
  profilesDraft: PermissionProfile[] | undefined,
): void {
  const allowed = saved.devicesAllowedProfiles;
  if (
    allowed !== undefined &&
    !startupLocked(allowed.source) &&
    profilesDraft !== undefined &&
    PERMISSION_PROFILES.some((p) => profilesDraft.includes(p) !== allowed.value.includes(p))
  ) {
    patch.devicesAllowedProfiles = { value: profilesDraft };
  }
}

function applyRuntimeSettingsDrafts(
  patch: DeploymentSettingsPatch,
  saved: DeploymentSettings,
  drafts: AdminSettingsDrafts,
) {
  const savedLoop = saved.loopDetection ?? LOOP_DEFAULTS;
  const loopPatch = Object.fromEntries(
    Object.entries(drafts.loop).filter(
      ([key, value]) => savedLoop[key as keyof LoopSettings] !== value,
    ),
  );
  if (Object.keys(loopPatch).length > 0) patch.loopDetection = loopPatch;

  const savedCompaction = saved.compaction ?? COMPACTION_DEFAULTS;
  const compaction: CompactionSettings = { ...savedCompaction, ...drafts.compaction };
  const compactionPatch = compactionChange(savedCompaction, compaction);
  if (compactionPatch !== null) patch.compaction = compactionPatch;

  const savedLongTtl = saved.promptCache?.longTtl ?? false;
  const longTtl = drafts.promptCache ?? savedLongTtl;
  if (longTtl !== savedLongTtl) patch.promptCache = { longTtl };

  const savedSuggestions = saved.promptSuggestions ?? "on";
  const promptSuggestions = drafts.suggestions ?? savedSuggestions;
  // "on" is the default: clear the key instead of storing it (spec §6).
  if (promptSuggestions !== savedSuggestions) {
    patch.promptSuggestions = promptSuggestions === "on" ? null : "off";
  }

  return { savedLoop, compaction, longTtl, promptSuggestions };
}

/** Compute the effective values, validation error count, unsaved count, and patch for saving. */
export function computeDeploymentSettingsState(
  saved: DeploymentSettings,
  drafts: AdminSettingsDrafts,
) {
  const savedTheme = saved.uiTheme?.id ?? null;
  const uiTheme = drafts.theme !== undefined ? drafts.theme : savedTheme;
  const currency = drafts.simple.priceCurrency ?? saved.priceCurrency ?? "";
  const currencyValid = isCurrencyCode(currency);
  const budget = readBudgets(platformBudgetKeys, saved.modelBudgets, drafts.budget, currency);
  const patch: DeploymentSettingsPatch = {};

  if (budget.changed) {
    patch.modelBudgets = Object.keys(budget.budgets).length ? budget.budgets : null;
  }
  applySimpleDraft(patch, saved, drafts.simple);
  if (uiTheme !== savedTheme) patch.uiTheme = { id: uiTheme };

  const savedClient = saved.clientExtensions ?? CLIENT_EXTENSIONS_DEFAULT;
  const client = drafts.client ?? savedClient;
  const clientPatch = clientChange(savedClient, client);
  if (clientPatch !== null) patch.clientExtensions = clientPatch;

  const attribution =
    saved.attribution === undefined ? null : attributionOf(saved.attribution, drafts.attribution);
  if (attribution !== null && attribution.patch !== null) patch.attribution = attribution.patch;

  const network =
    saved.devicesNetwork === undefined ? null : networkOf(saved.devicesNetwork, drafts.network);
  if (network !== null && network.patch !== null) patch.devicesNetwork = network.patch;

  const profiles = drafts.profiles ?? saved.devicesAllowedProfiles?.value;
  applyProfilesDraft(patch, saved, drafts.profiles);

  const runtime = applyRuntimeSettingsDrafts(patch, saved, drafts);

  const sharing = sharingOf(saved, drafts.sharing);
  Object.assign(patch, sharing.patch);

  const retention = readRetentionDraft(
    PLATFORM_RETENTION_FIELDS,
    saved.retention,
    drafts.retention,
  );
  if (Object.keys(retention.patch).length > 0) patch.retention = retention.patch;

  const unsaved =
    Object.keys(patch).length +
    Number(network?.invalid === true && !patch.devicesNetwork) +
    (retention.errors > 0 && patch.retention === undefined ? 1 : 0);
  const errors =
    Number(!currencyValid) +
    Number(!budget.valid) +
    sharing.errors +
    retention.errors +
    Number(network?.invalid ?? false);

  return {
    uiTheme,
    currency,
    currencyValid,
    client,
    attribution,
    network,
    profiles,
    ...runtime,
    sharing,
    patch,
    unsaved,
    errors,
  };
}
