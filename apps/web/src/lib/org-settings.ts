import { apiFetch } from "./api";
import type { AutomationsSettings } from "./automations";
import type { CompactionSettings, CompactionSettingsPatch } from "./compaction";
import type { LoopSettings } from "./loop-detection";
import type { BudgetUsage, EffectiveBudget, OrgBudgets } from "./model-budgets";
import type { PermissionProfile } from "./permissions";
import type { OrgRetention } from "./retention";
import type { UiArrangementEntry } from "./ui";

/** A device sandbox network: the open public internet (private networks blocked) or an allowlist. */
export type DeviceNetworkMode = "open" | "allowlist";

/** An omitted list follows the platform. An empty list denies public access. */
export interface DeviceNetworkSetting {
  hosts: string[];
}

export interface OrgEffectiveNetwork {
  mode: DeviceNetworkMode;
  hosts: string[];
}

/** Where a platform device sandbox setting comes from (kernel `DeviceSandboxSource`). */
export type DeviceSandboxSource = "env" | "file" | "nacos" | "db" | "default";

/** Whether a startup config source makes a platform setting read-only in the console. */
export const lockedSource = (source: DeviceSandboxSource | undefined): boolean =>
  source === "env" || source === "file" || source === "nacos";

/** Startup configuration can lock the mode and hosts independently. */
export interface DevicesNetworkView extends OrgEffectiveNetwork {
  sources: { mode: DeviceSandboxSource; hosts: DeviceSandboxSource };
  locked: { mode: boolean; hosts: boolean };
}

/**
 * Members read organization settings and admins change them (`orgs/settings.controller.ts`).
 * - `toolSearch`: load tools on demand through the catalog and `ToolSearch` (default on).
 * - `locale`: the org's default language for IM messages (default en).
 * - `deviceNetwork`: optional public host restriction for devices without an owner.
 * - `platformTool`: the `Platform` builtin for the whole org (`on` / `read-only` / `off`, default on).
 */
export interface OrgSettings {
  retention?: Partial<OrgRetention>;
  modelBudgets?: OrgBudgets;
  memberRunConcurrency?: number;
  toolSearch: "on" | "off";
  locale: "zh" | "en";
  /** The org's device network; absent = follow the platform. */
  deviceNetwork?: DeviceNetworkSetting;
  /** The org's default device provider (an extension name); absent = follow the platform. */
  deviceDefaultProvider?: string;
  platformTool: "on" | "read-only" | "off";
  allowedProfiles?: PermissionProfile[];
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
  loopDetection?: Partial<LoopSettings>;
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
  deviceNetwork: DevicesNetworkView;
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
  loopDetection?: LoopSettings;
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
    | "allowedProfiles"
    | "deviceNetwork"
    | "deviceDefaultProvider"
    | "timeZone"
    | "theme"
    | "automations"
    | "compaction"
    | "loopDetection"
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
  loopDetection?: Partial<LoopSettings> | null;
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

/** Only send a restriction when it differs from the stored choice. */
export function deviceNetworkToSave(
  saved: DeviceNetworkSetting | undefined,
  text: string | undefined,
): DeviceNetworkSetting | undefined {
  if (text === undefined) return undefined;
  const hosts = parseHostList(text).sort();
  return saved &&
    hosts.length === saved.hosts.length &&
    hosts.every((host, i) => host === saved.hosts[i])
    ? undefined
    : { hosts };
}

/** Normalize and deduplicate host names before saving. */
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
