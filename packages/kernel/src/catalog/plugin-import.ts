import { createHash, randomUUID } from "node:crypto";
import {
  type AgentTemplate,
  type AgentTemplateTier,
  appearanceIssues,
  type ConnectorTemplateSpec,
  type LocalizedName,
  PLUGIN_MANIFEST_FILE,
  type PluginManifest,
  parseSkillMd,
  pluginDescription,
  SDK_VERSION,
  SKILL_ENTRY_FILE,
  type ThemeScheme,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { type ExpressionBuilder, sql } from "kysely";
import semver from "semver";
import { checkClientFiles } from "../client/client-files.js";
import { ConfiguredExtensionDbIdentity, type ExtensionDbIdentity } from "../db/extension-db.js";
import type { KernelDatabase, KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { refuseTokenGrantConfirmation } from "../extensions/ack-token.js";
import { ExtensionAdminOps, type InstallView } from "../extensions/admin-ops.js";
import { ExtensionAdmin } from "../extensions/admin-view.js";
import { writeSnapshot } from "../extensions/approvals.js";
import { ExtensionBlobs } from "../extensions/blobs.js";
import type { LoadedBootstrapManifest } from "../extensions/bootstrap-extra.js";
import { ExtensionDbLogins } from "../extensions/db-logins.js";
import { ExtensionInstalls } from "../extensions/installs.js";
import { PluginApproveLock, PluginInstallLock } from "../extensions/locks.js";
import { unrunMigrations } from "../extensions/migrate-lock.js";
import {
  type ExtensionPackage,
  ExtensionPackageError,
  type PackageClientReview,
  permissionSetOfPackage,
  readExtensionPackage,
  reviewPackageClient,
} from "../extensions/package.js";
import {
  diffPermissions,
  type PermissionSet,
  permissionKeys,
  WARNINGS_KEY_PREFIX,
} from "../extensions/permission-set.js";
import {
  reviewHash as extensionReviewHash,
  migrationWarnings,
  type PackageWarning,
  type PermissionGroup,
  type PermissionItem,
  permissionGroups,
  permissionKeyItems,
} from "../extensions/permission-view.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import type { ApprovalScope } from "../extensions/revision-grants.js";
import {
  assertReviewConfirmable,
  checkAcknowledgement,
  type FullAccessAcknowledgement,
  type RevisionGrantOutcome,
  type RevisionReview,
  RevisionReviews,
} from "../extensions/revision-review.js";
import type { SingleProviderBlock } from "../extensions/single-provider.js";
import { audit } from "../identity/audit.js";
import { assertCustomAllowed } from "../identity/settings.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { type PrivateEndpointReview, privateEndpointReview } from "../net/private-endpoints.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { ProvenanceResult } from "../packages/provenance.js";
import { sha512Hex } from "../packages/provenance.js";
import { packagePath, packPackageTgz } from "../packages/tgz.js";
import { checkSkillFiles, SkillArchiveError, type SkillPackageFile } from "../skills/package.js";
import { type PrefixedStorage, StorageService } from "../storage/storage.service.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { endpointCredentialIssues } from "../tools/endpoint.js";
import type {
  ActorOpts,
  CatalogItemView,
  PermissionsMismatch,
  SourceDetail,
} from "./catalog.service.js";
import { findConnectorIn } from "./catalog-content.js";
import { displayFilePaths, putDisplayFiles, sweepDisplayFiles } from "./catalog-files.js";
import {
  assertOrgsExist,
  assertPluginNameOwner,
  catalogObjectPrefix,
  itemConfirmations,
  itemScopeFacts,
  itemView,
  markVersionApplied,
  permissionsMismatch,
  precheckCatalogImport,
  putCatalogFiles,
  templateProblems,
  unappliedOwnVersion,
  writeCatalogVersion,
} from "./catalog-items.js";
import {
  CLAUDE_PLUGIN_FILE,
  type ClaudeEntryOverlay,
  claudeContentDigest,
} from "./claude/manifest.js";
import { CLAUDE_MCP_CONNECTOR } from "./claude/mcp.js";
import {
  item as reportItem,
  sortItems,
  type TranslationItem,
  type TranslationReport,
} from "./claude/report.js";
import { isClaudePluginTree, translateClaudePlugin } from "./claude/translate.js";
import { refreshCatalogDependencyEdges } from "./dependency-edges.js";
import { EFFECT_CANDIDATES_LOCK, oweEffectWork } from "./effect-work.js";
import { CatalogItemLock } from "./locks.js";
import { requireMarketplacePublisher } from "./marketplace-fetch.js";
import {
  assertNameFree,
  assertPackageFree,
  assertShareable,
  packageOwner,
  shareGate,
  usableBy,
} from "./ownership.js";
import { PlanStale, PlatformComponents, type PreparedSync } from "./platform-components.js";
import {
  assertDeclarativeUpload,
  type PluginContents,
  PluginPackageError,
  readPluginFiles,
  readPluginPackage,
  themeApiError,
} from "./plugin-package.js";
import type { PublisherEvidence } from "./provenance.js";
import { OFFICIAL_MARKETPLACE_ID, officialPublisherProofMode } from "./publisher-policy.js";
import { hasImportRequests, importRequestOrgs, resolveImportRequests } from "./request-rules.js";
import { assertNameNotReserved } from "./reserved-names.js";
import type { PluginScope } from "./scope.js";
import { addScopeOrg } from "./scope-orgs.js";
import { writeScope } from "./scope-writer.js";
import { templateDescriptionText } from "./template-description.js";
import { maxSatisfying, satisfiesRange } from "./versions.js";

/**
 * Platform import of a plugin (package ecosystem spec §4.3): one review for every plugin, whatever
 * it contains (an extension, skills, connector templates, dependencies), confirmed once.
 *
 * prepare: the tgz is always hostile input, and **nothing is written until every check passes**
 * (F-AD): `readPluginPackage` (plugin.json, package.json, listed / scanned skills and templates,
 * icons), the extension's module graph and migrations (`readExtensionPackage`), the extension's deployment state (config-declared names are
 * refused; name ownership; a downgrade to a version with unrun migrations is refused), each skill by
 * the skill package rules, each connector template against the connector loaded on this replica (or
 * statically when the connector is provided by the plugin's own extension or by a dependency), the
 * catalog name / version conflicts and the actor still a super admin. Dependencies are only
 * resolved against the imported catalog versions for the review (an unresolved one does not block
 * the import, spec §4.1); they are never fetched. Only then is the extension handed to
 * `ExtensionInstalls.ingest` (source `catalog`), the skill / template files written to object
 * storage, the display files (icons, setup guide files; `catalog-files.ts`) written to PG with a
 * staging row (24 hours), and `catalog.plugin_staged` audited. A display file inside a skill
 * directory or at a template's path goes to both places: each reader finds it where it looks.
 *
 * confirm: `reviewHash` must match the staging; in one transaction it deletes the staging row
 * (confirm works once), locks the extension name and recomputes its deployment state (installed /
 * upgraded / swapped after the review -> `plugin.review_stale`), writes the extension's permission
 * snapshot when it is installed or upgraded by this import (source web, audit
 * `extension.permissions_approved` carrying the plugin), and creates the item (with the scope the
 * admin chose, default `optional`) or adds the version (`manifest` = the normalized plugin.json,
 * `extension_sha256`, the files under the staging prefix); an item's first usable version also
 * gets its platform component rows there (their files copied before, keyed by content: a failure
 * leaves nothing a retry copies again; no job heals an item later). After the commit the plugin's
 * own extension is installed on the deployment and enabled (`ExtensionAdminOps.install` + `enable`;
 * each replica reconciles, no restart); a failure is returned, not thrown, and an upgrade that was
 * not installed gets its old snapshot back.
 *
 * Expired staging is cleaned by the maintenance job `app-staging-cleanup`
 * ({@link PluginImport.cleanupExpired}): it deletes the staging row and its object prefix, then the
 * display files (`catalog_files`) nothing lists any more; a stored extension package stays in the
 * content-addressed `extension_packages` (the same as importing the same tgz again; without an
 * install record referencing it it is never loaded).
 */

/** How long a staged import is kept. */
export const PLUGIN_STAGING_TTL_MS = 24 * 3600_000;
/** Staging rows cleaned per batch. */
const CLEANUP_BATCH = 100;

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
  /** Permission keys added / removed against the current snapshot (all added without one). */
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
   * The extension's client code (client extensions spec §5.4, §9.1), for the 客户端代码 group of
   * the review: every file of `extension.client` by its manifest key with its size, checked
   * against its integrity when the import was prepared. Absent without client code.
   */
  client?: PackageClientReview;
  /**
   * The private endpoint aliases (#1536): per alias the revision declares, the origin this
   * deployment configures for the plugin (null: not configured), and the aliases that list the
   * plugin without its declaring them (admitted in shadow mode only). Deployment config, not part
   * of the review: never in `reviewHash`, not stored with the staging, recomputed on every read.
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
   * the review carries it; display only, not part of {@link pluginReviewHash}.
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
   * package is kept in PG, since the object store may be one of the bootstrap plugins; the
   * permission snapshot is written with source `bootstrap`).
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

/** Root license files, in the order they are looked for. */
const LICENSE_FILES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE"] as const;
/** The largest license text stored (bytes); a longer one is omitted (`licenseTruncated`). */
export const LICENSE_TEXT_MAX_BYTES = 65536;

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
   * {@link pluginReviewHash} when empty, so their digests are unchanged.
   */
  agentTemplates?: PluginReviewAgentTemplate[];
  /**
   * Themes (themes spec §6). Absent without any; left out of {@link pluginReviewHash} when empty,
   * so the digests of plugins without themes are unchanged.
   */
  themes?: PluginReviewTheme[];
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
  /** e.g. `snapshot_not_restored: …` when an upgrade failed and the snapshot had changed since. */
  note?: string;
}

interface PluginConfirmInput {
  reviewHash: string;
  /**
   * Enable the extension after installing it (default true). false keeps the install record's
   * desired state (a new install stays disabled), for the bootstrap step's upgrades of a
   * plugin a super admin may have disabled.
   */
  enable?: boolean;
  /** The new item's scope (default `optional`). */
  scope?: PluginScope;
  /** The orgs of a `named` scope. */
  orgs?: string[];
  /** An org upload's new item: shared with other orgs by its owner (default false, P3-16). */
  shareable?: boolean;
  /** The per-realm full-access acknowledgement of the extension's review (plan task 1.3d). */
  fullAccessAcknowledgement?: FullAccessAcknowledgement | undefined;
  /**
   * Deploy the extension after the commit (default true). false (the platform's import and
   * update, `PlatformImportUpdate`) leaves the deployment to the platform update that follows,
   * which moves the extension with its own rollback; the approval written is returned in
   * `approval`.
   */
  deploy?: boolean;
  /**
   * A platform update of the item to this version follows the confirm (`PlatformImportUpdate`,
   * an org's own version applied at once by `OrgPluginUploads`): the update owes the item's
   * scope sync with its own commit, so this commit owes none. A sync owed here would run while
   * the update moves the extension, converge the orgs to the old version, and turn the
   * update's reviewed diff stale before its commit.
   */
  updateFollows?: boolean;
}

/** The result of {@link PluginImport.confirm}. */
export interface PluginConfirmResult {
  item: CatalogItemView;
  /** This confirm created the item (a first import of the name), else it added a version. */
  created: boolean;
  /** null when there is nothing to deploy (no extension, or keep). */
  deploy: ExtensionDeployResult | null;
  /**
   * What the confirmation did with the revision grant (shadow mode until plan task 1.5a: the
   * import completes either way); absent without an extension permission review.
   */
  grant?: RevisionGrantOutcome;
  /**
   * A confirm with `deploy: false` that approved the extension's permissions (its snapshot
   * written): what {@link PluginImport.restoreApproval} needs to put the previous approval back
   * when the step that was to deploy it fails. Never sent over HTTP (the route always deploys).
   */
  approval?: HeldApproval;
}

/** The approval a confirm without its deploy wrote (see {@link PluginConfirmResult.approval}). */
export interface HeldApproval {
  review: PluginReview;
  extension: PluginReviewExtension;
  previous: PreviousSnapshot | null;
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

/** The provenance of every import that is not from npm. */
const NOT_NPM: ReviewProvenance = { provenance: { checked: false, reason: "not an npm package" } };

/** The snapshot overwritten at confirm (restored when deploying an upgrade fails). */
export interface PreviousSnapshot {
  version: string;
  permissions: PermissionSet;
  approvedBy: string | null;
  approvedAt: Date;
  source: "auto" | "web" | "cli" | "bootstrap";
}

type ImportActorOpts = ActorOpts & { operator?: true };

/** What prepare stages for confirm (`plugin_import_staging.manifest`). */
interface StagedPlugin {
  itemId: string;
  operator?: true;
  packageName: string | null;
  version: string;
  contentDigest: string;
  size: number;
  /** The normalized plugin.json (skills and connector templates listed). */
  manifest: PluginManifest;
  /**
   * The keys of `manifest.suggestedAppearance.replacements` in plugin.json order, taken before the
   * staging's jsonb column loses it (absent without replacements).
   */
  appearanceOrder?: string[];
  files: { path: string; size: number; sha256: string }[];
  /** A marketplace import's permission summary differs from the package (shown with the review). */
  permissionsMismatch?: PermissionsMismatch;
  /** Written to the version at confirm (absent in rows staged before phase B: `capybara`). */
  sourceFormat?: PluginSourceFormat;
  translation?: TranslationReport;
  licenseText?: string;
  licenseTruncated?: true;
  /**
   * An org's own version already imported but not applied (pre-flight F4): the confirm writes no
   * version (the caller retries the update); no files are staged.
   */
  retry?: true;
}

/** What an org's staged upload targets (see {@link PluginImport.stagedTarget}). */
export interface StagedTarget {
  itemId: string;
  version: string;
  /** The review's own hash (an org's review of an update shows a combined one, P3-12). */
  reviewHash: string;
  /** The review has an extension. */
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () =>
  new ApiError(
    "plugin.staging_not_found",
    "This plugin import was not found or has expired (staged imports are kept for 24 hours); prepare it again",
  );
const invalid = (problems: string[]) =>
  new ApiError(
    "catalog.invalid_manifest",
    `Invalid plugin package: ${problems[0] ?? "unknown problem"}`,
    problems.slice(0, 50),
  );
const reviewStale = (review: { name: string; version: string }) =>
  new ApiError(
    "plugin.review_stale",
    `The review of plugin ${review.name} ${review.version} is out of date (it changed, or its extension on this deployment changed since it was prepared); review it again`,
  );
const mismatch = (what: string) =>
  new ApiError(
    "marketplace.package_mismatch",
    `The downloaded package does not match the marketplace entry: ${what}`,
  );

/**
 * The API error of a plugin package that cannot be read in a catalog path: undeclared client code
 * -> `client.undeclared`; a failing theme (themes spec §5) -> `theme.invalid` (details `[{ theme, errors }]`) or `theme.unreadable` (details
 * `[{ theme, issues }]`, the failing pairs); anything else -> `catalog.invalid_manifest` (issues as
 * details).
 */
export function catalogPackageError(e: PluginPackageError | ExtensionPackageError): ApiError {
  if (e.code === "client.undeclared") return new ApiError("client.undeclared", e.message);
  if (e.code === "theme.invalid" || e.code === "theme.unreadable") {
    return themeApiError(e as PluginPackageError);
  }
  return invalid(e.issues);
}

/** Runs a package read, mapping its errors with {@link catalogPackageError}. */
async function readingPackage<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof PluginPackageError || e instanceof ExtensionPackageError) {
      throw catalogPackageError(e);
    }
    throw e;
  }
}

