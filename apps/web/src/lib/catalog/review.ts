import type { PackageWarning, SingleProviderBlock } from "../admin-extensions";
import type { PermissionGroup, PermissionItem } from "../extensions";
import type { PrivateEndpointReview, RevisionPermissionReview } from "../permission-review";
import type { TranslationReport } from "./translation";
import type { CatalogItem, LocalizedName, PluginSourceFormat, SourceDetail } from "./types";
import type { PlatformUpdatePreview } from "./updates";

/** The client code of an extension in an import review (kernel `PluginReviewClient`). */
export interface PluginReviewClient {
  files: { path: string; size: number }[];
  totalBytes: number;
  apiVersion: number;
}

/** The plugin's extension in an import review (kernel `PluginReviewExtension`). */
export interface PluginReviewExtension {
  name: string;
  version: string;
  sha256: string;
  /** install: not on the deployment; upgrade: another package is installed; keep: this one is. */
  action: "install" | "upgrade" | "keep";
  /** The import is below the deployed version: confirming keeps the deployed extension. */
  olderThanDeployed?: true;
  deployed: boolean;
  currentVersion: string | null;
  currentSha256: string | null;
  permissions: PermissionGroup[];
  added: string[];
  addedItems: PermissionItem[];
  removed: string[];
  warnings: PackageWarning[];
  reviewHash: string;
  sensitive: boolean;
  /**
   * The extension's client code (client extensions spec §5.4, §9.1): every file by its manifest
   * key with its size, entry first; absent without client code.
   */
  client?: PluginReviewClient;
  revision?: RevisionPermissionReview;
  /** The private endpoint aliases as the deployment configures them now (#1536; not hashed). */
  privateEndpoints?: PrivateEndpointReview;
}

/** One connector template in an import review (kernel `PluginReviewTemplate`). */
export interface PluginReviewTemplate {
  id: string;
  displayName: LocalizedName;
  /** The English or only text ("" without one); show it with `descriptionOf`. */
  description: string;
  /** The Chinese text of a `{ zh, en }` description; null: `description` serves both languages. */
  descriptionZh?: string | null;
  plugin: string;
  connector: string;
  endpoint: Record<string, unknown>;
  auth: Record<string, unknown>;
  editableEndpoint: string[];
  endpointChecked: boolean;
  /** The template's own icon from the package as a `data:` URL; null without one. */
  icon: string | null;
}

/** One connector an agent template needs (kernel `PluginReviewAgentConnector`). */
export type PluginReviewAgentConnector =
  | { template: string }
  | { needs: { label: string; endpoint: string; protocol: "mcp" | "openapi" } };

/** An agent template in the import review (kernel `PluginReviewAgentTemplate`). */
export interface PluginReviewAgentTemplate {
  name: string;
  path: string;
  description: string;
  instructions: string;
  model: "inherit" | "fast" | "standard" | "capable";
  /** The tool allowlist; absent = the dispatching agent's tools. */
  tools?: string[];
  disallowedTools?: string[];
  toolPolicies?: Record<string, "ask" | "deny">;
  effort?: string;
  maxSteps?: number;
  skills?: string[];
  /** The connectors it needs: a connector template id (`<id>` / `<plugin>:<id>`) or a described need. */
  connectors: PluginReviewAgentConnector[];
}

/**
 * npm provenance (kernel `ProvenanceResult`): what the registry's SLSA provenance says
 * the package was built from, or why it was not checked.
 */
export type Provenance =
  | {
      checked: true;
      repository: string;
      commit: string;
      workflow: string;
      buildType: string;
      evidenceDigest?: string;
    }
  | { checked: false; reason: string; reasonCode?: "official_pin_only" };

/** Where an import comes from (kernel `PluginImportSource`). */
export interface PluginImportSource {
  kind: "file" | "npm" | "marketplace" | "git" | "bootstrap";
  ref: string;
  integrity?: string;
  marketplaceId?: string;
  detail?: SourceDetail;
}

