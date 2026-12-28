import type { PluginManifest } from "@capybara-hq/plugin-sdk";
import type { ClaudeEntryOverlay } from "../../claude-code/manifest.js";
import type { TranslationReport } from "../../claude-code/report.js";
import type { CheckedClientFile } from "../../client/client-files.js";
import type { ExtensionDbIdentity } from "../../db/extension-db.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { ExtensionAdminOps } from "../../extensions/admin-ops.js";
import type { ExtensionAdmin } from "../../extensions/admin-view.js";
import type { ExtensionBlobs } from "../../extensions/blobs.js";
import type { LoadedBootstrapManifest } from "../../extensions/bootstrap-extra.js";
import type { ExtensionInstalls } from "../../extensions/installs.js";
import type { PluginInstallLock } from "../../extensions/locks.js";
import type { ExtensionPackage } from "../../extensions/package.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { ApprovalScope } from "../../extensions/revision-grants.js";
import type {
  FullAccessAcknowledgement,
  RevisionGrantOutcome,
  RevisionReviews,
} from "../../extensions/revision-review.js";
import type { SuperAdminLock } from "../../identity/super-admin.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { XactLock } from "../../infra/database/xact-lock.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { KernelLogger } from "../../log.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { SkillPackageFile } from "../../skills/package.js";
import type { PrefixedStorage } from "../../storage/storage.service.js";
import type { ActorOpts, CatalogItemView, PermissionsMismatch } from "../catalog.service.js";
import type { CatalogItemLock } from "../locks.js";
import type { PlatformComponents, PreparedSync } from "../platform-components.js";
import type { PluginContents } from "../plugin-package.js";
import type { PluginScope } from "../scope.js";
import type {
  ExtensionDeployResult,
  ImportOwner,
  PluginConfirmResult,
  PluginImportSource,
  PluginPrepareExpect,
  PluginReview,
  PluginReviewAgentTemplate,
  PluginReviewExtension,
  PluginReviewTemplate,
  PluginReviewTheme,
  PluginSourceFormat,
  ReviewProvenance,
  ReviewPublisher,
} from "./types.js";