const fileOf = (path: string, data: Uint8Array): SkillPackageFile => ({
  path,
  size: data.byteLength,
  sha256: createHash("sha256").update(data).digest("hex"),
  data,
});

/** The deployment state of the plugin's extension. */
type ExtensionState =
  | { kind: "installed"; version: string; sha256: string; packageName: string }
  | { kind: "absent" };

@Injectable()
export class PluginImport {
  /** Where plugin files go (the kernel's object storage; the CLI's own, see {@link useCliStorage}). */
  private files: PrefixedStorage;
  /**
   * false: this process loads no connectors (the CLI), so a template of an unknown connector gets
   * only the static endpoint checks and `endpointChecked: false`; the org install re-checks it
   * against the loaded connector.
   */
  private connectorsLoaded = true;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    /** The super admin lock (identity/super-admin.ts): joins the caller's transaction. */
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    /** The owner org's lock: an org upload re-checks its admin under it (ruling P3-7). */
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(PluginInstallLock) private readonly installLock: PluginInstallLock,
    @Inject(PluginApproveLock) private readonly approveLock: PluginApproveLock,
    @Inject(CatalogItemLock) private readonly itemLock: CatalogItemLock,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ConfiguredExtensionDbIdentity)
    private readonly extensionDbIdentity: ExtensionDbIdentity,
    @Inject(StorageService) storage: StorageService,
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    @Inject(ExtensionAdminOps) private readonly ops: ExtensionAdminOps,
    @Inject(ExtensionAdmin) private readonly admin: ExtensionAdmin,
    /** Reads a package from the package store (confirm recomputes the permission set). */
    @Inject(ExtensionBlobs) private readonly blobs: ExtensionBlobs,
    /** Config-declared names, loaded connectors and extension versions (the extension registry). */
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly xactLock: XactLock,
    /** The platform rows of a new item's components, written in the confirm's transaction. */
    @Inject(PlatformComponents) private readonly platform: PlatformComponents,
    /** The item's scope sync, owed by the confirm's commit when it deploys no extension. */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add" | "addMany">,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
    /** The permission review of the extension revision and its grant (plan task 1.3a). */
    @Inject(RevisionReviews) private readonly revisionReviews: RevisionReviews,
    /** An approval wants the extension's login active (split mode). */
    @Inject(ExtensionDbLogins) private readonly dbLogins: Pick<ExtensionDbLogins, "desireOnGrant">,
  ) {
    this.files = storage;
  }

  /** The kernel-schema handle of the current context (the transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * CLI only (like `ExtensionHost.noteInspected`): plugin files go to the object store the CLI set
   * up itself, and connector templates get static checks only (the CLI loads no connector). Called
   * once, right after the command's context is created.
   */
  useCliStorage(storage: PrefixedStorage): void {
    this.files = storage;
    this.connectorsLoaded = false;
    this.platform.useCliStorage(storage);
  }

  /**
   * The super-admin re-check under the lock, in the caller's transaction. `actor` null is the
   * CLI (the operator of the deployment: no account to re-check, audits carry no actor), like
   * `ExtensionInstalls.ingest`. An org upload (`owner`) re-checks the actor as an admin of the
   * owner org under the org row lock instead (`catalog.upload`; an org deleted meanwhile -> 404
   * `org.not_found`).
   */
  @Transactional({ propagation: "mandatory" })
  private async authorizeActor(actor: string | null, owner?: ImportOwner): Promise<void> {
    if (owner !== undefined) {
      if (actor === null) throw new Error("an org upload has an actor");
      await this.orgLock.lockAndAuthorize(owner.orgId, actor, "catalog.upload");
    } else if (actor === null) await this.adminLock.lock();
    else await this.adminLock.lockAndAuthorize(actor);
  }

  /** The re-check alone, in a transaction of its own (before anything is written). */
  @Transactional()
  private async authorize(actor: string | null, owner?: ImportOwner): Promise<void> {
    await this.authorizeActor(actor, owner);
  }

  /**
   * Reads, checks and stages a plugin (see the file header). Returns the staging id and review.
   * `fallback` (a marketplace archive): a tgz without plugin.json may be skills only, named,
   * versioned and published by it (the version defaulting to `0.0.0-sha256.h<12>`, spec §5.3).
   */
  async prepare(
    actor: string | null,
    bytes: Uint8Array,
    source: PluginImportSource,
    opts: ImportActorOpts & {
      expect?: PluginPrepareExpect;
      fallback?: { name: string; version?: string; publisher: string };
      provenance?: ReviewProvenance;
      claudeManifestIgnored?: true;
      /** An org upload (a `file` source only, ruling P3-7). */
      owner?: ImportOwner;
      /** The revision's classified publisher evidence (npm sources). */
      publisher?: ReviewPublisher;
    } = {},
  ): Promise<{
    stagingId: string;
    review: PluginReview;
    permissionKeys: string[];
    permissionsMismatch: PermissionsMismatch;
  }> {
    const maxBytes = this.config.get().packages.maxBytes;
    const pkg = await readingPackage(() =>
      readPluginPackage(bytes, {
        maxBytes,
        hostSdkVersion: SDK_VERSION,
        ...(opts.fallback !== undefined && { fallback: opts.fallback }),
      }),
    );
    const { fallback: _, ...rest } = opts;
    return this.prepareContents(actor, pkg, { bytes, size: bytes.byteLength }, source, rest);
  }

  /**
   * Checks and stages a plugin read from a git commit (`files` relative to the plugin root; see
   * `git-source.ts`): the same checks as a tgz ({@link readPluginFiles}), with package.json
   * optional (spec §4.1) and a skills-only tree without plugin.json named by `fallback` (Decision
   * 3). A plugin with an extension needs package.json (its peerDependencies ranges are checked as
   * for a tgz) and its build output; its files are packed into a deterministic tgz, which is what
   * the package store keeps and the deployment installs. Returns what {@link prepare} returns.
   */
  async prepareGit(
    actor: string | null,
    files: Map<string, Uint8Array>,
    source: PluginImportSource,
    opts: ImportActorOpts & {
      expect?: PluginPrepareExpect;
      /**
       * `version` is the entry's version, else derived from the commit (spec §5.3); `entryVersion`
       * is the entry's own (a Claude Code plugin reports where its version came from).
       */
      fallback: { name: string; version: string; publisher: string; entryVersion?: string };
      provenance?: ReviewProvenance;
      /** The Claude Code marketplace entry's overlay (the entry's components and `strict`). */
      claude?: ClaudeEntryOverlay;
    },
  ): Promise<{
    stagingId: string;
    review: PluginReview;
    permissionKeys: string[];
    permissionsMismatch: PermissionsMismatch;
  }> {
    const { fallback: _, claude, ...rest } = opts;
    if (!files.has(PLUGIN_MANIFEST_FILE) && isClaudePluginTree(files, claude)) {
      // A Claude Code plugin (spec §8): translated, then read like any git plugin; the content
      // digest is over the files as read and the entry's components, never the generated tree
      // (Review Focus 5, claudeContentDigest)
      const t = await readingPackage(async () =>
        translateClaudePlugin(files, {
          fallbackName: opts.fallback.name,
          fallbackVersion: opts.fallback.version,
          fallbackPublisher: opts.fallback.publisher,
          ...(opts.fallback.entryVersion !== undefined && {
            entryVersion: opts.fallback.entryVersion,
          }),
          ...(claude !== undefined && { overlay: claude }),
          allowInsecureLoopback: this.config.get().marketplaces.allowInsecureLoopback,
        }),
      );
      const translated = await readingPackage(async () =>
        readPluginFiles(t.tree, {
          hostSdkVersion: SDK_VERSION,
          requirePackageJson: false,
          invocationKeys: false,
        }),
      );
      const contents: PluginContents = {
        ...translated,
        contentDigest: claudeContentDigest(files, claude, t.translatorRevision),
      };
      let size = 0;
      for (const data of files.values()) size += data.byteLength;
      return this.prepareContents(actor, contents, { size }, source, {
        ...rest,
        claude: t.report,
        ...(t.repository !== undefined && { repository: t.repository }),
      });
    }
    const contents = await readingPackage(async () =>
      readPluginFiles(files, {
        hostSdkVersion: SDK_VERSION,
        requirePackageJson: false,
        fallbackName: opts.fallback.name,
        fallbackVersion: opts.fallback.version,
        fallbackPublisher: opts.fallback.publisher,
      }),
    );
    const next = {
      ...rest,
      // both manifests: the native one is read (spec §4.1) and the review says so
      ...(files.has(PLUGIN_MANIFEST_FILE) &&
        files.has(CLAUDE_PLUGIN_FILE) && { claudeManifestIgnored: true as const }),
    };
    if (contents.manifest.extension !== undefined) {
      if (!files.has("package.json")) {
        throw invalid([
          "package.json not found: a plugin with an extension needs package.json with peerDependencies (@capybara-hq/plugin-sdk, zod), which are checked against this host",
        ]);
      }
      return this.prepare(actor, await packPackageTgz(files), source, next);
    }
    let size = 0;
    for (const data of files.values()) size += data.byteLength;
    return this.prepareContents(actor, contents, { size }, source, next);
  }

  /**
   * The checks and writes of prepare after the package was read. `tgz.bytes` is the package tgz
   * (required with an extension: it is stored in the package store); `size` is recorded.
   */
  private async prepareContents(
    actor: string | null,
    pkg: PluginContents,
    tgz: { bytes?: Uint8Array; size: number },
    source: PluginImportSource,
    opts: ImportActorOpts & {
      expect?: PluginPrepareExpect;
      provenance?: ReviewProvenance;
      /** The translation report: the plugin is a translated Claude Code plugin. */
      claude?: TranslationReport;
      /** The Claude manifest's `repository` (display only). */
      repository?: string;
      claudeManifestIgnored?: true;
      owner?: ImportOwner;
      /** The revision's classified publisher evidence (npm sources; `none` without). */
      publisher?: ReviewPublisher;
    },
  ): Promise<{
    stagingId: string;
    review: PluginReview;
    permissionKeys: string[];
    permissionsMismatch: PermissionsMismatch;
  }> {
    const maxBytes = this.config.get().packages.maxBytes;
    const owner = opts.owner;
    if (
      opts.operator &&
      (actor !== null || opts.actorTokenId !== undefined || source.kind === "bootstrap")
    ) {
      throw new ApiError("forbidden", "An operator import must run through the operator CLI");
    }
    if (owner !== undefined && source.kind !== "file") {
      throw new Error("an org upload is a file (ruling P3-7)");
    }

    // 1. Every check (nothing written)
    const m = pkg.manifest;
    if (owner !== undefined) assertDeclarativeUpload(m);
    const packageName = packageNameOf(pkg);
    const format: PluginSourceFormat = opts.claude !== undefined ? "claude-code" : "capybara";
    this.checkExpected(pkg, opts.expect, format);
    const bytes = tgz.bytes;
    if (m.extension && bytes === undefined) {
      throw new Error("an extension plugin is prepared from its package tgz");
    }
    const ext =
      m.extension && bytes !== undefined
        ? await readingPackage(() =>
            readExtensionPackage(bytes, { maxBytes, hostSdkVersion: SDK_VERSION }),
          )
        : undefined;
    const content = this.checkContent(pkg, format);
    // suggestedAppearance.theme against the themes the scan found (the manifest may not list them)
    const appearance = appearanceIssues(
      m,
      pkg.themes.map((t) => t.id),
    );
    if (appearance.length > 0) throw invalid(appearance);
    // Client code (client extensions spec §9.1): the section re-checked and every file against it
    // (keys, listed = present, sizes, sha384 recomputed, the CSS layer wrap); delivered from object
    // storage, so refused without one. The store checks the bytes it writes again. A bootstrap
    // plugin never carries it: a bootstrap run may have no object store (it may be a bootstrap
    // plugin itself), and a required entry failing on that would stop the start.
    if (ext?.section.client !== undefined) {
      if (source.kind === "bootstrap") {
        throw new ApiError(
          "client.invalid",
          `Bootstrap plugin ${m.name} ships client code (extension.client), which a bootstrap plugin may not carry: its files are kept in object storage, which a bootstrap run may not have (the object store may be a bootstrap plugin itself); take ${m.name} out of bootstrap.json and import it into the catalog instead`,
        );
      }
      checkClientFiles(ext.section.client, pkg.files);
      this.files.assertAvailable();
    }
    // A name live for another owner (an org's for the super admin; the platform's or another
    // org's for an org) -> 409 plugin.name_taken naming it (P3-14); the same owner adds a version
    await assertNameFree(this.db, m.name, owner?.orgId ?? null);
    if (owner !== undefined) {
      // a bootstrap or marketplace plugin's name stays free for the platform (ruling P3-28)
      await assertNameNotReserved(this.db, m.name);
      // its npm package is an identity of this org only (ruling P3-51)
      await assertPackageFree(this.db, packageName, owner.orgId);
      await assertCustomContent(this.db, content);
    }
    // An org's own version imported but not applied: its update is retried (pre-flight F4)
    const retry =
      owner !== undefined
        ? await unappliedOwnVersion(this.db, m.name, owner.orgId, {
            packageName,
            version: m.version,
            contentDigest: pkg.contentDigest,
          })
        : undefined;
    const { existing, version } =
      retry !== undefined
        ? { existing: { id: retry.itemId }, version: retry.version }
        : await precheckCatalogImport(this.db, m.name, {
            packageName,
            version: m.version,
            contentDigest: pkg.contentDigest,
            sourceKind: source.kind,
            ...(source.integrity !== undefined && { integrity: source.integrity }),
            ...(source.detail !== undefined && { detail: source.detail }),
            ...(source.marketplaceId !== undefined && { marketplaceId: source.marketplaceId }),
          });
    // The catalog name space is the extension name space: a declarative plugin cannot take a
    // config-declared or another package's extension name either
    this.assertNotDeclared(m.name);
    await assertPluginNameOwner(this.db, m.name, packageName);
    let extension: PluginReviewExtension | undefined;
    if (ext) {
      extension = await this.reviewExtension(
        ext,
        await this.extensionState(m.name, packageName as string),
      );
      await assertDowngradable(
        this.db,
        extension,
        ext.migrationSql,
        this.extensionDbIdentity,
        this.config.get().db.connectTimeoutMs,
      );
      if (source.kind !== "bootstrap") {
        extension.revision = await this.revisionReviews.prepare({
          revision: {
            plugin: ext.section.name,
            version: ext.section.version,
            sha512: createHash("sha512")
              .update(bytes as Uint8Array)
              .digest("hex"),
          },
          pkg: ext,
          set: permissionSetOfPackage(ext),
          approvalScope: await this.itemApprovalScope(existing?.id),
          authority: opts.operator ? "operator" : "super_admin",
          publisher: opts.publisher?.evidence ?? { evidence: "none" },
          evidenceDigest: opts.publisher?.digest,
        });
      }
    }
    // Display files go to PG with the staging row; skills and templates need object storage, which a
    // bootstrap import never has (the object store may be a bootstrap plugin itself). A file that is
    // both (an icon inside a skill directory) goes to both: the readers of each look only there
    const displayFiles = content.files.filter((f) => content.displayPaths.has(f.path));
    const objectFiles = content.files.filter((f) => content.objectPaths.has(f.path));
    if (objectFiles.length > 0 && retry === undefined) {
      if (source.kind === "bootstrap" && !this.files.available) {
        throw new ApiError(
          "storage.unavailable",
          `Bootstrap plugin ${m.name} ships skills, connector templates, agent templates or themes, which are kept in object storage, and object storage is not running yet (it may be a bootstrap plugin itself); a required bootstrap plugin may ship only an icon and setup guides, an optional one is retried once the extensions have loaded`,
        );
      }
      this.files.assertAvailable();
    }
    const src: PluginImportSource = {
      kind: source.kind,
      ref: source.ref,
      ...(source.integrity !== undefined && { integrity: source.integrity }),
      ...(source.marketplaceId !== undefined && { marketplaceId: source.marketplaceId }),
      ...(source.detail !== undefined && { detail: source.detail }),
    };
    const dependencies = await this.resolveDependencies(m, owner);
    let translation: TranslationReport | undefined;
    if (opts.claude !== undefined) {
      const added: TranslationItem[] = [
        ...dependencies
          .filter((d) => d.resolved === null)
          .map((d) =>
            reportItem("dependency_not_imported", "plugin", d.name, {
              detail: { version: d.range },
            }),
          ),
        ...content.notLoaded.map((id) =>
          reportItem("connector_not_loaded", "mcpServer", id, {
            path: content.templatePaths.get(id) as string,
            detail: { connector: CLAUDE_MCP_CONNECTOR.plugin },
          }),
        ),
      ];
      translation = { ...opts.claude, items: sortItems([...opts.claude.items, ...added]) };
    }
    const license = licenseOf(pkg.files);
    const review: PluginReview = {
      name: m.name,
      format,
      ...(translation !== undefined && { translation }),
      ...(opts.claudeManifestIgnored === true && { claudeManifestIgnored: true as const }),
      ...(opts.repository !== undefined && { repository: opts.repository }),
      ...(license.text !== undefined && { licenseText: license.text }),
      ...(license.truncated && { licenseTruncated: true as const }),
      version,
      ...(version !== m.version && { pluginVersion: m.version }),
      contentDigest: pkg.contentDigest,
      packageName,
      publisher: m.publisher,
      description: pluginDescription(m.description).en,
      descriptionZh: pluginDescription(m.description).zh ?? null,
      ...(m.displayName !== undefined && { displayName: m.displayName }),
      ...(m.license !== undefined && { license: m.license }),
      ...(m.homepage !== undefined && { homepage: m.homepage }),
      ...(extension && { extension }),
      skills: content.skills,
      connectorTemplates: content.templates,
      ...(content.agentTemplates.length > 0 && { agentTemplates: content.agentTemplates }),
      ...(content.themes.length > 0 && { themes: content.themes }),
      dependencies,
      source: src,
      provenance: (opts.provenance ?? NOT_NPM).provenance,
      ...(opts.provenance?.warning !== undefined && { provenanceWarning: opts.provenance.warning }),
      sensitive: extension?.sensitive === true,
      reviewHash: "",
    };
    review.reviewHash = pluginReviewHash(review, content.files);
    // Re-check under the lock that the actor is still a super admin (an org upload: an admin of
    // the owner org) before writing
    await this.authorize(actor, owner);

    // 2. Write: the extension into the package store, files into object storage, the staging row
    const stagingId = randomUUID();
    const itemId = existing?.id ?? randomUUID();
    if (ext) {
      const bootstrap = src.kind === "bootstrap";
      await this.installs.ingest(
        actor,
        bytes as Uint8Array,
        bootstrap
          ? { source: "bootstrap", ref: src.ref }
          : {
              source: "catalog",
              ref: src.marketplaceId !== undefined ? `catalog:${src.ref}` : `${itemId}@${version}`,
            },
        {
          ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
          ...(bootstrap && { store: "pg" as const }),
        },
      );
    }
    let objectPrefix: string | null = null;
    if (objectFiles.length > 0 && retry === undefined) {
      objectPrefix = catalogObjectPrefix(itemId, version, stagingId);
      await putCatalogFiles(this.files, objectPrefix, objectFiles);
    }
    const keys = ext
      ? permissionKeys(permissionSetOfPackage(ext))
          .filter((k) => !k.startsWith(WARNINGS_KEY_PREFIX))
          .sort()
      : [];
    const mismatch = permissionsMismatch(
      opts.expect?.marketplace?.permissions,
      ext ? keys : undefined,
    );
    const manifest = normalizedManifest(pkg);
    const replacements = manifest.suggestedAppearance?.replacements;
    const staged: StagedPlugin = {
      itemId,
      ...(opts.operator && { operator: true }),
      packageName,
      version,
      contentDigest: pkg.contentDigest,
      size: tgz.size,
      manifest,
      ...(replacements !== undefined && { appearanceOrder: Object.keys(replacements) }),
      files: content.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
      ...(mismatch !== null && { permissionsMismatch: mismatch }),
      sourceFormat: format,
      ...(translation !== undefined && { translation }),
      ...(license.text !== undefined && { licenseText: license.text }),
      ...(license.truncated && { licenseTruncated: true as const }),
      ...(retry !== undefined && { retry: true as const }),
    };
    await this.writeStaging(
      actor,
      stagingId,
      review,
      staged,
      objectPrefix,
      src,
      opts,
      owner,
      displayFiles,
    );
    return {
      stagingId,
      review: this.withPrivateEndpoints(review, keys),
      permissionKeys: keys,
      permissionsMismatch: mismatch,
    };
  }

  /**
   * The review with its extension's private endpoint aliases as the live config sees them now
   * (#1536): display only, never hashed or stored. `keys` are the revision's canonical permission
   * keys; without them (a stored review) its display rows and the keys lacking purposes.
   */
  withPrivateEndpoints(review: PluginReview, keys?: readonly string[]): PluginReview {
    const extension = review.extension;
    if (extension === undefined) return review;
    const display = extension.revision?.display;
    const all =
      keys ?? (display ? [...display.rows.map((row) => row.key), ...display.missingPurposes] : []);
    return {
      ...review,
      extension: {
        ...extension,
        privateEndpoints: privateEndpointReview(
          extension.name,
          all,
          this.config.get().net.privateEndpoints ?? {},
        ),
      },
    };
  }

  /** The staging row and the `catalog.plugin_staged` audit, the actor re-checked under the lock. */
  @Transactional()
  private async writeStaging(
    actor: string | null,
    stagingId: string,
    review: PluginReview,
    staged: StagedPlugin,
    objectPrefix: string | null,
    src: PluginImportSource,
    opts: ActorOpts,
    owner: ImportOwner | undefined,
    displayFiles: { sha256: string; data: Uint8Array }[],
  ): Promise<void> {
    const { extension } = review;
    const t = this.db;
    await this.authorizeActor(actor, owner);
    // committed with the staging row that lists them (the sweep keeps what a staging lists)
    await putDisplayFiles(t, displayFiles);
    await t
      .insertInto("plugin_import_staging")
      .values({
        id: stagingId,
        review: JSON.stringify(review),
        manifest: JSON.stringify(staged),
        object_prefix: objectPrefix,
        source: JSON.stringify(src),
        created_by: actor,
        expires_at: new Date(Date.now() + PLUGIN_STAGING_TTL_MS),
        // the org's own staging (P3-8); null = the super admin's
        org_id: owner?.orgId ?? null,
      })
      .execute();
    await audit(t, {
      ...(actor !== null && { actorAccountId: actor }),
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      action: "catalog.plugin_staged",
      target: stagingId,
      detail: {
        stagingId,
        name: review.name,
        version: staged.version,
        source: src.kind,
        sourceRef: src.ref,
        ...(src.integrity !== undefined && { integrity: src.integrity }),
        ...(src.marketplaceId !== undefined && { marketplaceId: src.marketplaceId }),
        reviewHash: review.reviewHash,
        ...(extension && {
          extension: { sha256: extension.sha256, action: extension.action },
        }),
        ...(owner !== undefined && { orgId: owner.orgId }),
        ...opts.auditDetail,
      },
    });
  }

  /** Fetches a plugin from the configured npm registry (verified by `dist.integrity`), then prepares it. */
  async prepareNpm(
    actor: string | null,
    input: { package: string; version?: string },
    opts: ImportActorOpts = {},
  ): Promise<{ stagingId: string; review: PluginReview }> {
    const got = await this.installs.fetchNpm(input);
    const revision = { package: input.package, version: got.version, integrity: got.integrity };
    const { provenance, publisher } = await this.installs.npmEvidence(revision);
    const r = await this.prepare(
      actor,
      got.bytes,
      {
        kind: "npm",
        ref: `${input.package}@${got.version}`,
        integrity: got.integrity,
        detail: { registry: new URL(this.config.get().packages.npmRegistry).origin },
      },
      { ...opts, expect: { packageName: input.package }, provenance: { provenance }, publisher },
    );
    return { stagingId: r.stagingId, review: r.review };
  }

  /**
   * A staged import's review, as prepare returned it, with a marketplace import's permission
   * mismatch when there is one (the import page loads `?staging=<id>` with it). Unknown, expired or
   * already confirmed -> 404 `plugin.staging_not_found`. Each sees only its own staging (P3-8):
   * the super admin's routes the platform's (no `owner`), an org's routes that org's.
   */
  async staged(
    stagingId: string,
    owner?: ImportOwner,
    target: Pick<PluginConfirmInput, "scope" | "orgs"> = {},
  ): Promise<{
    stagingId: string;
    review: PluginReview;
    permissionsMismatch?: PermissionsMismatch;
  }> {
    if (!UUID_RE.test(stagingId)) throw notFound();
    // org-filter: ownStaging(owner) pins the row to the caller's org (org_id NULL for the platform)
    const row = await this.db
      .selectFrom("plugin_import_staging")
      .select(["id", "review", "manifest"])
      .where("id", "=", stagingId)
      .where("expires_at", ">", sql<Date>`now()`)
      .where(ownStaging(owner))
      .executeTakeFirst();
    if (!row) throw notFound();
    const staged = row.manifest as StagedPlugin;
    const mismatch = staged.permissionsMismatch;
    const raw = row.review as PluginReview;
    const nextScope = await this.importScope(stagingId, raw.name, target, owner);
    return {
      stagingId: row.id,
      review: this.withPrivateEndpoints(
        await this.reviewAtScope(raw, staged, nextScope.approval, staged.operator === true),
      ),
      ...(mismatch !== undefined && mismatch !== null && { permissionsMismatch: mismatch }),
    };
  }

  /**
   * What an org's staged upload targets (P3-12, pre-flight F3): its item, version and review hash,
   * whether the item exists (a new version of the org's own plugin) or the version is imported
   * already (F4), and the target as the platform updater reads it: the staged manifest and files,
   * or the imported version's for a retry. Another org's staging -> 404 `plugin.staging_not_found`.
   * Without `owner`: a platform staging, and `existing` means a live platform-owned item (the
   * platform's import and update, `PlatformImportUpdate`).
   */
  async stagedTarget(stagingId: string, owner?: ImportOwner): Promise<StagedTarget> {
    if (!UUID_RE.test(stagingId)) throw notFound();
    // org-filter: ownStaging(owner) pins the row to the caller's org (org_id NULL for the platform)
    const row = await this.db
      .selectFrom("plugin_import_staging")
      .select(["review", "manifest", "object_prefix"])
      .where("id", "=", stagingId)
      .where("expires_at", ">", sql<Date>`now()`)
      .where(ownStaging(owner))
      .executeTakeFirst();
    if (!row) throw notFound();
    const review = row.review as PluginReview;
    const staged = row.manifest as StagedPlugin;
    const item = await this.db
      .selectFrom("catalog_items")
      .select("id")
      .where("id", "=", staged.itemId)
      .where("deleted_at", "is", null)
      .where((eb) =>
        owner === undefined ? eb("owner_org_id", "is", null) : eb("owner_org_id", "=", owner.orgId),
      )
      .executeTakeFirst();
    const imported =
      staged.retry === true
        ? await this.db
            .selectFrom("catalog_item_versions")
            .select(["version", "manifest", "object_prefix", "files", "extension_sha256"])
            .where("item_id", "=", staged.itemId)
            .where("version", "=", staged.version)
            .executeTakeFirst()
        : undefined;
    return {
      itemId: staged.itemId,
      version: staged.version,
      reviewHash: review.reviewHash,
      existing: item !== undefined,
      retry: staged.retry === true,
      target:
        imported !== undefined
          ? {
              version: imported.version,
              manifest: imported.manifest as PluginManifest,
              object_prefix: imported.object_prefix,
              files: imported.files as StagedTarget["target"]["files"],
              extension_sha256: imported.extension_sha256,
            }
          : {
              version: staged.version,
              manifest: staged.manifest,
              object_prefix: row.object_prefix,
              files: staged.files,
              extension_sha256: review.extension?.sha256 ?? null,
            },
    };
  }

  /** The catalog item's view (as a confirm returns it). */
  async view(itemId: string): Promise<CatalogItemView> {
    return this.itemView(itemId);
  }

  /**
   * Confirms a staged import (see the file header). Returns the committed catalog item and the
   * extension's deploy result (a failed deploy is returned, not thrown). `scope` (default
   * `optional`) and `orgs` (only with `named`; each an existing org, else `validation_failed`) are
   * written when this confirm creates the item; a new version of an existing item keeps its scope.
   * The commit owes the item's scope sync, or the extension's deploy does (see {@link commit}).
   *
   * An org upload (`opts.owner`, spec §14): only that org's staging; the actor re-checked as its
   * admin; `scope` / `orgs` are not taken: a new item is owned by the org, scope `named: [owner]`,
   * not shown to other orgs, `shareable` as given (default false). Custom deny, the name owner and
   * the dependencies are checked again under the item name's lock.
   */
  async confirm(
    actor: string | null,
    stagingId: string,
    input: PluginConfirmInput,
    opts: ImportActorOpts & { owner?: ImportOwner } = {},
  ): Promise<PluginConfirmResult> {
    return this.confirmStaging(actor, stagingId, input, opts, false);
  }

  /** Records a pinned candidate for the separate bootstrap batch approval. */
  confirmBootstrap(
    stagingId: string,
    input: Pick<PluginConfirmInput, "reviewHash" | "scope" | "enable" | "updateFollows"> & {
      bootstrapManifest?: LoadedBootstrapManifest;
    },
  ): Promise<PluginConfirmResult> {
    const { bootstrapManifest, ...rest } = input;
    return this.confirmStaging(null, stagingId, rest, {}, true, bootstrapManifest);
  }

  private async confirmStaging(
    actor: string | null,
    stagingId: string,
    input: PluginConfirmInput,
    opts: ImportActorOpts & { owner?: ImportOwner },
    bootstrap: boolean,
    bootstrapManifest?: LoadedBootstrapManifest,
  ): Promise<PluginConfirmResult> {
    if (!UUID_RE.test(stagingId)) throw notFound();
    const owner = opts.owner;
    if (owner === undefined)
      refuseTokenGrantConfirmation(opts.actorTokenId, input.fullAccessAcknowledgement);
    if (owner !== undefined && (input.scope !== undefined || input.orgs !== undefined)) {
      throw new Error("an org upload's scope is its owner's");
    }
    // org-filter: ownStaging(owner) pins the row to the caller's org (org_id NULL for the platform)
    const row = await this.db
      .selectFrom("plugin_import_staging")
      .selectAll()
      .where("id", "=", stagingId)
      .where("expires_at", ">", sql<Date>`now()`)
      .where(ownStaging(owner))
      .executeTakeFirst();
    if (!row) throw notFound();
    const raw = row.review as PluginReview;
    const staged = row.manifest as StagedPlugin;
    const src = row.source as PluginImportSource;
    if (bootstrap !== (src.kind === "bootstrap")) throw notFound();
    const manifest = staged.manifest;
    if (owner !== undefined) assertDeclarativeUpload(manifest);
    const { scope, orgs, approval } = await this.importScope(stagingId, raw.name, input, owner);
    const reviewed = raw.extension;
    const stored =
      reviewed && (reviewed.action !== "keep" || reviewed.revision !== undefined)
        ? await this.readStored(reviewed.sha256)
        : undefined;
    const review = await this.reviewAtScope(
      raw,
      staged,
      approval,
      staged.operator === true,
      stored,
    );
    if (input.reviewHash !== review.reviewHash) throw reviewStale(review);
    const permissionReview = review.extension?.revision;
    if (permissionReview !== undefined) {
      if (
        (opts.operator === true) !== (staged.operator === true) ||
        (actor === null) !== (opts.operator === true)
      ) {
        throw new ApiError(
          "forbidden",
          "Confirm the import in the same authorization flow that prepared it",
        );
      }
      assertReviewConfirmable(permissionReview);
      checkAcknowledgement(permissionReview, input.fullAccessAcknowledgement);
    } else if (input.fullAccessAcknowledgement !== undefined) {
      throw new ApiError(
        "plugin.full_access_ack_invalid",
        "The full-access acknowledgement does not match this review: it has no extension permission review; review it again",
        [{ reason: "no permission review" }],
      );
    }
    const official = src.kind === "marketplace" && src.marketplaceId === OFFICIAL_MARKETPLACE_ID;
    const requireProof = official && (await officialPublisherProofMode(this.db)) === "require";
    if (official) {
      const publisherProof =
        src.detail && "registry" in src.detail ? src.detail.publisherProof : undefined;
      if (
        !staged.packageName ||
        src.ref !== `${OFFICIAL_MARKETPLACE_ID}:${staged.packageName}@${staged.manifest.version}` ||
        !src.integrity ||
        sha512Hex(src.integrity) === undefined ||
        canonicalJson(src) !== canonicalJson(review.source) ||
        pluginReviewHash(review, staged.files) !== review.reviewHash
      ) {
        throw reviewStale(review);
      }
      if (requireProof) {
        if (
          !publisherProof ||
          publisherProof.revision.name !== staged.packageName ||
          publisherProof.revision.version !== staged.manifest.version ||
          publisherProof.revision.integrity !== src.integrity
        ) {
          throw reviewStale(review);
        }
        const verified = await requireMarketplacePublisher(
          this.config.get(),
          publisherProof.revision,
        );
        if (canonicalJson(verified) !== canonicalJson(publisherProof)) throw reviewStale(review);
      }
    }
    // The platform components of the item's first usable version: planned and their files copied
    // (keyed by content) before the transaction, their rows written in it
    const prepared =
      staged.retry === true ? undefined : await this.prepareFirstVersion(staged, row.object_prefix);

    const committed = await this.commit(
      actor,
      {
        stagingId,
        review,
        staged,
        src,
        manifest,
        objectPrefix: row.object_prefix,
        publisherRechecked: requireProof,
      },
      {
        scope,
        orgs: [...new Set(orgs ?? [])].sort(),
        ...(owner !== undefined && { owner, shareable: input.shareable ?? false }),
      },
      stored,
      opts,
      prepared,
      input.updateFollows === true,
      input.fullAccessAcknowledgement,
    );

    const { now } = committed;
    const grant = committed.grant !== undefined ? { grant: committed.grant } : {};
    if (input.deploy === false) {
      return {
        item: await this.itemView(committed.itemId),
        created: committed.created,
        deploy: null,
        ...grant,
        ...(now &&
          committed.previous !== undefined && {
            approval: { review, extension: now, previous: committed.previous },
          }),
      };
    }
    const deploy =
      now && now.action !== "keep"
        ? await this.deploy(
            actor,
            review,
            committed.itemId,
            now,
            committed.previous,
            opts,
            input.enable ?? true,
            bootstrapManifest,
          )
        : null;
    return {
      item: await this.itemView(committed.itemId),
      created: committed.created,
      deploy,
      ...grant,
    };
  }

  private async importScope(
    stagingId: string,
    name: string,
    target: Pick<PluginConfirmInput, "scope" | "orgs">,
    owner: ImportOwner | undefined,
  ): Promise<{ scope: PluginScope; orgs: string[]; approval: ApprovalScope }> {
    const linked = owner === undefined ? await importRequestOrgs(this.db, stagingId) : [];
    const scope = owner ? "named" : (target.scope ?? (linked.length ? "named" : "optional"));
    if (target.orgs !== undefined && scope !== "named") {
      throw new ApiError("validation_failed", "orgs: only allowed with scope named", [
        { path: "orgs", message: "only allowed with scope named" },
      ]);
    }
    const orgs = owner
      ? [owner.orgId]
      : scope === "named"
        ? [...new Set([...(target.orgs ?? []), ...linked])].sort()
        : [];
    if (scope === "named" && orgs.length === 0) {
      throw new ApiError("validation_failed", "orgs: scope named needs at least one organization", [
        { path: "orgs", message: "scope named needs at least one organization" },
      ]);
    }
    const existing = await this.db
      .selectFrom("catalog_items")
      .select("id")
      .where("name", "=", name)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    const itemScope: ApprovalScope = existing
      ? await this.itemApprovalScope(existing.id)
      : scope === "named"
        ? { mode: "named", orgs }
        : { mode: scope };
    const approval: ApprovalScope =
      existing && itemScope.mode === "named" && linked.length
        ? { mode: "named", orgs: [...new Set([...itemScope.orgs, ...linked])].sort() }
        : itemScope;
    return { scope, orgs, approval };
  }

  private async reviewAtScope(
    review: PluginReview,
    staged: StagedPlugin,
    approvalScope: ApprovalScope,
    operator: boolean,
    stored?: ExtensionPackage,
  ): Promise<PluginReview> {
    const extension = review.extension;
    const current = extension?.revision;
    if (
      !extension ||
      !current ||
      canonicalJson(current.preparedScope) === canonicalJson(approvalScope)
    ) {
      return review;
    }
    const pkg = stored ?? (await this.readStored(extension.sha256));
    const revision = await this.revisionReviews.prepare({
      revision: current.revision,
      pkg,
      set: permissionSetOfPackage(pkg),
      approvalScope,
      publisher: current.publisher,
      evidenceDigest: current.evidenceDigest ?? undefined,
      authority: operator ? "operator" : "super_admin",
    });
    const next = { ...review, extension: { ...extension, revision } };
    return { ...next, reviewHash: pluginReviewHash(next, staged.files) };
  }

  /**
   * The org scope a revision's review is prepared with: the live item's (a new version keeps it),
   * else `optional`, the confirm's default. A new item's scope chosen at confirm is what the grant
   * binds; confirm rechecks the review with this one.
   */
  private async itemApprovalScope(itemId: string | undefined): Promise<ApprovalScope> {
    if (itemId === undefined) return { mode: "optional" };
    const item = await this.db
      .selectFrom("catalog_items")
      .select("scope")
      .where("id", "=", itemId)
      .executeTakeFirst();
    if (item === undefined) return { mode: "optional" };
    if (item.scope !== "named") return { mode: item.scope };
    // org-filter: deployment-wide: the item's whole named list (spans orgs), keyed by its item id
    const orgs = await asPlatform("read the named scope a revision review is prepared with", () =>
      this.db
        .selectFrom("catalog_item_scope_orgs")
        .select("org_id")
        .where("item_id", "=", itemId)
        .orderBy("org_id")
        .execute(),
    );
    return { mode: "named", orgs: orgs.map((r) => r.org_id) };
  }

  /**
   * The platform components of the staged version when its confirm will most likely make it the
   * item's first usable version ({@link commit} decides under its locks): no live item of the name
   * yet. Planned from
   * the staged content and their files copied, outside any transaction; otherwise undefined.
   */
  private async prepareFirstVersion(
    staged: StagedPlugin,
    objectPrefix: string | null,
  ): Promise<PreparedSync | undefined> {
    const live = await this.db
      .selectFrom("catalog_items")
      .select("id")
      .where("name", "=", staged.manifest.name)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (live !== undefined) return undefined;
    return this.platform.prepareImport({
      itemId: staged.itemId,
      plugin: staged.manifest.name,
      version: staged.version,
      manifest: staged.manifest,
      objectPrefix,
      files: staged.files,
      sourceFormat: staged.sourceFormat ?? "capybara",
    });
  }

  /**
   * The confirm's transaction: the staging row consumed, the extension's action recomputed under
   * its install lock (stale -> `plugin.review_stale`), its snapshot approved, and the catalog
   * version written under the item name's lock.
   *
   * The first version writes the platform rows of its skills, agent templates, connector templates and themes
   * (plugin scope phase 2) from `prepared` (their files copied before the transaction, keyed by
   * content): a failure rolls the whole confirm back, and a retry copies nothing again. A plan made
   * for another item or version, or a component changed since it -> `plugin.review_stale`. A new
   * version of an existing item leaves them to the platform update.
   */
  @Transactional()
  private async commit(
    actor: string | null,
    c: {
      stagingId: string;
      review: PluginReview;
      staged: StagedPlugin;
      src: PluginImportSource;
      manifest: StagedPlugin["manifest"];
      objectPrefix: string | null;
      publisherRechecked: boolean;
    },
    scope: { scope: PluginScope; orgs: string[]; owner?: ImportOwner; shareable?: boolean },
    stored: ExtensionPackage | undefined,
    opts: ImportActorOpts,
    prepared: PreparedSync | undefined,
    /** A platform update follows and owes the scope sync (see `confirm`'s `updateFollows`). */
    updateFollows: boolean,
    ack: FullAccessAcknowledgement | undefined,
  ): Promise<{
    itemId: string;
    /** This confirm created the catalog item (a first import of the name). */
    created: boolean;
    now: PluginReviewExtension | undefined;
    previous: PreviousSnapshot | null | undefined;
    grant?: RevisionGrantOutcome;
  }> {
    const { stagingId, review, staged, src, manifest } = c;
    const reviewed = review.extension;
    const stale = () => reviewStale(review);
    const { owner } = scope;
    await this.xactLock.lock(EFFECT_CANDIDATES_LOCK);
    await this.authorizeActor(actor, owner);
    const t = this.db;
    // The settings writer takes the same super-admin lock. A staged pin-only import
    // must be reviewed again if the platform switches to require before commit.
    if (
      src.kind === "marketplace" &&
      src.marketplaceId === OFFICIAL_MARKETPLACE_ID &&
      !c.publisherRechecked &&
      (await officialPublisherProofMode(t)) === "require"
    ) {
      throw stale();
    }

    // org-filter: ownStaging(owner) pins the row to the caller's org (org_id NULL for the platform)
    const used = await t
      .deleteFrom("plugin_import_staging")
      .where("id", "=", stagingId)
      .where("expires_at", ">", sql<Date>`now()`)
      .where(ownStaging(owner))
      .returning("id")
      .executeTakeFirst();
    if (!used) throw notFound();
    if (owner !== undefined) {
      await assertCustomContent(t, {
        skills: review.skills,
        agentTemplates: review.agentTemplates ?? [],
        templates: review.connectorTemplates,
      });
    }
    await assertOrgsExist(t, scope.orgs);
    // Checked again before this upload claims anything (ruling P3-51)
    if (owner !== undefined) await assertPackageFree(t, staged.packageName, owner.orgId);
    // The item's name lock and its live row before the extension's install lock: the global lock
    // order is the item, then the install lock (ruling P3-50; ExtensionAdminOps.install locks the
    // source item row before the install lock, an org deletion its items before it). Taken after
    // the install lock instead, a confirmation of an org upload racing a replacement upload
    // deadlocks (40P01).
    const m = manifest;
    await this.itemLock.lock(m.name);
    // The scope the audit records: the review's for a new item, the item's own for a new version
    // of a live item (which keeps its scope)
    const existing = await t
      .selectFrom("catalog_items")
      .select(["id", "scope"])
      .where("name", "=", m.name)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    let now: PluginReviewExtension | undefined;
    let previous: PreviousSnapshot | null | undefined;
    if (reviewed) {
      // The same per-name advisory lock as ExtensionAdminOps.install; under it the action is
      // recomputed from the current deployment state (installed / upgraded / swapped since the
      // review -> stale)
      await this.installLock.lock(reviewed.name);
      now = {
        ...reviewed,
        ...actionOf(
          await this.extensionState(reviewed.name, staged.packageName as string),
          reviewed.sha256,
          reviewed.version,
        ),
      };
      if (pluginReviewHash({ ...review, extension: now }, staged.files) !== review.reviewHash) {
        throw stale();
      }
      // A foreseeable deploy failure (a downgrade to a version with unrun migrations) is refused
      // before anything is written
      if (now.action === "upgrade" && stored) {
        await assertDowngradable(
          t,
          now,
          stored.migrationSql,
          this.extensionDbIdentity,
          this.config.get().db.connectTimeoutMs,
        );
      }
      if (now.action === "install" || now.action === "upgrade") {
        previous = await this.approve(actor, review, staged, now, stored as ExtensionPackage, opts);
      }
    }
    // Under the name's lock: the first confirm of a name wins, a later one of another owner is
    // refused naming it, before anything of it is written (P3-14)
    await assertNameFree(t, m.name, owner?.orgId ?? null);
    if (owner !== undefined) {
      await assertNameNotReserved(t, m.name);
      await this.resolveDependencies(m, owner);
    }
    // org-filter: the existing item's whole named list (spans orgs), keyed by its item id
    const actual =
      existing === undefined
        ? scope
        : {
            scope: existing.scope,
            orgs: (
              await t
                .selectFrom("catalog_item_scope_orgs")
                .select("org_id")
                .where("item_id", "=", existing.id)
                .orderBy("org_id")
                .execute()
            ).map((r) => r.org_id),
          };
    if (staged.retry === true) {
      // An org's own version imported already (pre-flight F4): nothing to write, the caller
      // retries its update; it must still be there as reviewed
      const v =
        existing === undefined
          ? undefined
          : await t
              .selectFrom("catalog_item_versions")
              .select("version")
              .where("item_id", "=", existing.id)
              .where("version", "=", staged.version)
              .where("content_digest", "=", staged.contentDigest)
              .executeTakeFirst();
      if (existing === undefined || existing.id !== staged.itemId || v === undefined) throw stale();
      return {
        itemId: existing.id,
        created: false,
        now,
        previous,
      };
    }
    const {
      id: itemId,
      created,
      selectedVersionChanged,
    } = await writeCatalogVersion(t, {
      // an org's version becomes its latest only when applied or confirmed (P3-34)
      ...(owner !== undefined && { keepLatest: true }),
      actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      name: m.name,
      packageName: staged.packageName,
      version: staged.version,
      contentDigest: staged.contentDigest,
      manifest: m,
      appearanceOrder: staged.appearanceOrder ?? null,
      listing: {
        publisher: m.publisher,
        description: pluginDescription(m.description).en,
        displayName: m.displayName ?? null,
      },
      newItemId: staged.itemId,
      source: {
        source: src.kind,
        ref: src.ref,
        ...(src.integrity !== undefined && { integrity: src.integrity }),
        ...(src.detail !== undefined && { detail: src.detail }),
      },
      ...(src.marketplaceId !== undefined && { marketplaceId: src.marketplaceId }),
      objectPrefix: c.objectPrefix,
      extensionSha256: reviewed?.sha256 ?? null,
      files: staged.files,
      size: staged.size,
      sourceFormat: staged.sourceFormat ?? "capybara",
      translation: staged.translation ?? null,
      licenseText: staged.licenseText ?? null,
      licenseTruncated: staged.licenseTruncated === true,
      auditDetail: {
        stagingId,
        ...(src.detail && "registry" in src.detail && src.detail.publisherProof
          ? { publisherProof: src.detail.publisherProof }
          : {}),
        scope: actual.scope,
        ...(actual.scope === "named" && { orgs: actual.orgs }),
        ...(now && { extension: { name: now.name, version: now.version, action: now.action } }),
      },
    });
    // A new item gets the scope chosen in the review; a new version keeps the item's scope, its
    // org list and its scope version (prepare reuses the live item's id, so the id cannot tell)
    if (created) {
      if (owner !== undefined) {
        await t
          .updateTable("catalog_items")
          .set({
            owner_org_id: owner.orgId,
            shareable: scope.shareable === true,
            shown_to_others: false,
          })
          .where("id", "=", itemId)
          .execute();
      }
      await writeScope(t, this.hints, {
        kind: "plugin",
        id: itemId,
        scope: scope.scope,
        orgs: scope.orgs,
      });
    }
    // The org requests this staging answers resolve with the confirm; on an item that existed
    // already (imported meanwhile) a `named` scope gains their orgs. An org-owned item held back by
    // the share gate fails closed before any request is marked (ruling P3-26; P3-14 refuses a
    // super admin import of an org-owned name, so this should not be reached)
    const item = created
      ? undefined
      : await t
          .selectFrom("catalog_items")
          .select(["id", "name", "scope", "builtin", "owner_org_id", "shareable"])
          .where("id", "=", itemId)
          .forUpdate()
          .executeTakeFirstOrThrow();
    if (item !== undefined && !shareGate(item) && (await hasImportRequests(t, stagingId))) {
      assertShareable(item);
    }
    const requestOrgs = await resolveImportRequests(t, this.hints, stagingId, itemId, actor, opts);
    if (item !== undefined) {
      for (const org of requestOrgs) await addScopeOrg(t, this.hints, actor, item, org, opts);
    }
    // The revision grant, under the extension's install lock, for the scope the item has after this
    // confirm, the orgs of the import requests it answers included (shadow mode: recorded beside
    // the legacy snapshot, which keeps governing admission)
    let grant: RevisionGrantOutcome | undefined;
    if (now?.revision !== undefined) {
      if (stored === undefined) throw stale();
      const approvalScope = await this.itemApprovalScope(itemId);
      if (canonicalJson(approvalScope) !== canonicalJson(now.revision.preparedScope)) throw stale();
      const outcome = await this.revisionReviews.confirm({
        actor,
        actorTokenId: opts.actorTokenId,
        prepared: now.revision,
        pkg: stored,
        set: permissionSetOfPackage(stored),
        approvalScope,
        ack,
        requireConfirmable: true,
        replaceScope: true,
        ...(opts.operator && { operator: true }),
      });
      if (outcome === "stale") throw stale();
      grant = outcome;
    }
    if (owner !== undefined && created) await markVersionApplied(t, itemId, staged.version);
    if (created) {
      if (prepared?.plan.itemId !== itemId || prepared.plan.version !== staged.version) {
        throw stale();
      }
      try {
        await this.platform.applySyncIn(prepared);
      } catch (e) {
        if (e instanceof PlanStale) throw stale();
        throw e;
      }
    }
    // The commit owes the item's scope sync when its scope turns it on by itself (`all` or
    // `named`; an org's own item always), unless an extension is to be installed or upgraded: then
    // its deploy owes it (`oweDeployedExtensionSync`), so no sync runs before it is enabled; or a
    // platform update to this version follows: its commit owes it
    const deploys = now !== undefined && now.action !== "keep";
    if (!deploys && !updateFollows) {
      const item = await t
        .selectFrom("catalog_items")
        .select("scope")
        .where("id", "=", itemId)
        .executeTakeFirstOrThrow();
      if (item.scope !== "optional" || owner !== undefined) {
        await oweEffectWork(this.outbox, t, { itemIds: [itemId] });
      }
    }
    if (selectedVersionChanged) await refreshCatalogDependencyEdges(t);
    return {
      itemId,
      created,
      now,
      previous,
      ...(grant !== undefined && { grant }),
    };
  }

  /**
   * Writes the extension's permission snapshot for the version being imported (source web; cli
   * without an actor; bootstrap for the bootstrap step), after
   * registering the name owner like ExtensionAdminOps.install (Ruling P3). Returns the snapshot it
   * overwrote (null when there was none).
   */
  @Transactional({ propagation: "mandatory" })
  private async approve(
    actor: string | null,
    review: PluginReview,
    staged: StagedPlugin,
    p: PluginReviewExtension,
    pkg: ExtensionPackage,
    opts: ActorOpts,
  ): Promise<PreviousSnapshot | null> {
    const set = permissionSetOfPackage(pkg);
    await this.approveLock.lock(p.name);
    const t = this.db;
    const snapRow = await t
      .selectFrom("extension_permission_snapshots")
      .selectAll()
      .where("plugin", "=", p.name)
      .forUpdate()
      .executeTakeFirst();
    await t
      .insertInto("extension_name_owners")
      .values({ name: p.name, package_name: staged.packageName as string })
      .onConflict((oc) => oc.column("name").doNothing())
      .execute();
    await assertPluginNameOwner(t, p.name, staged.packageName);
    const { added, removed } = diffPermissions(
      snapRow?.permissions as PermissionSet | undefined,
      set,
    );
    await writeSnapshot(t, p.name, p.version, set, {
      source: review.source.kind === "bootstrap" ? "bootstrap" : actor === null ? "cli" : "web",
      approvedBy: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      audit: {
        added,
        removed,
        sha256: p.sha256,
        app: { name: review.name, version: review.version },
      },
    });
    // the approval wants its database login active (split mode)
    await this.dbLogins.desireOnGrant(p.name);
    return snapRow
      ? {
          version: snapRow.version,
          permissions: snapRow.permissions as PermissionSet,
          approvedBy: snapRow.approved_by,
          approvedAt: snapRow.approved_at,
          source: snapRow.source,
        }
      : null;
  }

  /**
   * Deploys the plugin's extension after the commit: `install` (a new install is disabled, a version
   * change keeps the desired state) then `enable`, unless another enabled extension provides one of
   * its single-provider extension points: then it stays disabled (result `installed` with code
   * `extension.single_provider_enabled`). Nothing is thrown; the result says what happened.
   * When an upgrade was not installed, the snapshot overwritten at confirm is restored (the old
   * version keeps running, F-O; audit `extension.permissions_restored`). Retry through the extension
   * admin (the package is already in the package store) with the sha256 from the result.
   */
  private async deploy(
    actor: string | null,
    review: PluginReview,
    itemId: string,
    p: PluginReviewExtension,
    previous: PreviousSnapshot | null | undefined,
    opts: ActorOpts,
    enable: boolean,
    bootstrapManifest?: LoadedBootstrapManifest,
  ): Promise<ExtensionDeployResult> {
    const base = {
      name: p.name,
      action: p.action as "install" | "upgrade",
      version: p.version,
      sha256: p.sha256,
    };
    const failure = (e: unknown) =>
      e instanceof ApiError
        ? { code: e.code as string, message: e.message }
        : { code: "internal", message: "Internal error" };
    let installed: InstallView;
    try {
      installed = await this.ops.install(p.name, p.sha256, actor, opts.actorTokenId, {
        catalogItemId: itemId,
        ...(bootstrapManifest !== undefined && { bootstrapManifest }),
      });
    } catch (e) {
      this.log.warn("installing a plugin's extension on the deployment failed", {
        plugin: review.name,
        err: e,
      });
      const result: ExtensionDeployResult = { ...base, result: "failed", ...failure(e) };
      if (p.action === "upgrade" && previous !== undefined) {
        try {
          if (!(await this.restoreSnapshot(actor, review, p, previous, opts))) {
            result.note =
              "snapshot_not_restored: the permission approval changed after the import was confirmed, so it was left as it is";
          }
        } catch (err) {
          this.log.error("cannot restore the permission snapshot of a plugin's extension", {
            plugin: p.name,
            err,
          });
        }
      }
      return result;
    }
    // An upgrade of an enabled extension that newly provides a held single-provider point: left
    // disabled by the install, and why
    if (installed.leftDisabled !== undefined) {
      return { ...base, result: "installed", ...installed.leftDisabled };
    }
    if (!enable) return { ...base, result: "installed" };
    try {
      const r = await this.ops.enableUnlessOccupied(p.name, actor, opts.actorTokenId);
      if (r.enabled) return { ...base, result: "enabled" };
      // A single-provider point another enabled extension provides: installed disabled, and why
      return { ...base, result: "installed", ...r.note };
    } catch (e) {
      this.log.warn("enabling a plugin's extension failed", { plugin: p.name, err: e });
      return { ...base, result: "failed", ...failure(e) };
    }
  }

  /**
   * Puts back the approval a confirm with `deploy: false` wrote, after the step that was to deploy
   * the extension failed (see {@link restoreSnapshot}; false when someone changed it meanwhile).
   */
  async restoreApproval(
    actor: string | null,
    held: HeldApproval,
    opts: ActorOpts = {},
  ): Promise<boolean> {
    return this.restoreSnapshot(actor, held.review, held.extension, held.previous, opts);
  }

  /**
   * Restores the snapshot overwritten at confirm (deletes it when there was none before), audits
   * `extension.permissions_restored`. Compare-and-write (row locked): restores only while the
   * snapshot is still the one written at confirm (this version, approved by this actor); if someone
   * approved or changed it meanwhile it is left alone and false is returned.
   */
  @Transactional()
  private async restoreSnapshot(
    actor: string | null,
    review: PluginReview,
    p: PluginReviewExtension,
    prev: PreviousSnapshot | null,
    opts: ActorOpts,
  ): Promise<boolean> {
    const t = this.db;
    await this.approveLock.lock(p.name);
    const current = await t
      .selectFrom("extension_permission_snapshots")
      .select(["version", "approved_by"])
      .where("plugin", "=", p.name)
      .forUpdate()
      .executeTakeFirst();
    if (current?.version !== p.version || current.approved_by !== actor) return false;
    if (prev) {
      await t
        .updateTable("extension_permission_snapshots")
        .set({
          version: prev.version,
          permissions: JSON.stringify(prev.permissions),
          approved_by: prev.approvedBy,
          approved_at: prev.approvedAt,
          source: prev.source,
        })
        .where("plugin", "=", p.name)
        .execute();
    } else {
      await t.deleteFrom("extension_permission_snapshots").where("plugin", "=", p.name).execute();
    }
    await audit(t, {
      ...(actor !== null && { actorAccountId: actor }),
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      action: "extension.permissions_restored",
      target: p.name,
      detail: {
        plugin: p.name,
        restoredVersion: prev?.version ?? null,
        reason: "plugin_deploy_failed",
        app: { name: review.name, version: review.version },
      },
    });
    return true;
  }

  /**
   * Deletes expired staging rows and their object prefixes (maintenance job `app-staging-cleanup`),
   * then the unused display files ({@link sweepDisplayFiles}). Row by row: objects first, then the
   * row (a failed object delete keeps the row for the next round); concurrent replicas skip each
   * other's rows (`SKIP LOCKED`). Returns the rows deleted.
   */
  async cleanupExpired(): Promise<number> {
    const total = await this.cleanupStagingRows();
    // display files no version or staging lists (an abandoned import's), older than a staging
    try {
      // org-filter: deployment-wide display files can be retained by staging in any org.
      await asPlatform("collect display files unused by any version or staging row", () =>
        sweepDisplayFiles(this.db, PLUGIN_STAGING_TTL_MS),
      );
    } catch (err) {
      this.log.warn("cannot sweep unused catalog display files", { err });
    }
    return total;
  }

  /** The expired staging rows, batch by batch; returns the rows deleted. */
  // org-filter: deployment-wide expiry sweep (maintenance job) over every org's staging rows
  private async cleanupStagingRows(): Promise<number> {
    return asPlatform("deployment-wide expiry sweep", async () => {
      let total = 0;
      for (;;) {
        const batch = await this.db
          .selectFrom("plugin_import_staging")
          .select(["id", "object_prefix"])
          .where("expires_at", "<=", sql<Date>`now()`)
          .orderBy("expires_at")
          .limit(CLEANUP_BATCH)
          .execute();
        if (batch.length === 0) return total;
        let progressed = 0;
        for (const r of batch) {
          try {
            const done = await this.cleanupOne(r);
            if (done) {
              total++;
              progressed++;
            }
          } catch (err) {
            this.log.warn("cannot clean up an expired plugin import", { stagingId: r.id, err });
          }
        }
        if (progressed === 0 || batch.length < CLEANUP_BATCH) return total;
      }
    });
  }

  /**
   * One expired staging row (row lock, `SKIP LOCKED`): its objects, then the row; false when another
   * replica has it or it is gone.
   */
  // org-filter: deployment-wide expiry sweep; the row id comes from the sweep's own read
  @Transactional()
  private async cleanupOne(r: { id: string; object_prefix: string | null }): Promise<boolean> {
    return asPlatform("deployment-wide expiry sweep", async () => {
      const t = this.db;
      const locked = await t
        .selectFrom("plugin_import_staging")
        .select("id")
        .where("id", "=", r.id)
        .where("expires_at", "<=", sql<Date>`now()`)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!locked) return false;
      if (r.object_prefix) await this.files.deployment().deletePrefix(r.object_prefix);
      await t.deleteFrom("plugin_import_staging").where("id", "=", r.id).execute();
      return true;
    });
  }

  // ---------------------------------------------------------------------------------------------

  /** npm / marketplace imports: the package must be the one that was asked for. */
  private checkExpected(
    pkg: PluginContents,
    expect: PluginPrepareExpect | undefined,
    format: PluginSourceFormat = "capybara",
  ): void {
    const packageName = packageNameOf(pkg);
    if (expect?.packageName !== undefined && packageName !== expect.packageName) {
      throw invalid([
        `package.json name "${packageName}" does not match the requested npm package ${expect.packageName}`,
      ]);
    }
    const e = expect?.marketplace;
    if (!e) return;
    if (e.packageName !== undefined && packageName !== e.packageName) {
      throw mismatch(`package.json name is "${packageName}", the entry says ${e.packageName}`);
    }
    if (pkg.manifest.name !== e.name) {
      throw mismatch(`the plugin is named "${pkg.manifest.name}", the entry says ${e.name}`);
    }
    // Claude Code's rule: plugin.json's version wins over the entry's (spec §5.3 order)
    if (e.version !== null && format === "capybara" && pkg.manifest.version !== e.version) {
      throw mismatch(
        `the plugin's version is ${pkg.manifest.version}, the entry says ${e.version}`,
      );
    }
  }

  /** A config-declared extension's name cannot be taken by an imported plugin. */
  private assertNotDeclared(name: string): void {
    const declared = this.registry.declared().get(name);
    if (declared === "config") {
      throw new ApiError(
        "extension.config_declared",
        `Extension ${name} is declared in the startup config (extensions); remove it there before importing a plugin with this name`,
      );
    }
  }

  /**
   * Skills (by the skill package rules), connector templates (against the loaded connector) and
   * icons; returns the files to store and the review's skills and templates.
   */
  private checkContent(
    pkg: PluginContents,
    format: PluginSourceFormat = "capybara",
  ): {
    files: SkillPackageFile[];
    /** The paths of `files` kept in PG (`catalog_files`): icons and setup guide files. */
    displayPaths: Set<string>;
    /**
     * The paths of `files` kept under the version's object prefix: skill files, connector and agent
     * templates, theme files and their assets (a display path may be one too: then it is kept in
     * both places).
     */
    objectPaths: Set<string>;
    templates: PluginReviewTemplate[];
    skills: PluginReview["skills"];
    agentTemplates: PluginReviewAgentTemplate[];
    themes: PluginReviewTheme[];
    /** Translated templates whose connector is not loaded (static checks only, Decisions 2). */
    notLoaded: string[];
    /** Template id -> path. */
    templatePaths: Map<string, string>;
  } {
    const m = pkg.manifest;
    const notLoaded: string[] = [];
    const templatePaths = new Map<string, string>();
    const problems: string[] = [];
    const stored = new Map<string, SkillPackageFile>();
    const keep = (path: string) => {
      const data = pkg.files.get(path);
      if (data !== undefined && !stored.has(path)) stored.set(path, fileOf(path, data));
    };
    const objectPaths = new Set<string>();
    const keepObject = (path: string) => {
      keep(path);
      if (stored.has(path)) objectPaths.add(path);
    };
    // The plugin icon and the setup guide documents (rendered by PluginGuides): display files
    const displayPaths = displayFilePaths(
      m,
      pkg.connectorTemplates.flatMap((c) => (c.file.icon === undefined ? [] : [c.file.icon])),
    );
    for (const path of displayPaths) keep(path);

    const skills: PluginReview["skills"] = [];
    for (const s of pkg.skills) {
      const files = s.files.map((f) => fileOf(f, pkg.files.get(`${s.dir}/${f}`) as Uint8Array));
      try {
        // A translated Claude Code plugin keeps its SKILL.md files as written: their invocation
        // keys are read leniently (the translation report lists the ones ignored)
        const invocationKeys = format !== "claude-code";
        const r = checkSkillFiles(files, { invocationKeys });
        const md = parseSkillMd(
          new TextDecoder().decode(pkg.files.get(`${s.dir}/${SKILL_ENTRY_FILE}`)),
          { invocationKeys },
        );
        skills.push({
          name: r.name,
          description: r.description,
          body: "errors" in md ? "" : md.body,
          path: `./${s.dir}`,
          files: files.length,
        });
        for (const f of s.files) keepObject(`${s.dir}/${f}`);
      } catch (e) {
        if (!(e instanceof SkillArchiveError)) throw e;
        for (const p of e.problems) problems.push(`${s.dir}: ${p}`);
      }
    }

    const local = new Set([
      ...(m.extension ? [m.name] : []),
      ...(m.dependencies ?? []).map((d) => d.name),
    ]);
    const templates: PluginReviewTemplate[] = pkg.connectorTemplates.map((c) => {
      const t: ConnectorTemplateSpec = c.file.template;
      const at = `${c.path}: template`;
      // The result depends on which connectors the replica serving this request has loaded right
      // now: it is the import-time gate, not the last word (an org install checks again against the
      // connector of the moment)
      const loaded = findConnectorIn(this.registry, t.plugin, t.connector);
      if (loaded) {
        problems.push(...templateProblems(loaded, t, at));
        const v = this.registry.manifests().find((x) => x.name === t.plugin)?.version;
        if (
          t.pluginVersion !== undefined &&
          v !== undefined &&
          !satisfiesRange(v, t.pluginVersion)
        ) {
          problems.push(
            `${at}.pluginVersion: extension ${t.plugin} is loaded at version ${v}, which does not satisfy ${t.pluginVersion}`,
          );
        }
      } else if (
        local.has(t.plugin) ||
        !this.connectorsLoaded ||
        (format === "claude-code" && t.plugin === CLAUDE_MCP_CONNECTOR.plugin)
      ) {
        // The connector comes with this plugin or a dependency (or this process loads no
        // connectors, or a translated Claude template targets connector-mcp, which may not be
        // loaded: Decisions 2): static checks only now
        for (const leak of endpointCredentialIssues(t.endpoint)) {
          problems.push(`${at}.${leak.path}: ${leak.message}`);
        }
        if (format === "claude-code") notLoaded.push(c.id);
      } else {
        problems.push(
          `${at}.connector: extension ${t.plugin} providing connector "${t.connector}" is not loaded in this deployment and is neither this plugin's extension nor a dependency`,
        );
      }
      keepObject(c.path);
      templatePaths.set(c.id, c.path);
      return {
        id: c.id,
        displayName: c.file.displayName,
        ...templateDescriptionText(c.file.description),
        plugin: t.plugin,
        connector: t.connector,
        endpoint: t.endpoint,
        auth: t.auth as unknown as Record<string, unknown>,
        editableEndpoint: t.editableEndpoint ?? [],
        endpointChecked: loaded !== undefined,
        icon: reviewIcon(c.file.icon, pkg.files),
      };
    });
    const agentTemplates: PluginReviewAgentTemplate[] = pkg.agentTemplates.map((a) => {
      keepObject(a.path);
      const { name, description, instructions, model, connectors, ...rest } = a.template;
      return {
        name,
        path: a.path,
        description,
        instructions,
        model: model ?? "inherit",
        ...rest,
        connectors: (connectors ?? []).map(
          (c): PluginReviewAgentConnector =>
            "template" in c
              ? { template: c.template }
              : {
                  needs: {
                    label: c.needs.label,
                    endpoint: c.needs.endpoint,
                    protocol: c.needs.protocol,
                  },
                },
        ),
      };
    });
    // Themes: the file as written, the assets as sanitized by the reader (never the uploaded
    // originals: a shared path, e.g. the plugin icon, is stored sanitized too)
    const themes: PluginReviewTheme[] = pkg.themes.map((t) => {
      keepObject(t.path);
      for (const [path, data] of t.assets) {
        stored.set(path, fileOf(path, data));
        objectPaths.add(path);
      }
      const logo = t.theme.logo;
      return {
        id: t.id,
        name: t.theme.name,
        schemes: (["dark", "light"] as const).filter((k) => t.theme.schemes[k] !== undefined),
        fonts: t.theme.fonts?.length ?? 0,
        logo: logo !== undefined && Object.keys(logo).length > 0,
      };
    });
    if (problems.length > 0) throw invalid(problems);
    return {
      files: [...stored.values()],
      displayPaths,
      objectPaths,
      templates,
      skills,
      agentTemplates,
      themes,
      notLoaded,
      templatePaths,
    };
  }

  /**
   * The highest imported, non-deleted catalog version satisfying each dependency's range (null when
   * none does). An org upload (`owner`, P3-13) resolves only against items the org can use
   * ({@link usableBy}: confirmed, not disabled, offered to it), and any dependency left unresolved
   * -> 409 `plugin.dependency_unavailable` (details `[{ dependencies }]`, their names): an org
   * upload never brings in anything the org could not install itself.
   */
  private async resolveDependencies(
    m: PluginManifest,
    owner?: ImportOwner,
  ): Promise<PluginReview["dependencies"]> {
    const deps = m.dependencies ?? [];
    if (deps.length === 0) return [];
    const names = deps.map((d) => d.name);
    const versions = this.db
      .selectFrom("catalog_items as i")
      .innerJoin("catalog_item_versions as v", "v.item_id", "i.id")
      .where("i.deleted_at", "is", null)
      .where("i.name", "in", names);
    const rows: { name: string; version: string; imported_at: Date }[] =
      owner === undefined
        ? await versions.select(["i.name", "v.version", "v.imported_at"]).execute()
        : (
            await versions
              // the org's own row of a `named` list (usableBy reads whether it is listed)
              .leftJoin("catalog_item_scope_orgs as so", (j) =>
                j.onRef("so.item_id", "=", "i.id").on("so.org_id", "=", owner.orgId),
              )
              .select([
                "i.name",
                "v.version",
                "v.imported_at",
                "i.scope",
                "i.builtin",
                "i.disabled",
                "i.deleted_at",
                "i.owner_org_id",
                "i.shareable",
                "so.org_id as listed",
              ])
              .execute()
          ).filter((r) => usableBy(r, owner.orgId, r.listed !== null));
    const resolved = deps.map((d) => ({
      name: d.name,
      range: d.version,
      resolved:
        maxSatisfying(
          rows
            .filter((r) => r.name === d.name)
            .map((r) => ({ version: r.version, importedAt: r.imported_at })),
          d.version,
        )?.version ?? null,
    }));
    const missing = resolved.filter((d) => d.resolved === null).map((d) => d.name);
    if (owner !== undefined && missing.length > 0) {
      throw new ApiError(
        "plugin.dependency_unavailable",
        `Dependencies not available to this organization: ${missing.join(", ")}`,
        [{ dependencies: missing }],
      );
    }
    return resolved;
  }

  /**
   * The extension's state on the deployment; installed from another npm package ->
   * `extension.name_conflict`.
   */
  private async extensionState(name: string, packageName: string): Promise<ExtensionState> {
    const r = await this.db
      .selectFrom("extension_installs")
      .innerJoin("extension_packages", "extension_packages.sha256", "extension_installs.sha256")
      .select([
        "extension_installs.version",
        "extension_installs.sha256",
        "extension_packages.package_name",
      ])
      .where("extension_installs.name", "=", name)
      .executeTakeFirst();
    if (r && r.package_name !== packageName) {
      throw new ApiError(
        "extension.name_conflict",
        `Extension ${name} is already installed from package ${r.package_name}; package ${packageName} cannot use it`,
        [{ owner: await packageOwner(this.db, r.package_name, name) }],
      );
    }
    return r
      ? { kind: "installed", version: r.version, sha256: r.sha256, packageName: r.package_name }
      : { kind: "absent" };
  }

  /** The review of the extension: permissions, the change against the snapshot, warnings, action. */
  private async reviewExtension(
    pkg: ExtensionPackage,
    state: ExtensionState,
  ): Promise<PluginReviewExtension> {
    const name = pkg.section.name;
    const snap = await this.db
      .selectFrom("extension_permission_snapshots")
      .select("permissions")
      .where("plugin", "=", name)
      .executeTakeFirst();
    const set = permissionSetOfPackage(pkg);
    const warnings = migrationWarnings(pkg.migrationSql, name);
    const { added, removed } = diffPermissions(snap?.permissions as PermissionSet | undefined, set);
    const permissions = permissionGroups(set);
    const client = reviewPackageClient(pkg);
    return {
      name,
      version: pkg.section.version,
      sha256: pkg.sha256,
      ...actionOf(state, pkg.sha256, pkg.section.version),
      permissions,
      added,
      addedItems: permissionKeyItems(added),
      removed,
      warnings,
      reviewHash: extensionReviewHash(set, warnings),
      sensitive: permissions.some((g) => g.sensitive) || warnings.length > 0,
      ...(client !== undefined && { client }),
    };
  }

  private async readStored(sha256: string): Promise<ExtensionPackage> {
    const bytes = await this.blobs.get(sha256);
    return readingPackage(() =>
      readExtensionPackage(bytes, {
        maxBytes: this.config.get().packages.maxBytes,
        hostSdkVersion: SDK_VERSION,
      }),
    );
  }

  private async itemView(itemId: string): Promise<CatalogItemView> {
    const item = await this.db
      .selectFrom("catalog_items")
      .selectAll()
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    const versions = await this.db
      .selectFrom("catalog_item_versions")
      .select(["version", "source", "imported_at", "extension_sha256", "manifest", "source_format"])
      .where("item_id", "=", itemId)
      .execute();
    const facts = await itemScopeFacts(
      this.db,
      [item],
      await itemConfirmations(this.admin, [item], new Map([[item.id, versions]])),
    );
    return itemView(item, versions, 0, undefined, facts.get(item.id));
  }
}

