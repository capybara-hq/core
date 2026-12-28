import { AGENT_TEMPLATE_LIMITS } from "../agent-template.js";
import { AUTOMATION_TEMPLATE_LIMITS } from "../automation-template.js";
import type { PluginClientSection } from "../client-section.js";
import type { JsonSchema } from "../config-ui.js";
import {
  CATALOG_ITEM_NAME_RE,
  CONNECTOR_TEMPLATE_LIMITS,
  type ConnectorTemplateSpec,
  type LocalizedName,
  type StaticExtensionManifest,
} from "../plugin-package.js";
import type { PluginSetupGuide } from "../setup-guide.js";
import { type PluginThemeRef, THEME_LIMITS } from "../theme.js";

/** Path of the manifest inside the plugin root (and under `package/` in a tgz). */
export const PLUGIN_MANIFEST_FILE = ".capybara-plugin/plugin.json";

/** Manifest format version. */
export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1;

/** Limits of the plugin manifest. */
export const PLUGIN_MANIFEST_LIMITS = {
  /** Characters of the `plugin.json` text (larger text is not parsed). */
  manifestChars: 256 * 1024,
  dependencies: 20,
  skills: 50,
  connectorTemplates: 20,
  /** Agent templates ({@link AGENT_TEMPLATE_LIMITS}`.perPlugin`). */
  agents: AGENT_TEMPLATE_LIMITS.perPlugin,
  /** Themes ({@link THEME_LIMITS}`.perPlugin`). */
  themes: THEME_LIMITS.perPlugin,
  /** Automation templates ({@link AUTOMATION_TEMPLATE_LIMITS}`.perPlugin`). */
  automations: AUTOMATION_TEMPLATE_LIMITS.perPlugin,
  descriptionChars: 1024,
  publisherChars: 100,
  displayNameChars: 100,
  pathChars: 512,
  icons: 32,
  /** Entries of `suggestedAppearance.replacements`. */
  appearanceReplacements: 8,
} as const;

/** A plugin this one depends on: a plugin name and a semver range. */
export interface PluginDependency {
  /** Catalog item name (`^[a-z0-9][a-z0-9-]{0,63}$`). */
  name: string;
  /** semver range. */
  version: string;
}

/** A skill of the plugin: a `./…` directory holding SKILL.md. */
export interface PluginSkillRef {
  path: string;
}

/** A connector template of the plugin: a `./…/<id>.json` file ({@link ConnectorTemplateFile}). */
export interface PluginConnectorTemplateRef {
  path: string;
}

/** An agent template of the plugin: a `./…/<name>.md` file (see `parseAgentTemplate`). */
/** An automation template file of the plugin. */
export interface PluginAutomationRef {
  /** `./automations/<name>.json`. */
  path: string;
}

export interface PluginAgentRef {
  path: string;
}

/** The plugin's extension, written by the packer. */
export interface PluginExtensionSection {
  /** `./dist/index.mjs`. */
  entry: string;
  /** The static extension manifest (checked against the module's at load: `manifest_mismatch`). */
  manifest: StaticExtensionManifest;
  /** `./migrations`. */
  migrations?: string;
  /** `./ui`. */
  ui?: string;
  /**
   * The config JSON Schemas (`configJsonSchema`, with `x-ui` hints), written by the packer so an
   * extension not loaded on a replica still gets its form; each ≤
   * {@link CONFIG_UI_LIMITS}`.configSchemaBytes`. Not part of the `manifest_mismatch` comparison.
   */
  configSchemas?: { deployment?: JsonSchema; channel?: JsonSchema };
  /** Browser code, styles and assets (needs `permissions.client: true`); see {@link PluginClientSection}. */
  client?: PluginClientSection;
}

/**
 * How the plugin suggests it should look when chosen (client extensions spec §6.5). Nothing applies
 * on install; an admin applies it in one confirmed step.
 */
export interface SuggestedAppearance {
  /** A theme id (file base name) of this plugin. */
  theme?: string;
  /** Replaceable slot id → a `component` contribution id of this plugin's extension in that slot. */
  replacements?: Record<string, string>;
}

/**
 * A plugin's description: a string (English) or `{ en, zh? }`, each ≤ 1024 characters. Read it
 * through {@link pluginDescription}.
 */
export type PluginDescription = string | { en: string; zh?: string };

/** A plugin description as `{ en, zh? }` (a plain string is the English text). */
export function pluginDescription(d: PluginDescription): { en: string; zh?: string } {
  return typeof d === "string" ? { en: d } : { en: d.en, ...(d.zh !== undefined && { zh: d.zh }) };
}

