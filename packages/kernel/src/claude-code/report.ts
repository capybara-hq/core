/**
 * The translation report of a Claude Code plugin import (package ecosystem spec §8.4): every
 * component, field or file the allowlist translation did not take over unchanged becomes one item
 * with a reason, in five groups. The report is part of the one import review and of its
 * `reviewHash`; the web mirrors these types in `apps/web/src/lib/catalog.ts`.
 */

/** Report groups, in display order. */
export type TranslationGroup = "imported" | "converted" | "needsInput" | "ignored" | "warnings";

/** What an item is about. */
export type TranslationComponent =
  | "plugin"
  | "skill"
  | "command"
  | "agent"
  | "hook"
  | "mcpServer"
  | "field"
  | "file";

/** Why an item is in its group (one localized message per code in the web). */
export type TranslationCode =
  // imported
  | "skill_imported"
  | "agent_imported"
  /** Phase D: a command became an ordinary skill (`.capybara-generated/commands/<name>/`). */
  | "command_imported"
  // converted
  | "mcp_template"
  | "skill_root_relocated"
  | "version_from_entry"
  | "version_fallback"
  | "publisher_from_marketplace"
  | "dependency_mapped"
  | "entry_components_merged"
  | "agent_model_mapped"
  /** `*` in an agent's `tools` (Claude's wildcard): the template inherits the parent's tools. */
  | "agent_tools_inherited"
  /** Phase D: `disable-model-invocation: true`: a person invokes it from the `/` menu only. */
  | "skill_manual_only"
  /** Phase D: `context: fork`: runs as a sub-agent (`detail.agent`) when a person invokes it. */
  | "skill_forked"
  // needsInput
  | "mcp_header_variable"
  | "mcp_url_variable"
  | "dependency_not_imported"
  // ignored
  /** Before phase D only (not imported); no longer emitted, kept for stored reports. */
  | "skill_manual_invocation"
  /** Before phase D only (not imported); no longer emitted, kept for stored reports. */
  | "command_manual_invocation"
  /** Before phase D only (not imported); no longer emitted, kept for stored reports. */
  | "skill_needs_subagents"
  /** Phase D: a command that cannot become a skill (`detail.problem`). */
  | "command_invalid"
  /** Phase B only (agents were not imported); no longer emitted, kept for stored reports. */
  | "agent_needs_subagents"
  | "agent_invalid"
  | "agent_field_ignored"
  | "hooks_not_run"
  | "hooks_module"
  | "mcp_unsupported_transport"
  | "mcp_invalid"
  | "skill_invalid"
  | "not_applicable"
  | "unknown_field"
  | "other_harness"
  // warnings
  | "skill_ignored_restrictions"
  | "skill_claude_variables"
  /**
   * The plugin runs a SessionStart hook (Capybara runs no hooks; its skills are in every agent's
   * catalog; skills default-on spec §8).
   */
  | "session_start_hook"
  /** Before skills default-on (the pinned suggestion); no longer emitted, kept for stored reports. */
  | "session_start_pin_hint"
  | "mcp_auth_none"
  | "mcp_type_assumed"
  | "connector_not_loaded"
  | "agent_tools_unmapped"
  /** A pattern in `disallowedTools` disallows its whole tool (narrower, never wider). */
  | "agent_tools_narrowed"
  | "agent_skills_truncated"
  /** Phase D: the body has `!`command`` / ```! shell injections, which stay text. */
  | "skill_shell_injection"
  /** Phase D: a forked skill's `agent` is neither built in nor an agent of the plugin. */
  | "skill_agent_unknown"
  /** Phase D: invocation keys (`detail.keys`) the strict checks refuse are left out (`detail.problem`). */
  | "skill_invocation_key_ignored"
  /** Phase D: the body has `@file` references (`detail.files`), which stay text. */
  | "skill_file_reference";

/** One report item. */
export interface TranslationItem {
  group: TranslationGroup;
  component: TranslationComponent;
  /** Skill / server / hook event / field name. */
  name: string;
  /** Path relative to the plugin root, when the item is a file or directory. */
  path?: string;
  code: TranslationCode;
  /** Values for the localized message (e.g. { keys: "allowed-tools, model" }, { transport: "sse" }). */
  detail?: Record<string, string | number>;
}

/** The report of one translated plugin. */
export interface TranslationReport {
  format: "claude-code";
  /** `.claude-plugin/plugin.json`, or null when the tree has none. */
  manifestPath: string | null;
  /** The plugin has a SessionStart hook (the report then has a `session_start_hook` item). */
  sessionStart: boolean;
  /** Items sorted by group order, then component, then name. At most {@link CLAUDE_REPORT_MAX_ITEMS} (then one "unknown_field" item named "…" with detail { more: n }). */
  items: TranslationItem[];
}

