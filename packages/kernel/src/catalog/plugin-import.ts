import type { PluginManifest } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { CheckedClientFile } from "../client/client-files.js";
import { ConfiguredExtensionDbIdentity, type ExtensionDbIdentity } from "../db/extension-db.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ExtensionAdminOps } from "../extensions/admin-ops.js";
import { ExtensionAdmin } from "../extensions/admin-view.js";
import { ExtensionBlobs } from "../extensions/blobs.js";
import type { LoadedBootstrapManifest } from "../extensions/bootstrap-extra.js";
import { ExtensionInstalls } from "../extensions/installs.js";
import { PluginInstallLock } from "../extensions/locks.js";
import type { ExtensionPackage } from "../extensions/package.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import type { ApprovalScope } from "../extensions/revision-grants.js";
import { type FullAccessAcknowledgement, RevisionReviews } from "../extensions/revision-review.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import { type PrefixedStorage, StorageService } from "../storage/storage.service.js";
import type { ActorOpts, CatalogItemView, PermissionsMismatch } from "./catalog.service.js";
import { CatalogItemLock } from "./locks.js";
import { PlatformComponents, type PreparedSync } from "./platform-components.js";
import * as cleanupOps from "./plugin-import/cleanup.js";
import { commitStagingIn } from "./plugin-import/commit.js";
import * as confirmOps from "./plugin-import/confirm.js";
import * as contentOps from "./plugin-import/content.js";
import { withPrivateEndpointsOf } from "./plugin-import/helpers.js";
import type {
  CheckedContent,
  CommitInput,
  CommitResult,
  CommitScope,
  ExtensionState,
  ImportActorOpts,
  PluginConfirmInput,
  PluginImportHost,
  PrepareContentsOpts,
  PrepareGitOpts,
  PrepareOpts,
  PrepareResult,
  StagedPlugin,
} from "./plugin-import/host.js";
import * as prepareOps from "./plugin-import/prepare.js";
import * as scopeReviewOps from "./plugin-import/scope-review.js";
import { writeStagingIn } from "./plugin-import/stage.js";
import type {
  ExtensionDeployResult,
  ImportOwner,
  PluginConfirmResult,
  PluginImportSource,
  PluginPrepareExpect,
  PluginReview,
  PluginReviewExtension,
  PluginSourceFormat,
  StagedTarget,
} from "./plugin-import/types.js";
import type { PluginContents } from "./plugin-package.js";
import type { PluginScope } from "./scope.js";

export { catalogPackageError, pluginReviewHash } from "./plugin-import/helpers.js";
export {
  type ExtensionDeployResult,
  type ExtensionReviewAction,
  type ImportOwner,
  LICENSE_TEXT_MAX_BYTES,
  PLUGIN_STAGING_TTL_MS,
  type PluginConfirmResult,
  type PluginImportSource,
  type PluginPrepareExpect,
  type PluginReview,
  type PluginReviewAgentConnector,
  type PluginReviewAgentTemplate,
  type PluginReviewAutomationTemplate,
  type PluginReviewExtension,
  type PluginReviewTemplate,
  type PluginReviewTheme,
  type PluginSourceFormat,
  type ReviewProvenance,
  type ReviewPublisher,
  type StagedTarget,
} from "./plugin-import/types.js";