/** `.capybara-plugin/plugin.json`. */
export interface PluginManifest {
  $schema?: string;
  schemaVersion: 1;
  /** Catalog item name; with an extension also an extension name, equal to `extension.manifest.name`. */
  name: string;
  /** Exact semver version. */
  version: string;
  publisher: string;
  /** A string (English) or `{ en, zh? }`, each ≤ 1024 characters; see {@link pluginDescription}. */
  description: PluginDescription;
  displayName?: LocalizedName;
  /** `./…` .svg / .png inside the plugin. */
  icon?: string;
  /** Named display files, used by conversation targets and client avatars. */
  icons?: Record<string, string | { light: string; dark?: string }>;
  license?: string;
  /** https URL. */
  homepage?: string;
  /** No self-dependency, no duplicates. */
  dependencies?: PluginDependency[];
  /** Omitted = scan `skills/*\/SKILL.md`. */
  skills?: PluginSkillRef[];
  /** Omitted = scan `connectors/*.json`. */
  connectorTemplates?: PluginConnectorTemplateRef[];
  /** Agent templates; omitted = scan `agents/*.md`. */
  agents?: PluginAgentRef[];
  /** Themes; omitted = scan `themes/*.json`. */
  themes?: PluginThemeRef[];
  /** Automation templates; omitted = scan `automations/*.json`. */
  automations?: PluginAutomationRef[];
  /**
   * Setup guides (spec `2026-11-09-setup-guides-v2-design.md`): Markdown documents at
   * `guides/<id>.md` (+ `guides/<id>.zh.md`) the kernel renders for a place; see
   * {@link PluginSetupGuide}.
   */
  setupGuides?: PluginSetupGuide[];
  /** See {@link SuggestedAppearance}. */
  suggestedAppearance?: SuggestedAppearance;
  /** Standalone styles and assets, without a server or browser entry. */
  client?: PluginClientSection;
  extension?: PluginExtensionSection;
}

/** A connector template file `connectors/<id>.json`; the template id is the file's base name. */
export interface ConnectorTemplateFile {
  displayName: LocalizedName;
  /**
   * A string (shown in both languages) or `{ zh, en }`; each text ≤
   * {@link CONNECTOR_TEMPLATE_LIMITS}`.descriptionChars` characters.
   */
  description?: string | LocalizedName;
  /** Safe path relative to the plugin root (an optional leading `./`), .svg / .png. */
  icon?: string;
  /**
   * `false`: the template starts switched off in every org, even where its plugin is on, until an
   * org admin switches it on (it then needs no org input while off). Default `true`: on wherever
   * its plugin is. Ignored for a builtin plugin.
   */
  defaultEnabled?: boolean;
  /** Validated by {@link validateConnectorTemplate}. */
  template: ConnectorTemplateSpec;
}

/** Keys of the plugin's own named display files. */
export const PLUGIN_ICON_KEY_RE = CATALOG_ITEM_NAME_RE;

/** Named icon paths as declared, including their leading ./ and both schemes. */
export function pluginIconPaths(m: PluginManifest): string[] {
  return Object.values(m.icons ?? {}).flatMap((icon) => {
    if (typeof icon === "string") return [icon];
    return icon.dark ? [icon.light, icon.dark] : [icon.light];
  });
}

/** Shared display file checks for pack and import. SVG is never rendered here. */
export function iconProblem(path: string, data: Uint8Array): string | undefined {
  const max = CONNECTOR_TEMPLATE_LIMITS.iconBytes;
  if (data.byteLength > max) return `${path} is larger than ${max} bytes`;
  if (/\.png$/i.test(path)) {
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    return sig.every((b, i) => data[i] === b) ? undefined : `${path} is not a PNG image`;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return /<svg[\s>/]/i.test(text) ? undefined : `${path} is not an SVG document`;
  } catch {
    return `${path} is not a UTF-8 SVG document`;
  }
}

/**
 * The theme check of `suggestedAppearance` after the themes are known (the manifest may omit
 * `themes` and let the scan find them): shared by the packer and the kernel.
 */
export function appearanceIssues(manifest: PluginManifest, themeIds: readonly string[]): string[] {
  const theme = manifest.suggestedAppearance?.theme;
  if (theme === undefined || themeIds.includes(theme)) return [];
  return [`suggestedAppearance.theme names ${theme}, which is not a theme of the plugin`];
}

export const stripDot = (p: string) => p.replace(/^\.\//, "");
/** `connectors/crm.json` → `crm`. */
export const baseId = (p: string) => (p.split("/").pop() ?? "").replace(/\.json$/, "");
