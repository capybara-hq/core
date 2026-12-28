// The platform plugin update (plugin and component management spec §7, plugin scope phase 2,
// Task 7): a platform plugin has one version for the deployment, so an update is previewed and
// confirmed once by the super admin, per component. The per-org upgrade routes are retired (ruling
// F2).
import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ExtensionAdminOps } from "../extensions/admin-ops.js";
import { ExtensionBlobs } from "../extensions/blobs.js";
import type { LoadedBootstrapManifest } from "../extensions/bootstrap-extra.js";
import { PluginInstallLock } from "../extensions/locks.js";
import type { PermissionApproveResult } from "../extensions/permissions.schemas.js";
import { ExtensionPermissions } from "../extensions/permissions.service.js";
import { PluginGuides } from "../extensions/plugin-guides.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { OfficialPublisherProof } from "../packages/official-publisher.js";
import { StorageService } from "../storage/storage.service.js";
import type { ThemePreview } from "../themes/theme-usage.js";
import { ConnectorsService, type PreparedTemplateUpdate } from "../tools/connectors.service.js";
import { CatalogItemLock } from "./locks.js";
import { PlatformComponents, type PreparedSync } from "./platform-components.js";
import { PluginInstaller } from "./plugin-install.js";
import * as commitOps from "./plugin-upgrade/commit.js";
import * as diffOps from "./plugin-upgrade/diff.js";
import * as executeOps from "./plugin-upgrade/execute.js";
import { itemNotFound, UUID_RE } from "./plugin-upgrade/helpers.js";
import type { PlatformUpgradeHost, UpdaterPermissions } from "./plugin-upgrade/host.js";
import * as previewOps from "./plugin-upgrade/preview.js";
import * as queryOps from "./plugin-upgrade/queries.js";
import type {
  ConnectorChange,
  ConnectorCreate,
  ExtensionStep,
  LiveComponents,
  OwnerMode,
  PlatformUpdateInput,
  PlatformUpdatePreview,
  PlatformUpdateResult,
  Pre,
  TargetContents,
  TargetReview,
  UpdateActorOpts,
  UpdateDiff,
  UpdateMode,
  UpdateTarget,
  VersionRow,
} from "./plugin-upgrade/types.js";
import type { PublisherEvidence } from "./provenance.js";
import type { PluginScope } from "./scope.js";
import { PluginScopeSync } from "./scope-sync.js";

export type {
  PlatformUpdateComponent,
  PlatformUpdateConnectorOrg,
  PlatformUpdateInput,
  PlatformUpdatePreview,
  PlatformUpdateResult,
  TargetReview,
  UpdateChange,
  UpdateTarget,
} from "./plugin-upgrade/types.js";

