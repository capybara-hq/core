/**
 * What kind of object an audit event's `target` names, decided by its action (table pagination
 * spec §3.1): the kernel's `audit(…)` calls write the object's id as the target, and the action's
 * area says which table holds it. An action not listed has a target the log cannot name (a
 * request id, a conversation, a purpose, a host/repo): its label is null and it is never deleted.
 */
export type AuditTargetKind =
  | "account"
  | "org"
  | "catalog_item"
  | "plugin_install"
  | "extension"
  | "connector"
  | "agent"
  | "agent_template"
  | "automation"
  | "device"
  | "skill"
  | "channel"
  | "eval_set"
  | "service_token"
  | "marketplace";

/** Exact action names, checked before {@link PREFIXES}. */
const EXACT: Readonly<Record<string, AuditTargetKind>> = {
  "org.created": "org",
  "org.deleted": "org",
  "org.updated": "org",
  "org.settings_updated": "org",
  "org.security_updated": "org",
  "org.ownership_transferred": "account",
  "deployment.setup_completed": "account",
  "catalog.imported": "catalog_item",
  "catalog.scope_changed": "catalog_item",
  "catalog.shown_changed": "catalog_item",
  "catalog.shareable_changed": "catalog_item",
  "catalog.ownership_transferred": "catalog_item",
  "catalog.removed": "catalog_item",
  "plugin.platform_updated": "catalog_item",
  "plugin.platform_update_failed": "catalog_item",
  "plugin.scope_sync_failed": "catalog_item",
  "plugin.org_installed": "plugin_install",
  "plugin.org_uninstalled": "plugin_install",
  "plugin.org_install_failed": "plugin_install",
  "login_sources.updated": "extension",
  "tool_grant.revoked": "agent",
  "subagent.refused": "agent",
  "automation.created": "automation",
  "automation.deleted": "automation",
  "automation.grants_changed": "automation",
  "automation.paused": "automation",
  "automation.resumed": "automation",
  "automation.run_now": "automation",
  "automation.updated": "automation",
  "browser.view": "device",
  "browser.view_closed": "device",
  "permission.crossing_auto_granted": "device",
  "skill.created": "skill",
  "skill.deleted": "skill",
  "skill.shared": "skill",
  "skill.share_requested": "skill",
  "skill.version_created": "skill",
  "skill.version_reverted": "skill",
  "eval.set_created": "eval_set",
  "eval.set_updated": "eval_set",
  "eval.set_deleted": "eval_set",
  "eval.case_added": "eval_set",
  "eval.case_removed": "eval_set",
};

/** Action prefixes whose every action targets one kind (the first match wins). */
const PREFIXES: readonly (readonly [string, AuditTargetKind])[] = [
  ["account.", "account"],
  ["identity.", "account"],
  ["org.member.", "account"],
  ["org.service_token.", "service_token"],
  ["org.plugin_config.", "extension"],
  ["org.directory.", "extension"],
  ["extension.", "extension"],
  ["connector.", "connector"],
  ["agent.", "agent"],
  ["agent_template.", "agent_template"],
  ["device.", "device"],
  ["channel.", "channel"],
  ["marketplace.", "marketplace"],
];

/** The kind of object `action`'s target names, or null when the log cannot name it. */
export function auditTargetKind(action: string): AuditTargetKind | null {
  const exact = EXACT[action];
  if (exact !== undefined) return exact;
  for (const [prefix, kind] of PREFIXES) if (action.startsWith(prefix)) return kind;
  return null;
}

/**
 * The action conditions of one kind, for SQL: its exact names and its prefixes (the inverse of
 * {@link auditTargetKind}, used to match `q` against names of that kind).
 */
export function auditKindActions(kind: AuditTargetKind): { exact: string[]; prefixes: string[] } {
  return {
    exact: Object.entries(EXACT)
      .filter(([, k]) => k === kind)
      .map(([a]) => a),
    prefixes: PREFIXES.filter(([, k]) => k === kind).map(([p]) => p),
  };
}
