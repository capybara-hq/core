import { apiFetch } from "./api";
import type { AutomationsSettings } from "./automations";
import type { CompactionSettings, CompactionSettingsPatch } from "./compaction";
import type { BudgetUsage, EffectiveBudget, OrgBudgets } from "./model-budgets";
import type { DeviceProjectReach, PermissionProfile } from "./permissions";
import type { OrgRetention } from "./retention";
import type { UiArrangementEntry } from "./ui";

/** A device sandbox network: the open public internet (private networks blocked) or an allowlist. */
export type DeviceNetworkMode = "open" | "allowlist";

/**
 * The org's stored device network (approval-only profiles design, "Settings model"; kernel
 * `DeviceNetworkSettingSchema`), for local and cloud devices alike; every field optional (absent
 * follows the platform):
 * - `default`: the network a device gets when its owner chooses none;
 * - `ceiling`: the widest network a device of the org may choose (never above the platform's; a
 *   default never above the ceiling);
 * - `base`: `platform` (absent: the platform's `sandbox.limits.allowHosts` minus `excludedHosts`)
 *   or `none` (only `extraHosts`);
 * - `extraHosts`: hosts the org adds; `excludedHosts`: platform entries the org drops (base
 *   platform only; may name entries the platform dropped since).
 */
export interface DeviceNetworkSetting {
  default?: DeviceNetworkMode;
  ceiling?: DeviceNetworkMode;
  base?: "platform" | "none";
  extraHosts?: string[];
  excludedHosts?: string[];
}

/**
 * The org's effective allowlist network (kernel `OrgEffectiveNetwork`): `allowlist` when the kill
 * switch, the platform host ceiling or the org's own default or ceiling says so, and the hosts
 * (platform list with the org's delta applied; empty under the kill switch).
 */
export interface OrgEffectiveNetwork {
  mode: DeviceNetworkMode;
  hosts: string[];
}

/** Where a platform device sandbox setting comes from (kernel `DeviceSandboxSource`). */
export type DeviceSandboxSource = "env" | "file" | "nacos" | "db" | "default";

/** Whether a startup config source makes a platform setting read-only in the console. */
export const lockedSource = (source: DeviceSandboxSource | undefined): boolean =>
  source === "env" || source === "file" || source === "nacos";

/** The platform's outside-sandbox ceiling in effect (kernel `DevicesOutsideSandboxView`). */
export interface DevicesOutsideSandboxView {
  /** `allowed`: a call may be granted running outside the sandbox where the org and owner allow it. */
  permission: "allowed" | "off";
  /** `env` / `file` / `nacos` are the startup config (read-only); `db` the admin console; `default`. */
  source: DeviceSandboxSource;
}

/** The platform's device network in effect (kernel `DevicesNetworkView`): the default within the ceiling. */
export interface DevicesNetworkView {
  default: DeviceNetworkMode;
  ceiling: DeviceNetworkMode;
  sources: { default: DeviceSandboxSource; ceiling: DeviceSandboxSource };
}

/** The narrower of two networks (`allowlist` is narrower than `open`). */
export const narrowerNetwork = (a: DeviceNetworkMode, b: DeviceNetworkMode): DeviceNetworkMode =>
  a === "allowlist" || b === "allowlist" ? "allowlist" : "open";

/**
 * Members read organization settings and admins change them (`orgs/settings.controller.ts`).
 * - `toolSearch`: load tools on demand through the catalog and `ToolSearch` (default on).
 * - `locale`: the org's default language for IM messages (default en).
 * - `outsideSandbox`: whether a call on the org's devices may be granted running outside the
 *   sandbox; absent follows the platform;
 * - `deviceNetwork`: the org's device network (default, ceiling and hosts as a delta over the
 *   platform's list); absent follows the platform;
 * - `platformTool`: the `Platform` builtin for the whole org (`on` / `read-only` / `off`, default on).
 */
export interface OrgSettings {
  retention?: Partial<OrgRetention>;
  modelBudgets?: OrgBudgets;
  memberRunConcurrency?: number;
  toolSearch: "on" | "off";
  locale: "zh" | "en";
  /** The org's outside-sandbox ceiling; absent = follow the platform. */
  outsideSandbox?: "allowed" | "off";
  /** The org's device network; absent = follow the platform. */
  deviceNetwork?: DeviceNetworkSetting;
  /** The org's default device provider (an extension name); absent = follow the platform. */
  deviceDefaultProvider?: string;
  platformTool: "on" | "read-only" | "off";
  allowedProfiles?: PermissionProfile[];
  projectReach?: DeviceProjectReach;
  /** The org's default time zone (IANA) for senders without one of their own; absent = UTC. */
  timeZone?: string;
  /**
   * The org's default theme (null: follow the platform) and whether members may pick their own
   * (themes spec §7); absent: follow the platform, allowed.
   */
  theme?: OrgThemeSetting;
  /** Automations (automations spec §9). */
  automations: AutomationsSettings;
  /**
   * The organization's conversation compaction overrides (context compaction spec §4.8); absent
   * follows the platform.
   */
  compaction?: CompactionSettingsPatch;
  /** The org's prompt cache override (idle compaction spec §6.4); absent follows the platform. */
  promptCache?: { longTtl?: boolean };
  /**
   * Whether members may share conversation files with anyone who has the link (file sharing spec
   * §8); absent = off. Turning it on needs the platform to allow it.
   */
  externalSharing?: "on" | "off";
  /**
   * Prompt suggestions after a completed run (prompt suggestions spec §6); absent = on (following
   * the platform). The org cannot turn on what the platform turned off.
   */
  promptSuggestions?: "on" | "off";
  /**
   * Whether members may connect channels to agents they own (workspace nav spec §4.1); absent =
   * on. An API token or the Platform tool may only turn it off.
   */
  channelsMemberConnect?: "on" | "off";
  /** Where the org's plugin pages sit in the navigation; absent = follow the suggestions. */
  navigation?: NavigationSetting;
}