/**
 * The platform plugin update (spec §7; ruling F2 retires the per-org upgrades):
 * - **preview** diffs the platform's current components of the plugin (the version recorded in
 *   `catalog_items.platform_synced_version`, components updated on their own included) against a
 *   catalog version: each skill (by name, by its files' digest), agent template (by name, canonical
 *   definition) and connector template (by id, canonical file) is `added`, `removed`, `same`, or
 *   `upgrade` / `downgrade` (the target's direction from the component's catalog version). It marks
 *   components updated on their own, components with their own scope and the orgs whose linked
 *   copy is pinned; lists removed components agents still use (they stay, spec §7.3), the org
 *   connectors made from changed templates (all orgs, ruling E2; `credentialsReset` when the
 *   credential shape changed), the connectors it creates from the templates it turns on (added,
 *   or no longer shipped off; plugin pages spec §5.2.3) with the setup state each starts in, the
 *   templates it turns off (now shipped off, on only by default), the orgs where the scope sync
 *   owed with it will install the plugin, the deployment's extension move, and a `diffHash`. Refused: same version, a disabled or deleted
 *   item, a target without the extension the deployment runs for it or moving a config-declared
 *   one, a template moving to another connector, a plugin another platform plugin depends on
 *   outside its range, and an added skill whose name is taken where the plugin is on (rule 10).
 * - **update** runs under a Redis lock per item (another update -> `plugin.install_in_progress`):
 *   the extension first (`ExtensionAdminOps.install`, enabled when the update installs it; added
 *   permissions wait for the admin's approval as for any extension upgrade), then one transaction
 *   under the item name's lock that recomputes the diff (`plugin.upgrade_stale` on a difference)
 *   and writes the platform versions (`PlatformComponents.applySyncIn`, which records
 *   `platform_synced_version`), the removals (a component no agent uses is soft-deleted, so
 *   unpinned linked copies go with it; pinned copies keep their own version; a removed connector
 *   template leaves its connectors as the orgs' own), clears the pins of linked copies, fans
 *   changed templates out to every connector made from them (`applyTemplateIn`, under each org's
 *   row lock, credentials cleared only for a changed credential shape), creates the connectors of
 *   the templates it turns on (`ConnectorsService.createDeferredIn`, no outbound call, those orgs
 *   locked with the others), moves every org install to the version and audits
 *   `plugin.platform_updated`; the scope sync of the item and its dependencies is owed in that
 *   transaction (orgs get new dependencies by rule 9). A failure rolls the transaction back and
 *   puts the extension back where it was (audit `plugin.platform_update_failed`, 502
 *   `plugin.upgrade_failed`); files copied to `deployment/platform/` stay unreferenced.
 * Transaction size: the whole fan-out (every changed template's connectors and every created
 * connector, in every org where the plugin is on) is one transaction holding every touched org's
 * row lock, with no batching; it grows with orgs x templates, so a deployment with very many orgs
 * sees one long transaction (and other writes to those orgs waiting) per update. Deferred
 * connectors (ruling R27) add one outbox row per org and no connector rows. Builtin plugins get no
 * created connectors (ruling R28).
 * Storage is never read or written inside the transaction: the target's contents (and the
 * extension package, for `needsApproval`) are read and the platform files copied
 * (`PlatformComponents.prepareSync`) after the Redis lock is taken and before the transaction,
 * which reuses them and writes rows only (`applySyncIn`). The confirm-time diff treats the
 * extension this update moved as expected (the install record must point at that package).
 * Recovery: a process that dies between the extension step and the transaction leaves the
 * deployment on the target's extension with the platform components unchanged; a new preview
 * then shows the extension unchanged (`extension: null`) and the components still to move, and
 * confirming it completes the update (or an update back to the old version moves it back).
 * No in-process state.
 */