/** The one review of a plugin import (kernel `PluginReview`). */
export interface PluginReview {
  name: string;
  /** `claude-code`: translated from a Claude Code plugin (see `translation`). */
  format?: PluginSourceFormat;
  translation?: TranslationReport;
  /** Both manifests: `.capybara-plugin/plugin.json` was read, the Claude one ignored. */
  claudeManifestIgnored?: true;
  /** A Claude plugin's `repository`: display only, from the plugin, never verified. */
  repository?: string;
  /** The root LICENSE text. */
  licenseText?: string;
  /** The root LICENSE is too long (or not UTF-8) and is not stored. */
  licenseTruncated?: true;
  /** The version recorded (with `+git.<sha12>` / `+sha256.<12>` when the release has other content). */
  version: string;
  /** The plugin's own version when `version` got build metadata appended. */
  pluginVersion?: string;
  contentDigest: string;
  /** null for a git plugin without package.json. */
  packageName: string | null;
  publisher: string;
  /** The English description. */
  description: string;
  /** The Chinese description; null without one (absent in reviews staged before it existed). */
  descriptionZh?: string | null;
  displayName?: LocalizedName;
  license?: string;
  homepage?: string;
  extension?: PluginReviewExtension;
  skills: {
    name: string;
    description: string;
    body: string;
    path: string;
    files: number;
  }[];
  connectorTemplates: PluginReviewTemplate[];
  /** Agent templates (phase C; absent in reviews staged before it). */
  agentTemplates?: PluginReviewAgentTemplate[];
  /** Each dependency and the highest imported version satisfying its range (null: none yet). */
  dependencies: { name: string; range: string; resolved: string | null }[];
  source: PluginImportSource;
  provenance: Provenance;
  /** A git marketplace's repository differs from the attested one (a warning). */
  provenanceWarning?: "repository_mismatch";
  sensitive: boolean;
  reviewHash: string;
}

/** The marketplace's permission summary differs from the package (a warning only). */
export type PermissionsMismatch = { missing: string[]; extra: string[] } | null;

/** A prepared (staged) import: confirm it with `confirmPluginImport` within 24 hours. */
export interface PluginPrepared {
  stagingId: string;
  review: PluginReview;
  permissionsMismatch?: PermissionsMismatch;
}

/**
 * An org's prepared upload (kernel `OrgUploadReview`): the review and, for a new version of the
 * org's own plugin without an extension, the platform update it applies at once (ruling P3-12;
 * the review's `reviewHash` covers both).
 */
export interface OrgUploadReview {
  stagingId: string;
  review: PluginReview;
  update: PlatformUpdatePreview | null;
}

/** What an org's confirmed upload did (kernel `OrgUploadOutcome`). */
export type OrgUploadOutcome = "installed" | "updated";

/** What deleting an org's own plugin does (kernel `OwnedDeletePreview`, ruling P3-19). */
export interface OwnedDeletePreview {
  outcome: "removed" | "transferred";
  /** The other orgs using it (it is transferred to the platform). */
  orgs: { id: string; name: string }[];
  /** The org's agents that lose it. */
  agents: { id: string; name: string }[];
  previewHash: string;
}

/** Deploying the plugin's extension after confirm (kernel `ExtensionDeployResult`). */
export interface PluginDeployResult {
  name: string;
  action: "install" | "upgrade";
  version: string;
  sha256: string;
  /** `installed`: left disabled, see `singleProvider`. */
  result: "enabled" | "installed" | "failed";
  code?: string;
  message?: string;
  /**
   * Installed but left disabled (code `extension.single_provider_enabled`): another enabled
   * extension provides this single-provider extension point; disable it first, then enable this.
   */
  singleProvider?: SingleProviderBlock;
}

export interface PluginConfirmResult {
  item: CatalogItem;
  deploy: PluginDeployResult | null;
}

/** Whether a review has sensitive items (the plugin, its extension, or migration warnings). */
export const pluginReviewSensitive = (r: PluginReview): boolean =>
  r.sensitive ||
  r.extension?.sensitive === true ||
  (r.extension !== undefined && r.extension.warnings.length > 0);
