import type {
  AgentTemplate,
  AgentTemplateTier,
  AutomationTemplate,
  LocalizedName,
  PluginManifest,
  ThemeScheme,
} from "@capybara-hq/plugin-sdk";
import type { TranslationReport } from "../../claude-code/report.js";
import type { PackageClientReview } from "../../extensions/package.js";
import type {
  PackageWarning,
  PermissionGroup,
  PermissionItem,
} from "../../extensions/permission-view.js";
import type { RevisionGrantOutcome, RevisionReview } from "../../extensions/revision-review.js";
import type { SingleProviderBlock } from "../../extensions/single-provider.js";
import type { PrivateEndpointReview } from "../../net/private-endpoints.js";
import type { ProvenanceResult } from "../../packages/provenance.js";
import type { CatalogItemView, SourceDetail } from "../catalog.service.js";
import type { PublisherEvidence } from "../provenance.js";

/** How long a staged import is kept. */
export const PLUGIN_STAGING_TTL_MS = 24 * 3600_000;
/** Staging rows cleaned per batch. */
export const CLEANUP_BATCH = 100;

/** Root license files, in the order they are looked for. */
export const LICENSE_FILES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE"] as const;
/** The largest license text stored (bytes); a longer one is omitted (`licenseTruncated`). */
export const LICENSE_TEXT_MAX_BYTES = 65536;

/** The provenance of every import that is not from npm. */
export const NOT_NPM: ReviewProvenance = {
  provenance: { checked: false, reason: "not an npm package" },
};

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The deployment state of the plugin's extension and what confirming does with it. */
export type ExtensionReviewAction = "install" | "upgrade" | "keep";

/** The plugin's extension in a review. */
export interface PluginReviewExtension {
  name: string;
  version: string;
  /** sha256 of the plugin tgz (the package store key). */
  sha256: string;
  /**
   * install: not on the deployment; upgrade: installed from another package whose version is not
   * above the import's, the import's package replaces it when confirmed; keep: this exact package is
   * installed, or the installed version is newer (`olderThanDeployed`): the confirm records the
   * version in the catalog only and never downgrades the deployment.
   */
  action: ExtensionReviewAction;
  /**
   * The import's version is below the one deployed: the review warns that confirming keeps the
   * deployed extension (action `keep`); absent otherwise.
   */
  olderThanDeployed?: true;
  /** Installed on the deployment (any version). */
  deployed: boolean;
  /** The installed version (null when not installed). */
  currentVersion: string | null;
  /** The installed package (null when not installed). */
  currentSha256: string | null;
  /** Permissions from the static manifest and migration SQL (no extension code runs). */
  permissions: PermissionGroup[];
  /** Permission keys added / removed against the install's approved revision (all added without a grant). */
  added: string[];
  addedItems: PermissionItem[];
  removed: string[];
  /** Review warnings of the migration SQL (sensitive). */
  warnings: PackageWarning[];
  /** The extension's own review digest (as when its package is uploaded alone). */
  reviewHash: string;
  /** Sensitive permissions or migration warnings. */
  sensitive: boolean;
  /**
   * The permission review of this exact revision (plan task 1.3a): the 1.2e display and its
   * `review:v1:` hash, the consent it needs and the realms to acknowledge (1.3d). Absent for a
   * bootstrap import (its grants are the bootstrap approval's, plan task 1.3c).
   */
  revision?: RevisionReview;
  /**
   * The extension's client code (client extensions spec §5.4, §9.1), for the client code group of
   * the review: every file of `extension.client` by its manifest key with its size, checked
   * against its integrity when the import was prepared. Absent without client code.
   */
  client?: PackageClientReview;
  /**
   * The private endpoint aliases (#1536): per alias the revision declares, the origin this
   * deployment configures for the plugin (null: not configured), and the aliases that list the
   * plugin without a matching declaration. The kernel refuses requests through those aliases.
   * This deployment configuration is recomputed on every read, outside the staged review hash.
   */
  privateEndpoints?: PrivateEndpointReview;
}

/** One connector template in a review. */
export interface PluginReviewTemplate {
  id: string;
  displayName: LocalizedName;
  /** The English text, or the one text of a plain-string description ("" without one). */
  description: string;
  /** The Chinese text of a `{ zh, en }` description; null: `description` serves both languages. */
  descriptionZh: string | null;
  plugin: string;
  connector: string;
  endpoint: Record<string, unknown>;
  auth: Record<string, unknown>;
  editableEndpoint: string[];
  /** The connector is loaded on this replica and the endpoint was checked against its schema. */
  endpointChecked: boolean;
  /**
   * The template's own icon from the package as a `data:` URL (svg or png, at most
   * 64 KiB), null without one. Nothing serves a staged package's files, so
   * the review carries it; display only, not part of `pluginReviewHash`.
   */
  icon: string | null;
}