@Injectable()
export class PlatformPluginUpdater {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(KernelEvents) private readonly events: KernelEvents,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(CatalogItemLock) private readonly itemLock: CatalogItemLock,
    @Inject(PluginInstallLock) private readonly installLock: PluginInstallLock,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(ExtensionAdminOps) private readonly ops: ExtensionAdminOps,
    @Inject(ExtensionBlobs) private readonly blobs: ExtensionBlobs,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(PlatformComponents) private readonly platform: PlatformComponents,
    /** Template dependencies (the deployed connector kinds). */
    @Inject(PluginInstaller) private readonly installer: PluginInstaller,
    @Inject(ConnectorsService) private readonly connectors: ConnectorsService,
    @Inject(PluginScopeSync) private readonly sync: PluginScopeSync,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** The connector template guides an update changes (the preview's `guideChanges`). */
    @Inject(PluginGuides) private readonly guides: Pick<PluginGuides, "templateGuideChanges">,
    /** Owes the template connector ensure of the orgs with a deferred connector (ruling R27). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
    /** The target revision's permission review and its in-flow approval (#1512). */
    @Inject(ExtensionPermissions)
    private readonly permissions: UpdaterPermissions,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): PlatformUpgradeHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get xactLock() {
        return self.xactLock;
      },
      get events() {
        return self.events;
      },
      get adminLock() {
        return self.adminLock;
      },
      get itemLock() {
        return self.itemLock;
      },
      get installLock() {
        return self.installLock;
      },
      get orgLock() {
        return self.orgLock;
      },
      get locks() {
        return self.locks;
      },
      get storage() {
        return self.storage;
      },
      get registry() {
        return self.registry;
      },
      get ops() {
        return self.ops;
      },
      get blobs() {
        return self.blobs;
      },
      get config() {
        return self.config;
      },
      get platform() {
        return self.platform;
      },
      get installer() {
        return self.installer;
      },
      get connectors() {
        return self.connectors;
      },
      get sync() {
        return self.sync;
      },
      get log() {
        return self.log;
      },
      get guides() {
        return self.guides;
      },
      get outbox() {
        return self.outbox;
      },
      get hints() {
        return self.hints;
      },
      get permissions() {
        return self.permissions;
      },
      expectedPublisher: (...a) => self.expectedPublisher(...a),
      targetReview: (...a) => self.targetReview(...a),
      withGuideChanges: (...a) => self.withGuideChanges(...a),
      lockUpdateOrgs: (...a) => self.lockUpdateOrgs(...a),
      orgNamesOf: (...a) => self.orgNamesOf(...a),
      assertOwnedItem: (...a) => self.assertOwnedItem(...a),
      authorizeOwner: (...a) => self.authorizeOwner(...a),
      locked: (...a) => self.locked(...a),
      updateLocked: (...a) => self.updateLocked(...a),
      auditFailure: (...a) => self.auditFailure(...a),
      verifyStoredPublisher: (...a) => self.verifyStoredPublisher(...a),
      commit: (...a) => self.commit(...a),
      prepare: (...a) => self.prepare(...a),
      createTemplateConnectorIn: (...a) => self.createTemplateConnectorIn(...a),
      diff: (...a) => self.diff(...a),
      readContents: (...a) => self.readContents(...a),
      extensionTarget: (...a) => self.extensionTarget(...a),
      checkDependents: (...a) => self.checkDependents(...a),
      liveComponents: (...a) => self.liveComponents(...a),
      themesLost: (...a) => self.themesLost(...a),
      scopeInstallsOf: (...a) => self.scopeInstallsOf(...a),
      pluginOrgs: (...a) => self.pluginOrgs(...a),
      appliedPluginOrgs: (...a) => self.appliedPluginOrgs(...a),
      liveOrgs: (...a) => self.liveOrgs(...a),
    };
  }

  /** The update preview (see the class comment); writes nothing. */
  async preview(itemId: string, version: string): Promise<PlatformUpdatePreview> {
    return previewOps.previewUpdate(this.host(), itemId, version);
  }

  private async expectedPublisher(to: VersionRow): Promise<PublisherEvidence | undefined> {
    return previewOps.resolveExpectedPublisher(this.host(), to);
  }

  private async targetReview(
    itemId: string,
    d: UpdateDiff,
    publisher: PublisherEvidence | undefined,
  ): Promise<TargetReview | undefined> {
    return previewOps.resolveTargetReview(this.host(), itemId, d, publisher);
  }

  /**
   * The update preview of a version staged for import, not imported yet (the platform's import and
   * update, `PlatformImportUpdate`): the same diff as {@link preview}, with the target read from the
   * staging (`target`, whose files are where the import's version row will point), so the
   * `diffHash` is the one {@link updateHeld} recomputes after the import. Writes nothing.
   */
  async previewStaged(
    itemId: string,
    version: string,
    target: UpdateTarget,
  ): Promise<PlatformUpdatePreview> {
    return previewOps.previewStagedUpdate(this.host(), itemId, version, target);
  }

  /** The preview of a diff with the template guides it changes. */
  private async withGuideChanges(d: UpdateDiff): Promise<PlatformUpdatePreview> {
    return previewOps.buildWithGuideChanges(this.host(), d);
  }

  /**
   * The update preview of a new version of an org's own plugin (ruling P3-12): the item must be
   * owned by `orgId` (else 404, as for any item the org cannot see), the target carries no
   * extension (an extension-bearing version waits for the super admin, plan Task 6), and a target
   * dropping the deployment's extension is allowed (P3-12'). `staged` is the target read from the
   * org's staging (pre-flight F3); without it the imported version `version` is read. The route
   * authorizes the org admin; writes nothing.
   */
  async previewForOwner(
    orgId: string,
    itemId: string,
    version: string,
    staged?: UpdateTarget,
  ): Promise<PlatformUpdatePreview> {
    return previewOps.previewUpdateForOwner(this.host(), orgId, itemId, version, staged);
  }

  private async lockUpdateOrgs(
    itemId: string,
    creating: readonly string[],
    acting?: { orgId: string; actor: string },
  ): Promise<Set<string>> {
    return commitOps.lockOrgsForUpdate(this.host(), itemId, creating, acting);
  }

  /** The names of the orgs a preview mentions, by id (an owner's preview, see `orgNames`). */
  private async orgNamesOf(p: PlatformUpdatePreview): Promise<Record<string, string>> {
    return queryOps.queryOrgNamesOf(this.host(), p);
  }

  /**
   * Applies a new version of an org's own plugin for its owner (ruling P3-12, see
   * {@link previewForOwner}): the actor must be an admin of the owner org (`catalog.upload`,
   * re-checked under the org row lock in the transaction), then the platform update as
   * {@link update} does, also removing the extension when the target drops it. In the update's
   * transaction the orgs using the shared plugin are told (`shared_item_updated`, one notice per
   * plugin).
   */
  async updateAsOwner(
    orgId: string,
    actor: string,
    itemId: string,
    version: string,
    diffHash: string,
    opts: { actorTokenId?: string } = {},
  ): Promise<PlatformUpdateResult> {
    return executeOps.updateAsOwnerFlow(this.host(), orgId, actor, itemId, version, diffHash, opts);
  }

  /** Check ownership before widening the preview or update. The diff checks it again. */
  private async assertOwnedItem(orgId: string, itemId: string): Promise<void> {
    return queryOps.assertOrgOwnedItem(this.host(), orgId, itemId);
  }

  /** The actor is an admin of the owner org (a read of the membership under the org row lock). */
  @Transactional()
  private async authorizeOwner(orgId: string, actor: string): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actor, "catalog.upload");
  }

  /** Runs `f` holding the item's update lock (another update -> `plugin.install_in_progress`). */
  private async locked<T>(itemId: string, f: () => Promise<T>): Promise<T> {
    return executeOps.runWithItemLock(this.host(), itemId, f);
  }

  /**
   * Runs `f` holding the item's update lock (the one every platform update of the item takes;
   * another holder -> 409 `plugin.install_in_progress`).
   */
  withItemLock<T>(itemId: string, f: () => Promise<T>): Promise<T> {
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    return this.locked(itemId, f);
  }

  /**
   * {@link update} for a caller already holding the item's update lock ({@link withItemLock}):
   * the platform's import and update runs its import and this update under one hold.
   */
  async updateHeld(
    actor: string,
    itemId: string,
    input: PlatformUpdateInput,
    opts: UpdateActorOpts = {},
  ): Promise<PlatformUpdateResult> {
    return this.updateLocked(actor, itemId, input, opts, undefined, "reviewed-import");
  }

  /**
   * Runs an update confirmed with the preview's `diffHash` (see the class comment).
   */
  async update(
    actor: string | null,
    itemId: string,
    input: PlatformUpdateInput,
    opts: UpdateActorOpts = {},
  ): Promise<PlatformUpdateResult> {
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    return this.locked(itemId, () => this.updateLocked(actor, itemId, input, opts));
  }

  /** Applies a bootstrap pin whose extension is reviewed by the bootstrap batch. */
  async updateBootstrap(
    itemId: string,
    input: Omit<PlatformUpdateInput, "fullAccessAcknowledgement">,
    bootstrapManifest?: LoadedBootstrapManifest,
  ) {
    return this.withItemLock(itemId, () =>
      this.updateLocked(null, itemId, input, {}, undefined, "bootstrap", bootstrapManifest),
    );
  }

  private async updateLocked(
    actor: string | null,
    itemId: string,
    input: PlatformUpdateInput,
    opts: UpdateActorOpts,
    owner?: OwnerMode,
    mode: UpdateMode = "standalone",
    bootstrapManifest?: LoadedBootstrapManifest,
  ): Promise<PlatformUpdateResult> {
    return executeOps.executeUpdateLocked(
      this.host(),
      actor,
      itemId,
      input,
      opts,
      owner,
      mode,
      bootstrapManifest,
    );
  }

  /** `plugin.platform_update_failed`, in a transaction of its own. */
  @Transactional({ propagation: "requires_new" })
  private async auditFailure(
    actor: string | null,
    diff: UpdateDiff,
    f: { step: string; code: string; rolledBack: boolean },
    opts: { actorTokenId?: string },
  ): Promise<void> {
    return commitOps.auditUpdateFailureIn(this.host(), actor, diff, f, opts);
  }

  /** Checks a marketplace revision chosen directly from the stored version list. */
  private async verifyStoredPublisher(to: VersionRow): Promise<OfficialPublisherProof | undefined> {
    return previewOps.verifyStoredPublisherProof(this.host(), to);
  }

  /**
   * The update's transaction (see the class comment): the super admin re-checked, the diff
   * recomputed under the item name's lock, then every write. Returns the diff it applied.
   */
  @Transactional({ propagation: "requires_new" })
  private async commit(
    actor: string | null,
    itemId: string,
    input: PlatformUpdateInput,
    opts: UpdateActorOpts,
    pre: Pre,
    prepared: PreparedSync,
    owner?: OwnerMode,
  ): Promise<{ diff: UpdateDiff; grant?: PermissionApproveResult["grant"] }> {
    return commitOps.commitUpdateIn(this.host(), actor, itemId, input, opts, pre, prepared, owner);
  }

  private async prepare(
    actor: string | null,
    itemId: string,
    version: string,
    c: ConnectorChange,
  ): Promise<PreparedTemplateUpdate> {
    return commitOps.prepareConnectorTemplateUpdate(this.host(), actor, itemId, version, c);
  }

  private async createTemplateConnectorIn(
    itemId: string,
    version: string,
    c: ConnectorCreate,
  ): Promise<void> {
    return commitOps.createTemplateConnectorInTx(this.host(), itemId, version, c);
  }

  private async diff(
    itemId: string,
    version: string,
    o: { pre?: Pre; target?: UpdateTarget; owner?: OwnerMode } = {},
  ): Promise<UpdateDiff> {
    return diffOps.computeUpdateDiff(this.host(), itemId, version, o);
  }

  private async readContents(to: VersionRow): Promise<TargetContents> {
    return queryOps.readTargetContents(this.host(), to);
  }

  private async extensionTarget(
    name: string,
    from: VersionRow | undefined,
    to: VersionRow,
    allowRemove = false,
  ): Promise<Omit<ExtensionStep, "needsApproval" | "orgs"> | null> {
    return queryOps.resolveExtensionTarget(this.host(), name, from, to, allowRemove);
  }

  private async checkDependents(name: string, to: VersionRow): Promise<string[]> {
    return queryOps.checkPluginDependents(this.host(), name, to);
  }

  private async liveComponents(itemId: string): Promise<LiveComponents> {
    return queryOps.loadLiveComponents(this.host(), itemId);
  }

  private async themesLost(ids: string[]): Promise<ThemePreview[] | undefined> {
    return queryOps.queryThemesLost(this.host(), ids);
  }

  private async scopeInstallsOf(
    item: {
      id: string;
      scope: PluginScope;
      disabled: boolean;
      builtin: boolean;
      deleted_at: Date | null;
    },
    onOrgs: readonly string[],
  ): Promise<PlatformUpdatePreview["scopeInstalls"]> {
    return queryOps.queryScopeInstalls(this.host(), item, onOrgs);
  }

  private async pluginOrgs(itemId: string): Promise<string[]> {
    return queryOps.queryPluginOrgs(this.host(), itemId);
  }

  private async appliedPluginOrgs(itemId: string): Promise<string[]> {
    return queryOps.queryAppliedPluginOrgs(this.host(), itemId);
  }

  private async liveOrgs(): Promise<string[]> {
    return queryOps.queryLiveOrgs(this.host());
  }
}