/** Most items a report keeps before the "{ more }" item. */
export const CLAUDE_REPORT_MAX_ITEMS = 500;

/** The group each code belongs to. */
export const TRANSLATION_CODE_GROUP: Readonly<Record<TranslationCode, TranslationGroup>> = {
  skill_imported: "imported",
  agent_imported: "imported",
  command_imported: "imported",
  mcp_template: "converted",
  skill_root_relocated: "converted",
  version_from_entry: "converted",
  version_fallback: "converted",
  publisher_from_marketplace: "converted",
  dependency_mapped: "converted",
  entry_components_merged: "converted",
  agent_model_mapped: "converted",
  agent_tools_inherited: "converted",
  skill_manual_only: "converted",
  skill_forked: "converted",
  mcp_header_variable: "needsInput",
  mcp_url_variable: "needsInput",
  dependency_not_imported: "needsInput",
  skill_manual_invocation: "ignored",
  command_manual_invocation: "ignored",
  skill_needs_subagents: "ignored",
  command_invalid: "ignored",
  agent_needs_subagents: "ignored",
  agent_invalid: "ignored",
  agent_field_ignored: "ignored",
  hooks_not_run: "ignored",
  hooks_module: "ignored",
  mcp_unsupported_transport: "ignored",
  mcp_invalid: "ignored",
  skill_invalid: "ignored",
  not_applicable: "ignored",
  unknown_field: "ignored",
  other_harness: "ignored",
  skill_ignored_restrictions: "warnings",
  skill_claude_variables: "warnings",
  session_start_hook: "warnings",
  session_start_pin_hint: "warnings",
  mcp_auth_none: "warnings",
  mcp_type_assumed: "warnings",
  connector_not_loaded: "warnings",
  agent_tools_unmapped: "warnings",
  agent_tools_narrowed: "warnings",
  agent_skills_truncated: "warnings",
  skill_shell_injection: "warnings",
  skill_agent_unknown: "warnings",
  skill_invocation_key_ignored: "warnings",
  skill_file_reference: "warnings",
};

const GROUP_ORDER: readonly TranslationGroup[] = [
  "imported",
  "converted",
  "needsInput",
  "ignored",
  "warnings",
];
const COMPONENT_ORDER: readonly TranslationComponent[] = [
  "plugin",
  "skill",
  "command",
  "agent",
  "hook",
  "mcpServer",
  "field",
  "file",
];

/**
 * Untrusted text made safe for terminals, logs and the web: C0, DEL and C1 control characters and
 * the bidirectional formatting characters (U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069)
 * become `?`.
 */
export const printable = (s: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are replaced
  s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?");

/**
 * Builds an item; the group follows from the code. The name, the path and every string detail
 * value pass through {@link printable}, so no route (a parser error, a template error, a file name)
 * can carry control or bidi characters into the report.
 */
export function item(
  code: TranslationCode,
  component: TranslationComponent,
  name: string,
  extra: { path?: string; detail?: Record<string, string | number> } = {},
): TranslationItem {
  const detail =
    extra.detail === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(extra.detail).map(([k, v]) => [
            k,
            typeof v === "string" ? printable(v) : v,
          ]),
        );
  return {
    group: TRANSLATION_CODE_GROUP[code],
    component,
    name: printable(name),
    ...(extra.path !== undefined && { path: printable(extra.path) }),
    code,
    ...(detail !== undefined && { detail }),
  };
}

function cmp(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * Sorts items by group order, component order, name, then path and code (code unit order, so the
 * order is stable across hosts), and caps them at {@link CLAUDE_REPORT_MAX_ITEMS}.
 */
export function sortItems(items: readonly TranslationItem[]): TranslationItem[] {
  const sorted = [...items].sort(
    (a, b) =>
      GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) ||
      COMPONENT_ORDER.indexOf(a.component) - COMPONENT_ORDER.indexOf(b.component) ||
      cmp(a.name, b.name) ||
      cmp(a.path ?? "", b.path ?? "") ||
      cmp(a.code, b.code),
  );
  if (sorted.length <= CLAUDE_REPORT_MAX_ITEMS) return sorted;
  const more = sorted.length - CLAUDE_REPORT_MAX_ITEMS;
  return [
    ...sorted.slice(0, CLAUDE_REPORT_MAX_ITEMS),
    item("unknown_field", "field", "…", { detail: { more } }),
  ];
}
