import type { OrgReadiness } from "../../src/lib/agents";

export const OPTIONAL_PENDING = {
  members: false,
  sandbox: false,
  connectors: false,
  channels: false,
  skills: false,
  connections: false,
  device: false,
};

export const READY: OrgReadiness = {
  modelProvider: "ready",
  orgFixableProviders: [],
  unusableProviders: [],
  agents: 1,
  optional: OPTIONAL_PENDING,
  checklistDismissed: true,
};
export const NOT_READY: OrgReadiness = {
  modelProvider: "none",
  orgFixableProviders: [],
  unusableProviders: [],
  agents: 0,
  optional: OPTIONAL_PENDING,
  checklistDismissed: false,
};
/** No model yet, but the platform offers one an org admin can switch on here. */
export const ORG_FIXABLE: OrgReadiness = {
  modelProvider: "org_fixable",
  orgFixableProviders: [{ provider: "anthropic", reason: "not_enabled", needsOrgConfig: false }],
  unusableProviders: [],
  agents: 0,
  optional: OPTIONAL_PENDING,
  checklistDismissed: false,
};
export const PROVIDER_ONLY: OrgReadiness = {
  modelProvider: "ready",
  orgFixableProviders: [],
  unusableProviders: [],
  agents: 0,
  optional: OPTIONAL_PENDING,
  checklistDismissed: false,
};