/**
 * Platform import of a plugin (package ecosystem spec §4.3): one review for every plugin, whatever
 * it contains (an extension, skills, connector templates, dependencies), confirmed once.
 *
 * prepare: the tgz is always hostile input, and **nothing is written until every check passes**
 * (F-AD): `readPluginPackage` (plugin.json, package.json, listed / scanned skills and templates,
 * icons), the extension's module graph and migrations (`readExtensionPackage`), the extension's
 * deployment state (config-declared names are refused; name ownership; a downgrade to a version
 * with unrun migrations is refused), each skill by the skill package rules, each connector
 * template against the connector loaded on this replica (or statically when the connector is
 * provided by the plugin's own extension or by a dependency), the catalog name / version conflicts
 * and the actor still a super admin. Dependencies are only resolved against the imported catalog
 * versions for the review (an unresolved one does not block the import, spec §4.1); they are never
 * fetched. Only then is the extension handed to `ExtensionInstalls.ingest` (source `catalog`), the
 * skill / template files written to object storage, the display files (icons, setup guide files;
 * `catalog-files.ts`) written to PG with a staging row (24 hours), and `catalog.plugin_staged`
 * audited. A display file inside a skill directory or at a template's path goes to both places:
 * each reader finds it where it looks.
 *
 * confirm: `reviewHash` must match the staging; in one transaction it deletes the staging row
 * (confirm works once), locks the extension name and recomputes its deployment state (installed /
 * upgraded or swapped after the review -> `plugin.review_stale`), confirms its revision grant,
 * and creates the item (with the scope the admin chose, default `optional`) or adds the version
 * (`manifest` = the normalized plugin.json, `extension_sha256`, the files under the staging
 * prefix); an item's first usable version also gets its platform component rows there (their files
 * copied before, keyed by content: a failure leaves nothing a retry copies again; no job heals an
 * item later). After the commit the plugin's own extension is installed on the deployment and
 * enabled (`ExtensionAdminOps.install` + `enable`; each replica reconciles). A deploy failure is
 * returned in the result; the revision grant stays bound to the reviewed bytes.
 *
 * Expired staging is cleaned by the maintenance job `app-staging-cleanup`
 * ({@link PluginImport.cleanupExpired}): it deletes the staging row and its object prefix, then the
 * display files (`catalog_files`) nothing lists any more; a stored extension package stays in the
 * content-addressed `extension_packages` (the same as importing the same tgz again; without an
 * install record referencing it it is never loaded).
 */