/**
 * Where the org's plugin pages sit in the navigation (plugin full pages spec §9): per contribution
 * key `<plugin>/<id>` the section an org admin chose, at most 3 `primary`. A page with no entry
 * follows its contribution's `nav` suggestion (default `more`).
 */
export interface NavigationSetting {
  pluginPages: { contribution: string; section: "primary" | "more" }[];
}

/** The most plugin pages in the primary navigation. */
export const NAV_PRIMARY_MAX = 3;

/** The org level of the themes (`orgs.settings.theme`). */
export interface OrgThemeSetting {
  id: string | null;
  personal: "allowed" | "locked";
}

/** The deployment defaults the settings page shows for "follow the platform". */
export interface OrgSettingsDeployment {
  retention: OrgRetention;
  memberRunConcurrency?: number;
  allowedProfiles?: { value: PermissionProfile[]; source: DeviceSandboxSource };
  projectReach?: { ceiling: DeviceProjectReach; source: { ceiling: DeviceSandboxSource } };
  /** The platform's outside-sandbox ceiling and where it comes from. */
  outsideSandbox: DevicesOutsideSandboxView;
  /**
   * The platform's device network: its default and ceiling with their sources, its allowlist
   * (what an org's delta applies to), whether orgs may go beyond it (`orgHosts`,
   * `sandbox.limits.orgHosts`: `within` keeps the hosts within the list) and the kill switch
   * (`off`: `sandbox.limits.egress` is `none`).
   */
  deviceNetwork: DevicesNetworkView & {
    allowHosts: string[];
    orgHosts: "extend" | "within";
    off: boolean;
  };
  /**
   * The platform's effective attribution defaults for agent-created commits and pull requests
   * (spec 2026-11-14-agent-attribution).
   */
  attribution: { commit: string; pr: string; sessionUrl: boolean };
  /**
   * Whether the deployment set `http.publicUrl`. Without it no conversation link is added to a pull
   * request, so the agent page can say why the link setting has no effect.
   */
  publicUrl: boolean;
  /** The platform's conversation compaction settings. */
  compaction: CompactionSettings;
  /** The platform's prompt cache settings. */
  promptCache?: { longTtl: boolean };
  /** The platform's external sharing switch (`deny`: the org cannot turn it on) and its source. */
  externalSharing?: {
    value: "allow" | "deny";
    source: "env" | "file" | "nacos" | "db" | "default";
  };
  /** The longest expiry a share may take, in days. */
  shareMaxExpiryDays?: number;
  /** The platform's prompt suggestion switch (`off`: the org's switch is off and locked). */
  promptSuggestions?: "on" | "off";
}

/** Effective sandbox resources, read-only outside deployment settings. */
export interface OrgSandboxLimits {
  cpu: number;
  memoryMb: number;
  source: "deployment" | "override";
}

export interface OrgSettingsResponse {
  effectiveRetention: OrgRetention;
  modelBudgetUsage?: BudgetUsage;
  effectiveModelBudgets?: {
    org: EffectiveBudget;
    member: EffectiveBudget;
  };
  settings: OrgSettings;
  deployment: OrgSettingsDeployment;
  sandboxLimits: OrgSandboxLimits;
  /** The org's ready file library blobs, returned by GET for org admins. */
  fileLibraryBytes?: number;
  effectiveNetwork: OrgEffectiveNetwork;
}

/** The PATCH body: `deviceNetwork: null` follows the platform again. */
export type OrgSettingsPatch = Partial<
  Omit<
    OrgSettings,
    | "modelBudgets"
    | "memberRunConcurrency"
    | "outsideSandbox"
    | "allowedProfiles"
    | "projectReach"
    | "deviceNetwork"
    | "deviceDefaultProvider"
    | "timeZone"
    | "theme"
    | "automations"
    | "compaction"
    | "promptCache"
    | "promptSuggestions"
    | "channelsMemberConnect"
    | "navigation"
  >