export interface PluginConfirmInput {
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
   * which moves the extension with its own rollback.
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

export type ImportActorOpts = ActorOpts & { operator?: true };

/** What prepare stages for confirm (`plugin_import_staging.manifest`). */
export interface StagedPlugin {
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

/** The deployment state of the plugin's extension. */
export type ExtensionState =
  | { kind: "installed"; version: string; sha256: string; packageName: string }
  | { kind: "absent" };

/** Output of content validation for a prepared plugin package. */
export interface CheckedContent {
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
}

export interface PrepareResult {
  stagingId: string;
  review: PluginReview;
  permissionKeys: string[];
  permissionsMismatch: PermissionsMismatch;
}

export type PrepareOpts = ImportActorOpts & {
  expect?: PluginPrepareExpect;
  fallback?: { name: string; version?: string; publisher: string };
  provenance?: ReviewProvenance;
  claudeManifestIgnored?: true;
  /** An org upload (a `file` source only, ruling P3-7). */
  owner?: ImportOwner;
  /** The revision's classified publisher evidence (npm sources). */
  publisher?: ReviewPublisher;
};

export type PrepareGitOpts = ImportActorOpts & {
  expect?: PluginPrepareExpect;
  /**
   * `version` is the entry's version, else derived from the commit (spec §5.3); `entryVersion`
   * is the entry's own (a Claude Code plugin reports where its version came from).
   */
  fallback: { name: string; version: string; publisher: string; entryVersion?: string };
  provenance?: ReviewProvenance;
  /** The Claude Code marketplace entry's overlay (the entry's components and `strict`). */
  claude?: ClaudeEntryOverlay;
};

export type PrepareContentsOpts = ImportActorOpts & {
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
};

export interface CommitInput {
  stagingId: string;
  review: PluginReview;
  staged: StagedPlugin;
  src: PluginImportSource;
  manifest: StagedPlugin["manifest"];
  objectPrefix: string | null;
  publisherRechecked: boolean;
}

export interface CommitScope {
  scope: PluginScope;
  orgs: string[];
  owner?: ImportOwner;
  shareable?: boolean;
}

export interface CommitResult {
  itemId: string;
  /** This confirm created the catalog item (a first import of the name). */
  created: boolean;
  now: PluginReviewExtension | undefined;
  grant?: RevisionGrantOutcome;
}

/** Live host adapter passed to submodules; resolves deps and methods dynamically on `PluginImport`. */
export interface PluginImportHost {
  readonly db: KernelSchemaDb;
  readonly adminLock: SuperAdminLock;
  readonly orgLock: OrgLock;
  readonly installLock: PluginInstallLock;
  readonly itemLock: CatalogItemLock;
  readonly config: KernelConfigService;
  readonly extensionDbIdentity: ExtensionDbIdentity;
  readonly files: PrefixedStorage;
  readonly connectorsLoaded: boolean;
  readonly installs: ExtensionInstalls;
  readonly ops: ExtensionAdminOps;
  readonly admin: ExtensionAdmin;
  readonly blobs: ExtensionBlobs;
  readonly registry: ExtensionRegistry;
  readonly log: KernelLogger;
  readonly xactLock: XactLock;
  readonly platform: PlatformComponents;
  readonly outbox: Pick<OutboxService, "add" | "addMany">;
  readonly hints: HintPublisher;
  readonly revisionReviews: RevisionReviews;
  authorizeActor(actor: string | null, owner?: ImportOwner): Promise<void>;
  authorize(actor: string | null, owner?: ImportOwner): Promise<void>;
  prepare(
    actor: string | null,
    bytes: Uint8Array,
    source: PluginImportSource,
    opts?: PrepareOpts,
  ): Promise<PrepareResult>;
  prepareContents(
    actor: string | null,
    pkg: PluginContents,
    tgz: { bytes?: Uint8Array; size: number },
    source: PluginImportSource,
    opts: PrepareContentsOpts,
  ): Promise<PrepareResult>;
  withPrivateEndpoints(review: PluginReview, keys?: readonly string[]): PluginReview;
  writeStaging(
    actor: string | null,
    stagingId: string,
    review: PluginReview,
    staged: StagedPlugin,
    objectPrefix: string | null,
    src: PluginImportSource,
    opts: ActorOpts,
    owner: ImportOwner | undefined,
    displayFiles: { sha256: string; data: Uint8Array }[],
  ): Promise<void>;
  confirmStaging(
    actor: string | null,
    stagingId: string,
    input: PluginConfirmInput,
    opts: ImportActorOpts & { owner?: ImportOwner },
    bootstrap: boolean,
    bootstrapManifest?: LoadedBootstrapManifest,
  ): Promise<PluginConfirmResult>;
  importScope(
    stagingId: string,
    name: string,
    target: Pick<PluginConfirmInput, "scope" | "orgs">,
    owner: ImportOwner | undefined,
  ): Promise<{ scope: PluginScope; orgs: string[]; approval: ApprovalScope }>;
  reviewAtScope(
    review: PluginReview,
    staged: StagedPlugin,
    approvalScope: ApprovalScope,
    operator: boolean,
    stored?: ExtensionPackage,
  ): Promise<PluginReview>;
  itemApprovalScope(itemId: string | undefined): Promise<ApprovalScope>;
  prepareFirstVersion(
    staged: StagedPlugin,
    objectPrefix: string | null,
  ): Promise<PreparedSync | undefined>;
  commit(
    actor: string | null,
    c: CommitInput,
    scope: CommitScope,
    stored: ExtensionPackage | undefined,
    opts: ImportActorOpts,
    prepared: PreparedSync | undefined,
    updateFollows: boolean,
    ack: FullAccessAcknowledgement | undefined,
  ): Promise<CommitResult>;
  deploy(
    actor: string | null,
    review: PluginReview,
    itemId: string,
    p: PluginReviewExtension,
    opts: ActorOpts,
    enable: boolean,
    bootstrapManifest?: LoadedBootstrapManifest,
  ): Promise<ExtensionDeployResult>;
  cleanupStagingRows(): Promise<number>;
  cleanupOne(r: { id: string; object_prefix: string | null }): Promise<boolean>;
  checkExpected(
    pkg: PluginContents,
    expect: PluginPrepareExpect | undefined,
    format?: PluginSourceFormat,
  ): void;
  assertNotDeclared(name: string): void;
  checkContent(
    pkg: PluginContents,
    format: PluginSourceFormat,
    standaloneFiles: readonly CheckedClientFile[],
  ): CheckedContent;
  resolveDependencies(
    m: PluginManifest,
    owner?: ImportOwner,
  ): Promise<PluginReview["dependencies"]>;
  extensionState(name: string, packageName: string): Promise<ExtensionState>;
  reviewExtension(pkg: ExtensionPackage, state: ExtensionState): Promise<PluginReviewExtension>;
  readStored(sha256: string): Promise<ExtensionPackage>;
  itemView(itemId: string): Promise<CatalogItemView>;
}
