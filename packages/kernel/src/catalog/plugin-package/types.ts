import {
  type AgentTemplate,
  type AutomationTemplate,
  CONNECTOR_TEMPLATE_LIMITS,
  type ConnectorTemplateFile,
  type ParsedTheme,
  type PluginManifest,
} from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import type { PackageTgzLimits } from "../../packages/tgz.js";

/**
 * Codes of {@link PluginPackageError}: `theme.invalid` / `theme.unreadable` when the package's only
 * problems are in its themes (themes spec §5: a failing theme refuses the whole plugin);
 * `client.undeclared` for an `extension.client` section whose manifest lacks
 * `permissions.client: true` (client extensions spec §5.4: client code is always reviewed).
 */
export type PluginPackageErrorCode =
  | "catalog.invalid_manifest"
  | "theme.invalid"
  | "theme.unreadable"
  | "client.undeclared";

/** The problems of one theme of a refused plugin (English; `unreadable:` lines for readability). */
export interface PluginThemeProblem {
  /** The theme id (the file's base name). */
  theme: string;
  problems: string[];
}

function formatPluginPackageErrorMessage(
  code: PluginPackageErrorCode,
  issues: string[],
  themes?: PluginThemeProblem[],
): string {
  if (code === "client.undeclared") return issues[0] ?? code;
  if (code === "theme.invalid" || code === "theme.unreadable") {
    const status = code === "theme.invalid" ? "is invalid" : "is not readable";
    return `Theme ${themes?.[0]?.theme ?? "?"} ${status}: ${issues[0] ?? "unknown problem"}`;
  }
  return `Invalid plugin package: ${issues[0] ?? "unknown problem"}`;
}

/** The plugin package is invalid; `issues` lists the problems (English, shown to the admin). */
export class PluginPackageError extends Error {
  readonly code: PluginPackageErrorCode;
  readonly issues: string[];
  /** The failing themes of a `theme.*` code. */
  readonly themes?: PluginThemeProblem[];
  constructor(code: PluginPackageErrorCode, issues: string[], themes?: PluginThemeProblem[]) {
    super(formatPluginPackageErrorMessage(code, issues, themes));
    this.name = "PluginPackageError";
    this.code = code;
    this.issues = issues;
    if (themes !== undefined) this.themes = themes;
  }
}

/** A skill of the plugin. `dir` is relative to the package root; `files` are relative to `dir`. */
export interface PluginPackageSkill {
  name: string;
  dir: string;
  files: string[];
}

/** A connector template of the plugin; `id` is the file's base name. */
export interface PluginPackageConnectorTemplate {
  id: string;
  /** Relative to the package root (no leading `./`). */
  path: string;
  file: ConnectorTemplateFile;
}

/** An agent template of the plugin (sub-agents spec §16.1). */
export interface PluginPackageAgentTemplate {
  /** The template name (frontmatter `name`); the roster type is `<plugin>:<name>`. */
  name: string;
  /** Relative to the package root (no leading `./`). */
  path: string;
  template: AgentTemplate;
}

/** An automation template of the plugin (plugin automation templates spec §4.1). */
export interface PluginPackageAutomationTemplate {
  name: string;
  /** Relative to the package root (no leading `./`). */
  path: string;
  template: AutomationTemplate;
  /** `automationTemplateHash` of the template. */
  hash: string;
}

/** A theme of the plugin (themes spec §4); `id` is the file's base name. */
export interface PluginPackageTheme {
  id: string;
  /** Relative to the package root (no leading `./`). */
  path: string;
  theme: ParsedTheme;
  /**
   * The theme's fonts, logo files (mark, favicon, illustration, app icons) and avatar files after
   * `validateThemeAssets` (the SVGs sanitized, the rest unchanged), keyed by their path relative
   * to the package root (no leading `./`).
   */
  assets: Map<string, Uint8Array>;
}

/** A validated plugin file tree. Paths are relative to the plugin root (no `package/`). */
export interface PluginContents {
  /** `{}` when a git plugin has no package.json. */
  packageJson: Record<string, unknown>;
  manifest: PluginManifest;
  files: Map<string, Uint8Array>;
  skills: PluginPackageSkill[];
  connectorTemplates: PluginPackageConnectorTemplate[];
  /** Agent templates (listed in plugin.json `agents`, else scanned from `agents/*.md`). */
  agentTemplates: PluginPackageAgentTemplate[];
  /** Themes (listed in plugin.json `themes`, else scanned from `themes/*.json`). */
  themes: PluginPackageTheme[];
  /** Automation templates (listed in plugin.json `automations`, else `automations/*.json`). */
  automationTemplates: PluginPackageAutomationTemplate[];
  /** `contentDigest` of `files` (the same for a tgz and a git tree of the same files). */
  contentDigest: string;
}