> & {
  confirmRetentionShortening?: true;
  modelBudgets?: OrgBudgets | null;
  memberRunConcurrency?: number | null;
  /** Replaces the stored value whole; null clears it (every page follows its suggestion). */
  navigation?: NavigationSetting | null;
  /** The automation fields to change; the rest keep their value. */
  automations?: Partial<AutomationsSettings>;
  /** null clears the theme setting (follow the platform, allowed). */
  theme?: OrgThemeSetting | null;
  /** null clears it (follow the platform). */
  outsideSandbox?: "allowed" | "off" | null;
  /** Replaces the stored value whole (send it with the edited fields); null follows the platform. */
  deviceNetwork?: DeviceNetworkSetting | null;
  /** An extension name on in the org; null follows the platform. */
  deviceDefaultProvider?: string | null;
  /** null clears the default (UTC). */
  timeZone?: string | null;
  /** Per slot: the entry replaces the org's, null removes it (follow the platform). */
  uiArrangement?: Record<string, UiArrangementEntry | null>;
  /** The fields to override; null clears the whole override (follow the platform again). */
  compaction?: CompactionSettingsPatch | null;
  /** The field to override; null clears the override (follow the platform again). */
  promptCache?: { longTtl?: boolean } | null;
  /** null clears it (on again, following the platform). */
  promptSuggestions?: "on" | "off" | null;
  channelsMemberConnect?: "on" | "off" | null;
};

const path = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}/settings`;

export const getOrgSettings = (orgId: string) => apiFetch<OrgSettingsResponse>(path(orgId));

export const updateOrgSettings = (orgId: string, patch: OrgSettingsPatch) =>
  apiFetch<Omit<OrgSettingsResponse, "fileLibraryBytes" | "modelBudgetUsage">>(path(orgId), {
    method: "PATCH",
    body: JSON.stringify(patch),
  });

/**
 * The value to PATCH when the settings page saves the device network: the stored value whole with
 * the edited fields changed. `default` and `ceiling` stay the stored ones (absent stays absent)
 * unless `modes` gives them; `base` stays the stored one. With base platform the edited list
 * `edited` becomes `extraHosts = edited − platform` and `excludedHosts = (platform − edited) ∪
 * (stored exclusions − platform)` (an exclusion of an entry the platform dropped survives in case it
 * comes back); with base none `extraHosts = edited`. Empty lists are left out.
 */
export function deviceNetworkToSave(
  stored: DeviceNetworkSetting | undefined,
  platformHosts: readonly string[],
  edited: readonly string[],
  modes: { default?: DeviceNetworkMode; ceiling?: DeviceNetworkMode } = {},
): DeviceNetworkSetting {
  const value: DeviceNetworkSetting = {};
  const def = modes.default ?? stored?.default;
  const ceiling = modes.ceiling ?? stored?.ceiling;
  if (def !== undefined) value.default = def;
  if (ceiling !== undefined) value.ceiling = ceiling;
  if (stored?.base !== undefined) value.base = stored.base;
  if (stored?.base === "none") {
    if (edited.length > 0) value.extraHosts = [...edited];
    return value;
  }
  const platform = new Set(platformHosts);
  const kept = new Set(edited);
  // an extra the org stored is kept while the list holds it, even when the platform lists it too
  // now: the org keeps it when the platform drops it later
  const storedExtra = new Set(stored?.extraHosts ?? []);
  const extra = edited.filter((h) => !platform.has(h) || storedExtra.has(h));
  const excluded = [
    ...new Set([
      ...platformHosts.filter((h) => !kept.has(h)),
      ...(stored?.excludedHosts ?? []).filter((h) => !platform.has(h)),
    ]),
  ];
  if (extra.length > 0) value.extraHosts = extra;
  if (excluded.length > 0) value.excludedHosts = excluded;
  return value;
}

/** 主机清单文本（每行一个）→ 去空白、转小写、去空行、去重后的数组。 */
export function parseHostList(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((h) => h.trim().toLowerCase())
        .filter((h) => h !== ""),
    ),
  ];
}

/** 能否修改组织设置（`org.update`：管理员起；只用于界面，最终由内核判定）。 */
export function canUpdateOrg(me: {
  currentOrgId: string | null;
  memberships: { orgId: string; role: string }[];
}): boolean {
  const role = me.memberships.find((m) => m.orgId === me.currentOrgId)?.role;
  return role === "admin" || role === "owner";
}

/**
 * Whether `me` may change an agent: its owner (members up: `agents.create`) or an org admin (R3).
 * The kernel stays the authority on every save.
 */
export function canEditAgent(
  me: {
    account: { id: string };
    currentOrgId: string | null;
    memberships: { orgId: string; role: string }[];
  },
  agent: { ownerAccountId: string },
): boolean {
  const role = me.memberships.find((m) => m.orgId === me.currentOrgId)?.role;
  if (role !== "member" && role !== "admin" && role !== "owner") return false;
  return agent.ownerAccountId === me.account.id || canUpdateOrg(me);
}

/** Whether members of an org with these settings may connect channels (absent = on). */
export const membersConnectChannels = (s: Pick<OrgSettings, "channelsMemberConnect"> | undefined) =>
  s?.channelsMemberConnect !== "off";