/**
 * plugin.json as stored on the version: skills and connector templates listed explicitly (what was
 * scanned when the manifest omitted them).
 */
function normalizedManifest(pkg: PluginContents): PluginManifest {
  const { agents: _, themes: __, ...manifest } = pkg.manifest;
  return {
    ...manifest,
    skills: pkg.skills.map((s) => ({ path: `./${s.dir}` })),
    connectorTemplates: pkg.connectorTemplates.map((t) => ({ path: `./${t.path}` })),
    // listed only when there are any, so the stored manifests of other plugins stay as they were
    ...(pkg.agentTemplates.length > 0 && {
      agents: pkg.agentTemplates.map((a) => ({ path: `./${a.path}` })),
    }),
    ...(pkg.themes.length > 0 && { themes: pkg.themes.map((t) => ({ path: `./${t.path}` })) }),
  };
}

/** package.json `name`, or null without one (a git plugin; never the string "undefined"). */
function packageNameOf(pkg: PluginContents): string | null {
  const name = pkg.packageJson.name;
  return typeof name === "string" ? name : null;
}

/** The extension's deployment state -> action and current version. */
function actionOf(
  s: ExtensionState,
  sha256: string,
  version: string,
): Pick<
  PluginReviewExtension,
  "action" | "deployed" | "currentVersion" | "currentSha256" | "olderThanDeployed"