@Injectable()
export class PluginImport {
  /** Where plugin files go (the kernel's object storage; none in the CLI, see {@link useCliStorage}). */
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
  ) {
    this.files = storage;
  }

  /** The kernel-schema handle of the current context (the transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): PluginImportHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get adminLock() {
        return self.adminLock;
      },
      get orgLock() {
        return self.orgLock;
      },
      get installLock() {
        return self.installLock;
      },
      get itemLock() {
        return self.itemLock;
      },
      get config() {
        return self.config;
      },
      get extensionDbIdentity() {
        return self.extensionDbIdentity;
      },
      get files() {
        return self.files;
      },
      get connectorsLoaded() {
        return self.connectorsLoaded;
      },
      get installs() {
        return self.installs;
      },
      get ops() {
        return self.ops;
      },
      get admin() {
        return self.admin;
      },
      get blobs() {
        return self.blobs;
      },
      get registry() {
        return self.registry;
      },
      get log() {
        return self.log;
      },
      get xactLock() {
        return self.xactLock;
      },
      get platform() {
        return self.platform;
      },
      get outbox() {
        return self.outbox;
      },
      get hints() {
        return self.hints;
      },
      get revisionReviews() {
        return self.revisionReviews;
      },
      authorizeActor: (...a) => self.authorizeActor(...a),
      authorize: (...a) => self.authorize(...a),
      prepare: (...a) => self.prepare(...a),
      prepareContents: (...a) => self.prepareContents(...a),
      withPrivateEndpoints: (...a) => self.withPrivateEndpoints(...a),
      writeStaging: (...a) => self.writeStaging(...a),
      confirmStaging: (...a) => self.confirmStaging(...a),
      importScope: (...a) => self.importScope(...a),
      reviewAtScope: (...a) => self.reviewAtScope(...a),
      itemApprovalScope: (...a) => self.itemApprovalScope(...a),
      prepareFirstVersion: (...a) => self.prepareFirstVersion(...a),
      commit: (...a) => self.commit(...a),
      deploy: (...a) => self.deploy(...a),
      cleanupStagingRows: (...a) => self.cleanupStagingRows(...a),
      cleanupOne: (...a) => self.cleanupOne(...a),
      checkExpected: (...a) => self.checkExpected(...a),
      assertNotDeclared: (...a) => self.assertNotDeclared(...a),
      checkContent: (...a) => self.checkContent(...a),
      resolveDependencies: (...a) => self.resolveDependencies(...a),
      extensionState: (...a) => self.extensionState(...a),
      reviewExtension: (...a) => self.reviewExtension(...a),
      readStored: (...a) => self.readStored(...a),
      itemView: (...a) => self.itemView(...a),
    };
  }

  /**
   * CLI only (like `ExtensionHost.noteInspected`): the CLI has no object store, so plugin files are
   * refused, and connector templates get static checks only (the CLI loads no connector). Called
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
    opts: PrepareOpts = {},
  ): Promise<PrepareResult> {
    return prepareOps.preparePackage(this.host(), actor, bytes, source, opts);
  }

  /**
   * Checks and stages a plugin read from a git commit (`files` relative to the plugin root; see
   * `git-source.ts`): the same checks as a tgz (`readPluginFiles`), with package.json
   * optional (spec §4.1) and a skills-only tree without plugin.json named by `fallback` (Decision
   * 3). A plugin with an extension needs package.json (its peerDependencies ranges are checked as
   * for a tgz) and its build output; its files are packed into a deterministic tgz, which is what
   * the package store keeps and the deployment installs. Returns what {@link prepare} returns.
   */
  async prepareGit(
    actor: string | null,
    files: Map<string, Uint8Array>,
    source: PluginImportSource,
    opts: PrepareGitOpts,
  ): Promise<PrepareResult> {
    return prepareOps.prepareGitPackage(this.host(), actor, files, source, opts);
  }

  private async prepareContents(
    actor: string | null,
    pkg: PluginContents,
    tgz: { bytes?: Uint8Array; size: number },
    source: PluginImportSource,
    opts: PrepareContentsOpts,
  ): Promise<PrepareResult> {
    return prepareOps.prepareContentsFlow(this.host(), actor, pkg, tgz, source, opts);
  }

  /**
   * The review with its extension's private endpoint aliases as the live config sees them now
   * (#1536): display only, never hashed or stored. `keys` are the revision's canonical permission
   * keys; without them (a stored review) its display rows and the keys lacking purposes.
   */
  withPrivateEndpoints(review: PluginReview, keys?: readonly string[]): PluginReview {
    return withPrivateEndpointsOf(this.host(), review, keys);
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
    return writeStagingIn(
      this.host(),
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
  }

  /** Fetches a plugin from the configured npm registry (verified by `dist.integrity`), then prepares it. */
  async prepareNpm(
    actor: string | null,
    input: { package: string; version?: string },
    opts: ImportActorOpts = {},
  ): Promise<{ stagingId: string; review: PluginReview }> {
    return prepareOps.prepareNpmPackage(this.host(), actor, input, opts);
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
    return scopeReviewOps.readStaged(this.host(), stagingId, owner, target);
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
    return scopeReviewOps.readStagedTarget(this.host(), stagingId, owner);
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
    return confirmOps.confirmStagingFlow(
      this.host(),
      actor,
      stagingId,
      input,
      opts,
      bootstrap,
      bootstrapManifest,
    );
  }

  private async importScope(
    stagingId: string,
    name: string,
    target: Pick<PluginConfirmInput, "scope" | "orgs">,
    owner: ImportOwner | undefined,
  ): Promise<{ scope: PluginScope; orgs: string[]; approval: ApprovalScope }> {
    return scopeReviewOps.resolveImportScope(this.host(), stagingId, name, target, owner);
  }

  private async reviewAtScope(
    review: PluginReview,
    staged: StagedPlugin,
    approvalScope: ApprovalScope,
    operator: boolean,
    stored?: ExtensionPackage,
  ): Promise<PluginReview> {
    return scopeReviewOps.recomputeReviewAtScope(
      this.host(),
      review,
      staged,
      approvalScope,
      operator,
      stored,
    );
  }

  private async itemApprovalScope(itemId: string | undefined): Promise<ApprovalScope> {
    return scopeReviewOps.readItemApprovalScope(this.host(), itemId);
  }

  private async prepareFirstVersion(
    staged: StagedPlugin,
    objectPrefix: string | null,
  ): Promise<PreparedSync | undefined> {
    return scopeReviewOps.prepareFirstVersionComponents(this.host(), staged, objectPrefix);
  }

  @Transactional()
  private async commit(
    actor: string | null,
    c: CommitInput,
    scope: CommitScope,
    stored: ExtensionPackage | undefined,
    opts: ImportActorOpts,
    prepared: PreparedSync | undefined,
    updateFollows: boolean,
    ack: FullAccessAcknowledgement | undefined,
  ): Promise<CommitResult> {
    return commitStagingIn(
      this.host(),
      actor,
      c,
      scope,
      stored,
      opts,
      prepared,
      updateFollows,
      ack,
    );
  }

  private async deploy(
    actor: string | null,
    review: PluginReview,
    itemId: string,
    p: PluginReviewExtension,
    opts: ActorOpts,
    enable: boolean,
    bootstrapManifest?: LoadedBootstrapManifest,
  ): Promise<ExtensionDeployResult> {
    return confirmOps.deployExtension(
      this.host(),
      actor,
      review,
      itemId,
      p,
      opts,
      enable,
      bootstrapManifest,
    );
  }

  /**
   * Deletes expired staging rows and their object prefixes (maintenance job `app-staging-cleanup`),
   * then the unused display files (`sweepDisplayFiles`). Row by row: objects first, then the
   * row (a failed object delete keeps the row for the next round); concurrent replicas skip each
   * other's rows (`SKIP LOCKED`). Returns the rows deleted.
   */
  async cleanupExpired(): Promise<number> {
    return cleanupOps.cleanupExpiredFlow(this.host());
  }

  private async cleanupStagingRows(): Promise<number> {
    return cleanupOps.cleanupStagingRowsFlow(this.host());
  }

  @Transactional()
  private async cleanupOne(r: { id: string; object_prefix: string | null }): Promise<boolean> {
    return cleanupOps.cleanupOneStagingRowIn(this.host(), r);
  }

  private checkExpected(
    pkg: PluginContents,
    expect: PluginPrepareExpect | undefined,
    format: PluginSourceFormat = "capybara",
  ): void {
    contentOps.checkExpectedCore(pkg, expect, format);
  }

  private assertNotDeclared(name: string): void {
    contentOps.assertNotDeclaredCore(this.host(), name);
  }

  private checkContent(
    pkg: PluginContents,
    format: PluginSourceFormat,
    standaloneFiles: readonly CheckedClientFile[],
  ): CheckedContent {
    return contentOps.checkContentCore(this.host(), pkg, format, standaloneFiles);
  }

  private async resolveDependencies(
    m: PluginManifest,
    owner?: ImportOwner,
  ): Promise<PluginReview["dependencies"]> {
    return contentOps.resolveDependenciesCore(this.host(), m, owner);
  }

  private async extensionState(name: string, packageName: string): Promise<ExtensionState> {
    return contentOps.extensionStateCore(this.host(), name, packageName);
  }

  private async reviewExtension(
    pkg: ExtensionPackage,
    state: ExtensionState,
  ): Promise<PluginReviewExtension> {
    return contentOps.reviewExtensionCore(this.host(), pkg, state);
  }

  private async readStored(sha256: string): Promise<ExtensionPackage> {
    return contentOps.readStoredCore(this.host(), sha256);
  }

  private async itemView(itemId: string): Promise<CatalogItemView> {
    return scopeReviewOps.readItemView(this.host(), itemId);
  }
}
