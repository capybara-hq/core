/** Report groups, in display order (kernel `TranslationGroup`). */
export const TRANSLATION_GROUPS = [
  "imported",
  "converted",
  "needsInput",
  "ignored",
  "warnings",
] as const;
export type TranslationGroup = (typeof TRANSLATION_GROUPS)[number];

/** What a report item is about (kernel `TranslationComponent`). */
export type TranslationComponent =
  | "plugin"
  | "skill"
  | "command"
  | "agent"
  | "hook"
  | "mcpServer"
  | "field"
  | "file";

/**
 * Every translation code (kernel `TranslationCode`) with the `detail` keys its localized message
 * names (`catalog.admin.review.translation.codes.<code>`). Other detail keys of an item are shown
 * as extra lines (see {@link translationExtras}).
 */
export const TRANSLATION_CODE_PLACEHOLDERS = {
  skill_imported: [],
  agent_imported: ["type", "model"],
  command_imported: [],
  mcp_template: ["template", "auth"],
  skill_root_relocated: ["to"],
  version_from_entry: ["version"],
  version_fallback: ["version"],
  publisher_from_marketplace: ["publisher"],
  dependency_mapped: ["version"],
  entry_components_merged: ["keys"],
  agent_model_mapped: ["from", "to"],
  agent_tools_inherited: [],
  skill_manual_only: [],
  skill_forked: ["agent"],
  mcp_header_variable: ["header", "variable"],
  mcp_url_variable: ["variable"],
  dependency_not_imported: ["version"],
  skill_manual_invocation: [],
  command_manual_invocation: [],
  skill_needs_subagents: [],
  agent_needs_subagents: [],
  command_invalid: [],
  agent_invalid: [],
  agent_field_ignored: ["keys"],
  hooks_not_run: [],
  hooks_module: [],
  mcp_unsupported_transport: ["transport"],
  mcp_invalid: [],
  skill_invalid: [],
  not_applicable: [],
  unknown_field: [],
  other_harness: [],
  skill_ignored_restrictions: ["keys"],
  skill_claude_variables: ["variables"],
  // stored reports from before skills default-on still carry it
  session_start_pin_hint: [],
  session_start_hook: [],
  mcp_auth_none: [],
  mcp_type_assumed: [],
  connector_not_loaded: ["connector"],
  agent_tools_unmapped: ["tools"],
  agent_tools_narrowed: ["tools"],
  agent_skills_truncated: ["skills"],
  skill_shell_injection: [],
  skill_agent_unknown: ["agent"],
  skill_invocation_key_ignored: ["keys"],
  skill_file_reference: ["files"],
} as const satisfies Record<string, readonly string[]>;
export type TranslationCode = keyof typeof TRANSLATION_CODE_PLACEHOLDERS;
export const TRANSLATION_CODES = Object.keys(TRANSLATION_CODE_PLACEHOLDERS) as TranslationCode[];

/**
 * Detail keys shown as extra lines with a localized label
 * (`catalog.admin.review.translation.detail.<key>`); any other key is shown as `key: value`.
 */
export const TRANSLATION_DETAIL_KEYS = [
  "problem",
  "reason",
  "handlers",
  "default",
  "marketplace",
  "more",
] as const;

/** One item of a translation report (kernel `TranslationItem`). */
export interface TranslationItem {
  group: TranslationGroup;
  component: TranslationComponent;
  name: string;
  path?: string;
  code: TranslationCode;
  detail?: Record<string, string | number>;
}

/** The translation report of a Claude Code plugin import (kernel `TranslationReport`). */
export interface TranslationReport {
  format: "claude-code";
  manifestPath: string | null;
  /** The plugin has a SessionStart hook (kept for stored reports; `session_start_hook` says it). */
  sessionStart: boolean;
  items: TranslationItem[];
}

/** The placeholder values of an item's message: its detail, "" for a missing placeholder. */
export function translationValues(item: TranslationItem): Record<string, string> {
  const keys: readonly string[] = TRANSLATION_CODE_PLACEHOLDERS[item.code] ?? [];
  return Object.fromEntries(keys.map((k) => [k, String(item.detail?.[k] ?? "")]));
}

/** The detail entries of an item its message does not name, in the item's key order. */
export function translationExtras(item: TranslationItem): [string, string][] {
  const named: readonly string[] = TRANSLATION_CODE_PLACEHOLDERS[item.code] ?? [];
  return Object.entries(item.detail ?? {})
    .filter(([k]) => !named.includes(k))
    .map(([k, v]) => [k, String(v)]);
}