> {
  if (s.kind === "installed") {
    // A version below the deployed one is recorded in the catalog only: an import never
    // downgrades the deployment (ruling H)
    const older =
      s.sha256 !== sha256 &&
      semver.valid(version) !== null &&
      semver.valid(s.version) !== null &&
      semver.lt(version, s.version);
    return {
      action: s.sha256 === sha256 || older ? "keep" : "upgrade",
      deployed: true,
      currentVersion: s.version,
      currentSha256: s.sha256,
      ...(older && { olderThanDeployed: true as const }),
    };
  }
  return { action: "install", deployed: false, currentVersion: null, currentSha256: null };
}

/**
 * The review digest (first 32 hex of a sha256): name, version and content digest, the extension (sha256, action,
 * current version / package, its own review digest), every template field, each skill's name / path
 * / file count, the dependency resolution, the sha256 of every stored file, the format, the
 * translation report's items, the sha256 of the license text and the two review flags
 * (`claudeManifestIgnored`, `licenseTruncated`), the agent templates when there are any and the
 * themes when there are any.
 * Exported for tests. `repository` is display only.
 */
export function pluginReviewHash(
  r: Pick<
    PluginReview,
    | "name"
    | "version"
    | "contentDigest"
    | "extension"
    | "connectorTemplates"
    | "agentTemplates"
    | "themes"
    | "skills"
    | "dependencies"
    | "source"
    | "format"
    | "translation"
    | "licenseText"
    | "claudeManifestIgnored"
    | "licenseTruncated"
  >,
  files: { path: string; sha256: string }[],
): string {
  const e = r.extension;
  const lic = r.licenseText;
  // canonicalJson, not JSON.stringify: the review is stored as jsonb, which reorders object keys,
  // so a template's auth / endpoint object would hash differently at confirm (plugin.review_stale
  // on every import of a plugin whose connector template has a non-trivial auth block).
  const canonical = canonicalJson([
    ...(r.source.detail && "registry" in r.source.detail && r.source.detail.publisherProof
      ? [r.source]
      : []),
    r.name,
    r.version,
    r.contentDigest,
    e
      ? [
          e.name,
          e.sha256,
          e.action,
          e.currentVersion,
          e.currentSha256,
          e.reviewHash,
          e.revision?.hash ?? null,
        ]
      : null,
    r.connectorTemplates.map((t) => [
      t.id,
      t.plugin,
      t.connector,
      t.endpoint,
      t.auth,
      t.editableEndpoint,
    ]),
    r.skills.map((s) => [s.name, s.path, s.files]),
    r.dependencies.map((d) => [d.name, d.range, d.resolved]),
    [...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => [f.path, f.sha256]),
    // phase B: the format, the translation report (in report order) and the license text
    r.format,
    r.translation?.items.map((i) => [i.group, i.component, i.name, i.path, i.code, i.detail]) ??
      null,
    lic !== undefined ? createHash("sha256").update(lic).digest("hex") : null,
    r.claudeManifestIgnored === true,
    r.licenseTruncated === true,
    // phase C: agent templates, only when there are any (earlier digests stay the same)
    ...((r.agentTemplates ?? []).length > 0
      ? [(r.agentTemplates ?? []).map((a) => [a.path, canonicalJson(a)])]
      : []),
    // themes, only when there are any, tagged (never read as agent templates)
    ...((r.themes ?? []).length > 0
      ? [{ themes: (r.themes ?? []).map((t) => [t.id, canonicalJson(t)]) }]
      : []),
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/**
 * A connector template's icon (package path `icon`) as a `data:` URL for its review, null without
 * one. The package reader checked it is an svg or png within the size limit.
 */
function reviewIcon(
  icon: string | undefined,
  files: ReadonlyMap<string, Uint8Array>,
): string | null {
  if (icon === undefined) return null;
  const data = files.get(packagePath(icon));
  if (data === undefined) return null;
  const type = /\.png$/i.test(icon) ? "image/png" : "image/svg+xml";
  return `data:${type};base64,${Buffer.from(data).toString("base64")}`;
}

/**
 * A version change that is a downgrade (the imported version below the installed one) whose
 * version has migrations not run on this deployment -> `extension.downgrade_unsupported` (the same
 * rule as `ExtensionAdminOps.install`: extension migrations are expand-only, a downgrade can only go
 * back to a version whose migrations have all run).
 */
async function assertDowngradable(
  db: KernelSchemaDb,
  p: Pick<PluginReviewExtension, "name" | "action" | "version" | "currentVersion">,
  migrationSql: { file: string; sql: string }[],
  identity: ExtensionDbIdentity,
  connectTimeoutMs?: number,
): Promise<void> {
  if (p.action !== "upgrade" || p.currentVersion === null) return;
  if (!semver.valid(p.currentVersion) || !semver.lt(p.version, p.currentVersion)) return;
  const unrun = await unrunMigrations(
    db,
    p.name,
    migrationSql,
    () => identity.resolve(p.name),
    connectTimeoutMs,
  );
  if (unrun.length > 0) {
    throw new ApiError(
      "extension.downgrade_unsupported",
      `The plugin's extension ${p.name} ${p.version} is older than the installed ${p.currentVersion}, and that version has migrations that were never run here (${unrun.join(", ")}); extension migrations only expand, so this downgrade is not possible`,
      unrun.map((file) => ({ file })),
    );
  }
}

/** The root license text (spec §8.4; any plugin): the first of {@link LICENSE_FILES}, UTF-8. */
function licenseOf(files: ReadonlyMap<string, Uint8Array>): { text?: string; truncated: boolean } {
  for (const f of LICENSE_FILES) {
    const data = files.get(f);
    if (data === undefined) continue;
    if (data.byteLength > LICENSE_TEXT_MAX_BYTES) return { truncated: true };
    try {
      return { text: new TextDecoder("utf-8", { fatal: true }).decode(data), truncated: false };
    } catch {
      return { truncated: true };
    }
  }
  return { truncated: false };
}

/**
 * The staging rows a route may see (P3-8): the platform's (`org_id` null) without an owner, else
 * the owner org's.
 */
function ownStaging(owner: ImportOwner | undefined) {
  return (eb: ExpressionBuilder<KernelDatabase, "plugin_import_staging">) =>
    owner === undefined ? eb("org_id", "is", null) : eb("org_id", "=", owner.orgId);
}

/**
 * An org upload's custom deny, by content (ruling P3-15'): skills or agent templates ->
 * `customSkills`, connector templates -> `customConnectors`; each `deny` -> 403
 * `catalog.custom_disabled`. A package carrying neither passes; themes are covered by neither
 * switch (themes spec §6), so a themes-only upload passes.
 */
async function assertCustomContent(
  db: KernelSchemaDb,
  content: {
    skills: readonly unknown[];
    agentTemplates: readonly unknown[];
    templates: readonly unknown[];
  },
): Promise<void> {
  if (content.skills.length > 0 || content.agentTemplates.length > 0) {
    await assertCustomAllowed(db, "customSkills");
  }
  if (content.templates.length > 0) await assertCustomAllowed(db, "customConnectors");
}
