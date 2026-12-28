/**
 * The plugin manifest `.capybara-plugin/plugin.json` (package ecosystem spec §4.1).
 */
export {
  ConnectorTemplateFileSchema,
  PluginManifestSchema,
  parseConnectorTemplateFile,
  parsePluginManifest,
} from "./plugin-manifest/schemas.js";
export {
  appearanceIssues,
  type ConnectorTemplateFile,
  iconProblem,
  PLUGIN_ICON_KEY_RE,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MANIFEST_LIMITS,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginAgentRef,
  type PluginAutomationRef,
  type PluginConnectorTemplateRef,
  type PluginDependency,
  type PluginDescription,
  type PluginExtensionSection,
  type PluginManifest,
  type PluginSkillRef,
  pluginDescription,
  pluginIconPaths,
  type SuggestedAppearance,
} from "./plugin-manifest/types.js";
