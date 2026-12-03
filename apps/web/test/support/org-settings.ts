import { attributionDefaults } from "../../src/lib/admin";
import { AUTOMATION_SETTINGS_DEFAULTS } from "../../src/lib/automations";
import { COMPACTION_DEFAULTS } from "../../src/lib/compaction";
import type {
  OrgSettings,
  OrgSettingsDeployment,
  OrgSettingsResponse,
} from "../../src/lib/org-settings";

const RETENTION_OFF = { conversationDays: null, auditDays: null, usageDays: null };

export const ORG_SETTINGS: OrgSettingsResponse = {
  effectiveRetention: RETENTION_OFF,
  settings: {
    toolSearch: "on",
    locale: "en",
    platformTool: "on",
    automations: AUTOMATION_SETTINGS_DEFAULTS,
  },
  deployment: {
    retention: RETENTION_OFF,
    allowedProfiles: {
      value: ["request-approval", "approve-for-me", "full-access"],
      source: "default",
    },
    projectReach: { ceiling: "machine", source: { ceiling: "default" } },
    outsideSandbox: { permission: "allowed", source: "default" },
    deviceNetwork: {
      default: "open",
      ceiling: "open",
      sources: { default: "default", ceiling: "default" },
      allowHosts: [],
      orgHosts: "extend",
      off: false,
    },
    attribution: attributionDefaults("Capybara"),
    publicUrl: false,
    compaction: COMPACTION_DEFAULTS,
    promptCache: { longTtl: false },
    externalSharing: { value: "allow", source: "default" },
    shareMaxExpiryDays: 30,
    promptSuggestions: "on",
  },
  sandboxLimits: { cpu: 1, memoryMb: 2048, source: "deployment" },
  effectiveNetwork: { mode: "open", hosts: [] },
};

/** Build a complete kernel response with the fields a fixture specifies overridden. */
export function orgSettingsReply({
  settings,
  deployment,
  ...fields
}: Omit<Partial<OrgSettingsResponse>, "settings" | "deployment"> & {
  settings?: Partial<OrgSettings>;
  deployment?: Partial<OrgSettingsDeployment>;
} = {}): OrgSettingsResponse {
  return {
    ...ORG_SETTINGS,
    ...fields,
    settings: { ...ORG_SETTINGS.settings, ...settings },
    deployment: { ...ORG_SETTINGS.deployment, ...deployment },
  };
}