/** One agent template in a review (sub-agents spec §16.2: its tool narrowing and model tier). */
export interface PluginReviewAgentTemplate {
  name: string;
  /** Relative to the plugin root. */
  path: string;
  description: string;
  /** The instructions (the body). */
  instructions: string;
  /** Default `inherit`. */
  model: AgentTemplateTier;
  tools?: string[];
  disallowedTools?: string[];
  toolPolicies?: Record<string, "ask" | "deny">;
  effort?: AgentTemplate["effort"];
  maxSteps?: number;
  skills?: string[];
  /**
   * The connectors the agent needs, from its definition: a connector template id (`<id>` or
   * `<plugin>:<id>`), or a described need with its label, endpoint and protocol; [] without any.
   */
  connectors: PluginReviewAgentConnector[];
}

/** One automation template in a review: the template as written and its hash. */
export interface PluginReviewAutomationTemplate {
  name: string;
  /** Relative to the plugin root. */
  path: string;
  template: AutomationTemplate;
  hash: string;
}

/** One connector an agent template needs, as its review shows it. */
export type PluginReviewAgentConnector =
  | { template: string }
  | { needs: { label: string; endpoint: string; protocol: "mcp" | "openapi" } };

/** One theme in a review (themes spec §6): what the super admin sees before confirming. */
export interface PluginReviewTheme {
  /** The theme id (the file's base name). */
  id: string;
  name: LocalizedName;
  /** The schemes it defines. */
  schemes: ThemeScheme[];
  /** Number of fonts. */
  fonts: number;
  /** It replaces the logo mark, the wordmark or the favicon. */
  logo: boolean;
}

/** The source of a staged import. */
export interface PluginImportSource {
  /**
   * `git`: read from a git commit (a git marketplace's entry, or a direct git import);
   * `bootstrap`: a package baked into the image, imported by the bootstrap step (its extension
   * package is kept in PG, since the object store may be one of the bootstrap plugins).
   */
  kind: "file" | "npm" | "marketplace" | "git" | "bootstrap";
  ref: string;
  integrity?: string;
  marketplaceId?: string;
  /** Where it came from (stored on the catalog version as `source_detail`). */
  detail?: SourceDetail;
}

/**
 * An org upload (spec §14, rulings P3-7, P3-8): the org that will own the plugin. Its admin is
 * authorized (`catalog.upload`) instead of the super admin, its staging is its own, and the new
 * item is owned by it with scope `named: [orgId]`.
 */
export interface ImportOwner {
  orgId: string;
}

/** The format a plugin was read from: a Capybara plugin, or a translated Claude Code plugin. */
export type PluginSourceFormat = "capybara" | "claude-code";

/** The one review of a plugin (the super admin sees every component before confirming). */
export interface PluginReview {
  name: string;
  /** `claude-code`: translated from a Claude Code plugin (no extension; see `translation`). */
  format: PluginSourceFormat;
  /** The translation report of a Claude Code plugin (spec §8.4). */
  translation?: TranslationReport;
  /** The tree has both manifests: `.capybara-plugin/plugin.json` was read, the Claude one ignored. */
  claudeManifestIgnored?: true;
  /**
   * `repository` of a Claude Code plugin's manifest (spec §8.2): display only, never checked or
   * fetched, not stored with the version.
   */
  repository?: string;
  /** The root LICENSE text (UTF-8, at most {@link LICENSE_TEXT_MAX_BYTES} bytes). */
  licenseText?: string;
  /** The root LICENSE is longer than {@link LICENSE_TEXT_MAX_BYTES} bytes (or not UTF-8) and is not stored. */
  licenseTruncated?: true;
  /**
   * The version recorded: the plugin's own (plugin.json, else the entry's, else the fallback of
   * spec §5.3), with `+git.<sha12>` / `+sha256.<12>` appended when that release is already imported
   * with other content (Decision 6).
   */
  version: string;
  /** The plugin's own version when `version` got build metadata appended. */
  pluginVersion?: string;
  /** The content digest of the plugin's files (Decision 5). */
  contentDigest: string;
  /** package.json `name`; null for a git plugin without package.json. */
  packageName: string | null;
  publisher: string;
  /** The plugin.json description's English text (a plain string description is English). */
  description: string;
  /** Its Chinese text (`description.zh`); null without one. */
  descriptionZh: string | null;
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
  /**
   * Agent templates (phase C). Absent in reviews staged before phase C (read as none); left out of
   * `pluginReviewHash` when empty, so their digests are unchanged.
   */
  agentTemplates?: PluginReviewAgentTemplate[];
  /**
   * Themes (themes spec §6). Absent without any; left out of `pluginReviewHash` when empty,
   * so the digests of plugins without themes are unchanged.
   */
  themes?: PluginReviewTheme[];
  /**
   * Automation templates (plugin automation templates spec §4.2). Absent without any; left out of
   * `pluginReviewHash` when empty, so other plugins' digests are unchanged.
   */
  automationTemplates?: PluginReviewAutomationTemplate[];
  /**
   * Each dependency with the highest imported catalog version satisfying its range (null when
   * nothing does yet: the import still completes, an org install is refused until it is imported).
   */
  dependencies: { name: string; range: string; resolved: string | null }[];
  source: PluginImportSource;
  /**
   * npm provenance names the build repository, commit and workflow. Official marketplace reviews
   * carry verified publisher proof in the source detail; other npm provenance is display only.
   */
  provenance: ProvenanceResult;
  /** A git marketplace's repository differs from the attested one (a warning, never a refusal). */
  provenanceWarning?: "repository_mismatch";
  /** The extension is sensitive. */
  sensitive: boolean;
  /** Digest of everything above that confirm depends on; sent back on confirm. */
  reviewHash: string;
}