/** A read and validated plugin tgz. */
export interface PluginPackage extends PluginContents {
  /** Hex sha256 of the whole tgz. */
  sha256: string;
  /** tgz bytes. */
  size: number;
}

/** Options of `readPluginPackage`; `hostZodVersion` defaults to the kernel's zod. */
export interface ReadPluginPackageOptions extends PackageTgzLimits {
  hostSdkVersion: string;
  hostZodVersion?: string;
  /**
   * A marketplace archive: a tgz without `plugin.json` whose root has `skills/` is a skills-only
   * plugin with this name and publisher (package.json optional, like git), versioned by `version`
   * (the entry's) or else `archiveFallbackVersion` (spec §5.3).
   */
  fallback?: { name: string; version?: string; publisher: string };
}

/** Options of `readPluginFiles`. */
export interface ReadPluginFilesOptions {
  hostSdkVersion: string;
  /** Defaults to the kernel's zod. */
  hostZodVersion?: string;
  /**
   * tgz: true (`package.json` must be there and match the manifest). Git: false (spec §4.1: it is
   * needed only for npm); when it is absent nothing of it is checked.
   */
  requirePackageJson: boolean;
  /**
   * Without `plugin.json` and `requirePackageJson: false`, a tree with `skills/` is a skills-only
   * plugin with this name and version (Decision 3: the marketplace entry name, or the last segment
   * of the repo URL; the version per spec §5.3). Ignored when `plugin.json` exists.
   */
  fallbackName?: string;
  fallbackVersion?: string;
  /**
   * The publisher of that skills-only plugin: the marketplace manifest's `owner.name`, else the
   * repo owner (`<host>/<owner>`).
   */
  fallbackPublisher?: string;
  /**
   * false: skip the SKILL.md invocation key checks (a translated Claude Code plugin, whose source
   * SKILL.md files are kept as written; the translator reported the keys it ignores). Default true.
   */
  invocationKeys?: boolean;
}

/** Largest icon (plugin or connector template) in bytes. */
export const PLUGIN_ICON_MAX_BYTES = CONNECTOR_TEMPLATE_LIMITS.iconBytes;

export const decodeUtf8 = (data: Uint8Array): string | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
};

export const invalid = (issues: string[]): never => {
  throw new PluginPackageError("catalog.invalid_manifest", issues);
};

const UNREADABLE = "unreadable:";

/**
 * The refusal of a plugin whose only problems are in its themes: `theme.invalid` when any theme
 * has a problem other than readability (those themes listed), else `theme.unreadable` (every
 * failing theme listed with its failing pairs).
 */
export function pluginThemeError(problems: PluginThemeProblem[]): PluginPackageError {
  const invalidOnes = problems.filter((t) => t.problems.some((p) => !p.startsWith(UNREADABLE)));
  const code = invalidOnes.length > 0 ? "theme.invalid" : "theme.unreadable";
  const listed = invalidOnes.length > 0 ? invalidOnes : problems;
  return new PluginPackageError(
    code,
    listed.flatMap((t) => t.problems),
    listed,
  );
}

/**
 * The API error of a `theme.*` {@link PluginPackageError}: 400 `theme.invalid` with details
 * `[{ theme, errors }]`, or 400 `theme.unreadable` with details `[{ theme, issues }]`.
 */
export function themeApiError(e: PluginPackageError): ApiError {
  const code = e.code === "theme.unreadable" ? "theme.unreadable" : "theme.invalid";
  const key = code === "theme.invalid" ? "errors" : "issues";
  return new ApiError(
    code,
    e.message,
    (e.themes ?? []).map((t) => ({ theme: t.theme, [key]: t.problems })),
  );
}

export function assertDeclarativeUpload(manifest: PluginManifest): void {
  if (manifest.extension === undefined) return;
  throw new ApiError(
    "catalog.org_upload_code",
    "Remove the extension and its browser client code before uploading to an organization, or ask a super admin to import the package on the platform.",
  );
}