/** The deploy result of the plugin's extension at confirm. */
export interface ExtensionDeployResult {
  name: string;
  action: "install" | "upgrade";
  version: string;
  /** The package to install (retry through the extension admin with it after a failure). */
  sha256: string;
  /**
   * enabled: installed and enabled; installed: installed, desired state left as it was (confirm
   * with `enable: false`, the bootstrap step's upgrades), or left disabled because a
   * single-provider extension point is taken (code / message / `singleProvider` say so); failed:
   * see code / message.
   */
  result: "enabled" | "installed" | "failed";
  code?: string;
  message?: string;
  /**
   * Installed but left disabled (result `installed`, code `extension.single_provider_enabled`, or
   * `extension.single_provider_required` when the holder is a required plugin): another enabled
   * extension provides a single-provider extension point this one provides (a new install, or an
   * upgrade whose new version newly provides it). The super admin disables that one, then enables
   * this one; a required holder cannot be replaced.
   */
  singleProvider?: SingleProviderBlock;
}

/** The result of confirming a staged plugin import. */
export interface PluginConfirmResult {
  item: CatalogItemView;
  /** This confirm created the item (a first import of the name), else it added a version. */
  created: boolean;
  /** null when there is nothing to deploy (no extension, or keep). */
  deploy: ExtensionDeployResult | null;
  /**
   * What the confirmation did with the revision grant; absent without an extension permission
   * review.
   */
  grant?: RevisionGrantOutcome;
}

/** What prepare checks besides the package itself (npm and marketplace imports). */
export interface PluginPrepareExpect {
  /** The npm package that was requested (package.json `name` must equal it). */
  packageName?: string;
  /**
   * Marketplace import: the entry the package must match (`marketplace.package_mismatch`) and its
   * permission summary (`permissions`, compared with the package's keys: a warning only).
   */
  marketplace?: {
    name: string;
    version: string | null;
    packageName?: string;
    permissions?: string[];
  };
}

/** The provenance shown with a review (fetched by the npm paths before prepare). */
export interface ReviewProvenance {
  provenance: ProvenanceResult;
  warning?: "repository_mismatch";
}

/** The classified publisher evidence of a revision (`classifyPublisherEvidence`) and its digest. */
export interface ReviewPublisher {
  evidence: PublisherEvidence;
  digest?: string | undefined;
}

/** What an org's staged upload targets (see `PluginImport.stagedTarget`). */
export interface StagedTarget {
  itemId: string;
  version: string;
  /** The review's own hash (an org's review of an update shows a combined one, P3-12). */
  reviewHash: string;
  /** The live item exists already (a new version), owned by the staging's org. */
  existing: boolean;
  /** The version is imported already (pre-flight F4). */
  retry: boolean;
  /** The target as the platform updater reads it (the staged manifest and files). */
  target: {
    version: string;
    manifest: PluginManifest;
    object_prefix: string | null;
    files: { path: string; size: number; sha256: string }[];
    extension_sha256: string | null;
  };
}
