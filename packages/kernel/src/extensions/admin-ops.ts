import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { KernelAppOptions } from "../app.js";
import { ConfiguredExtensionDbIdentity, type ExtensionDbIdentity } from "../db/extension-db.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { KERNEL_APP_OPTIONS } from "../lifecycle/tokens.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import { assertRevisionAdmittedIn } from "./admin-ops/admission.js";
import { fallbackView, isDowngrade } from "./admin-ops/helpers.js";
import type { ExtensionAdminOpsHost } from "./admin-ops/host.js";
import { installExtension, writeInstallIn } from "./admin-ops/install.js";
import {
  setExtensionState,
  writeExtensionStateIn,
  writeExtensionUninstallIn,
} from "./admin-ops/state.js";
import type {
  EnableOptions,
  ExtensionOpsOwner,
  InstallOptions,
  InstallView,
  LockedInstallRow,
  RevisionAdmissionInput,
  WriteInstallInput,
  WriteInstallResult,
  WriteStateInput,
} from "./admin-ops/types.js";
import { ExtensionAdmin, type PublishBus } from "./admin-view.js";
import { ExtensionBlobs } from "./blobs.js";
import { type LoadedBootstrapManifest, loadBootstrapManifest } from "./bootstrap-extra.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { InstallAttempts } from "./install-attempts.js";
import { IsolationStatusReader } from "./isolated/status.js";
import { REVIEWED_GRANTS, type ReviewedGrants } from "./isolated/tier.js";
import { ExtensionLifecycle, PLUGINS_CHANGED_TOPIC } from "./lifecycle.js";
import { CUTOVER_TOPIC } from "./lifecycle-topics.js";
import { PluginDeploymentConfigLock, PluginInstallLock } from "./locks.js";
import { permissionSetOfSection } from "./package.js";
import type { AdminExtensionView } from "./permission-view.js";
import { ExtensionRegistry } from "./registry.js";
import { ExtensionRevisionApprovals } from "./revision-approvals.js";
import { ExtensionRevisionGrants } from "./revision-grants.js";
import { RevisionReviews } from "./revision-review.js";
import {
  isSingleProviderCode,
  SingleProviderGuard,
  type SingleProviderNote,
  singleProviderNote,
} from "./single-provider.js";

export { pendingGrantFromReview } from "./admin-ops/helpers.js";
export type {
  ExtensionOpsOwner,
  FrozenInstall,
  InstallVerifiedEvidence,
  InstallView,
} from "./admin-ops/types.js";

/**
 * Deployment-level extension install / enable / disable / uninstall (C16 / D15): writes only the PG
 * desired state (`extension_installs`) and the audit, then publishes `kernel.plugins.changed` after
 * the commit (a failure only warns; the periodic reconcile catches up); replicas converge through
 * reconcile, no restart. It does not wait for replicas: the returned view may say `converging`.
 * Stateless, shared by every replica; the CLI uses it too (`actor` is null).
 * Every write runs in a transaction: first `lockSuperAdminsAndAuthorize` (skipped by the CLI),
 * then an advisory lock by extension name and a lock on the install record row.
 */
@Injectable()
export class ExtensionAdminOps {
  constructor(
    @Inject(IsolationStatusReader) private readonly isolation: IsolationStatusReader,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The super admin lock (identity/super-admin.ts): joins the transaction. */
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    /** The owner org's lock: an owner's operation re-checks its admin under it. */
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(PluginInstallLock) private readonly installLock: PluginInstallLock,
    @Inject(PluginDeploymentConfigLock) private readonly deploymentLock: PluginDeploymentConfigLock,
    /**
     * The admin view after the operation, degraded when the package cannot be read
     * (`get(name, { allowUnreadable: true })`). If it throws, the operation has already committed:
     * ops logs an error and returns {@link fallbackView}, so an operation that took effect is not
     * reported as failed.
     */
    @Inject(RevisionReviews) private readonly reviews: RevisionReviews,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(InstallAttempts) private readonly attempts: InstallAttempts,
    @Inject(ExtensionAdmin) private readonly admin: ExtensionAdmin,
    /** The config-declared extension names (they cannot be installed / disabled / uninstalled, C15). */
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    /** Reads packages (a downgrade checks the target version's migration files). */
    @Inject(ExtensionBlobs) private readonly blobs: ExtensionBlobs,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ConfiguredExtensionDbIdentity)
    private readonly extensionDbIdentity: ExtensionDbIdentity,
    /** Publishes `kernel.plugins.changed`. */
    @Inject(KERNEL_BUS) private readonly bus: PublishBus,
    /**
     * When the publish fails this replica reconciles itself (not awaited; other replicas catch up
     * periodically). A no-op where the lifecycle never started (the CLI).
     */
    @Inject(ExtensionLifecycle) private readonly lifecycle: ExtensionLifecycle,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** One enabled provider per single-provider extension point (checked in the enable). */
    @Inject(SingleProviderGuard) private readonly singleProvider: SingleProviderGuard,
    /** The plugin scope sync a deploy owes (`oweDeployedExtensionSync`). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add" | "addMany">,
    /** A platform enable, disable or new version publishes `platform-caps` after the commit. */
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
    /** The install's approved / candidate revision (plan task 1.3a). */
    @Inject(ExtensionRevisionApprovals)
    private readonly revisions: Pick<
      ExtensionRevisionApprovals,
      "promoteInstalled" | "prepareForCutover"
    >,
    /**
     * The extension's login follows the deployment state: enabled wants it active,
     * disabled and an uninstall that keeps data want it disabled.
     */
    @Inject(ExtensionDbLogins) private readonly dbLogins: Pick<ExtensionDbLogins, "desire">,
    /**
     * Human-reviewed revision grants for `installedExtensionTier` (pin-only official revisions
     * and extra-manifest npm pins), matching `KernelLifecycle`.
     */
    @Optional() @Inject(REVIEWED_GRANTS) private readonly reviewedGrants?: ReviewedGrants,
    /** Startup options (test `bootstrapManifest` override and `bootstrap.extraManifest`). */
    @Optional() @Inject(KERNEL_APP_OPTIONS) private readonly appOptions?: KernelAppOptions,
  ) {}

  private cachedManifest:
    | { extraManifest: string | undefined; promise: Promise<LoadedBootstrapManifest> }
    | undefined;

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): ExtensionAdminOpsHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get txHost() {
        return self.txHost;
      },
      get isolation() {
        return self.isolation;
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
      get deploymentLock() {
        return self.deploymentLock;
      },
      get reviews() {
        return self.reviews;
      },
      get grants() {
        return self.grants;
      },
      get attempts() {
        return self.attempts;
      },
      get admin() {
        return self.admin;
      },
      get registry() {
        return self.registry;
      },
      get blobs() {
        return self.blobs;
      },
      get config() {
        return self.config;
      },
      get extensionDbIdentity() {
        return self.extensionDbIdentity;
      },
      get bus() {
        return self.bus;
      },
      get lifecycle() {
        return self.lifecycle;
      },
      get log() {
        return self.log;
      },
      get singleProvider() {
        return self.singleProvider;
      },
      get outbox() {
        return self.outbox;
      },
      get hints() {
        return self.hints;
      },
      get revisions() {
        return self.revisions;
      },
      get dbLogins() {
        return self.dbLogins;
      },
      get reviewedGrants() {
        return self.reviewedGrants;
      },
      get appOptions() {
        return self.appOptions;
      },
      assertInstallable: (name) => self.assertInstallable(name),
      bootstrapManifest: (override) => self.bootstrapManifest(override),
      authorize: (actor, owner) => self.authorize(actor, owner),
      lockRow: (name) => self.lockRow(name),
      assertRevisionAdmitted: (input) => self.assertRevisionAdmitted(input),
      promoteRevision: (...a) => self.promoteRevision(...a),
      writeInstall: (input) => self.writeInstall(input),
      writeState: (input) => self.writeState(input),
      writeUninstall: (...a) => self.writeUninstall(...a),
      viewAfterCommit: (name, known) => self.viewAfterCommit(name, known),
      audit: (...a) => self.audit(...a),
      notify: (name, withdrawn) => self.notify(name, withdrawn),
      signalCutover: (name) => self.signalCutover(name),
    };
  }

  private bootstrapManifest(
    override: LoadedBootstrapManifest | undefined,
  ): Promise<LoadedBootstrapManifest> {
    if (override !== undefined) return Promise.resolve(override);
    const extraManifest =
      this.appOptions?.bootstrap?.extraManifest ?? this.config.get().bootstrap.extraManifest;
    if (this.cachedManifest !== undefined && this.cachedManifest.extraManifest === extraManifest) {
      return this.cachedManifest.promise;
    }
    const promise = loadBootstrapManifest({
      ...(this.appOptions?.bootstrapManifest !== undefined && {
        builtin: this.appOptions.bootstrapManifest,
      }),
      ...(extraManifest !== undefined && { extraManifest }),
    });
    promise.catch(() => {
      if (this.cachedManifest?.promise === promise) this.cachedManifest = undefined;
    });
    this.cachedManifest = { extraManifest, promise };
    return promise;
  }

  /**
   * The install now runs `sha256`: it becomes the approved revision under its own grant, or a
   * continuation, else the candidate waiting for review. A downgrade is a rollback, served only under the
   * selected revision's own grant. A package whose sha512 is not recorded yet is left to the
   * backfill; its decision reports it.
   */
  @Transactional({ propagation: "mandatory" })
  private async promoteRevision(
    name: string,
    sha256: string,
    version: string,
    target: { migrationSql: { file: string; sql: string }[]; section: PluginExtensionSection },
    previous: { version: string; candidate_version: string | null } | undefined,
  ): Promise<void> {
    const pkg = await this.db
      .selectFrom("extension_packages")
      .select("sha512")
      .where("sha256", "=", sha256)
      .executeTakeFirst();
    if (!pkg?.sha512) return;
    await this.revisions.promoteInstalled(
      { plugin: name, version, sha512: pkg.sha512 },
      permissionSetOfSection(target.section, target.migrationSql),
      previous && isDowngrade(version, previous.version) ? "rollback" : "upgrade",
      // The locked install already has a candidate. The upsert keeps it only if newer.
      previous?.candidate_version == null,
    );
  }

  /**
   * New install or version change (upgrade / downgrade): the install record points at package
   * `sha256`; the desired state is unchanged (a new install is disabled). Audit `extension.installed`.
   * - Config-declared -> `extension.config_declared`; a required bootstrap plugin may be
   *   installed at another version (a super admin upgrades it; `required` is kept);
   * - package not in the package store -> `extension.package_not_found`; the extension name in the
   *   package is not `name` -> `extension.name_mismatch`;
   * - an install record of the same name exists but comes from another npm package ->
   *   `extension.name_conflict` (decided under a row lock in the transaction, no race);
   *   an extension name belongs to the npm package that first installed it (`extension_name_owners`,
   *   not deleted on uninstall): after an uninstall, another package installing an extension of the
   *   same name gets `extension.name_conflict` too (Ruling P3: uninstall keeps data, secrets, the
   *   grant history and org enablement); the same npm package reinstalls as usual;
   *   config-declared extensions register ownership at startup too (I4); a name without an owner but
   *   with grant history or deployment or org config left -> also `extension.name_conflict`;
   * - downgrade (target version below the current one) whose target version has migration files not
   *   run yet -> `extension.downgrade_unsupported` (migrations are expand-only, a downgrade can only
   *   go back to a version whose migrations are a subset of those already run).
   * Already pointing at the same package: nothing changes (no audit; for a changed source item only,
   * see below).
   * `opts.catalogItemId`: the source item when installing through the platform catalog, stored
   * in `extension_installs.catalog_item_id` (F-AA) and registered in `extension_catalog_sources`;
   * installing outside the catalog (upload / npm / CLI) **keeps** the existing source items (T26
   * fix: clearing them would let org enablement bypass catalog policy, C22). The detail of the
   * `extension.installed` audit carries `catalogItemId`; when it already points at the same package
   * and only the source item changed, only that column changes, audit
   * `extension.install_source_changed`. With `opts.liveItem` (an org upload's confirmation) a
   * source item gone or removed when its row lock is granted -> 409 `catalog.item_removed`, before
   * anything is written.
   * A version change of an enabled extension whose new version provides a single-provider
   * extension point the old one did not, while another extension holds it: the new version is
   * installed **disabled** (`enabled_at` cleared, audit `extension.disabled` with `singleProvider`)
   * rather than the upgrade refused, so the package moves and the provider running keeps the point;
   * the result's `leftDisabled` says why (the shape of `enableUnlessOccupied`'s refusal). Checked
   * under the point's lock after the install lock (the enable's order).
   */
  install(
    name: string,
    sha256: string,
    actor: string | null,
    actorTokenId?: string,
    opts: InstallOptions = {},
  ): Promise<InstallView> {
    return installExtension(this.host(), name, sha256, actor, actorTokenId, opts);
  }

  private async signalCutover(name: string) {
    await this.bus
      .publish(CUTOVER_TOPIC, { plugin: name })
      .catch((err: unknown) =>
        this.log.warn("Install decision hint failed", { plugin: name, err }),
      );
  }

  @Transactional()
  private writeInstall(input: WriteInstallInput): Promise<WriteInstallResult> {
    return writeInstallIn(this.host(), input);
  }

  /**
   * Enable on the deployment (audit `extension.enabled`); no change when already enabled. Org
   * enablement is unchanged. Checks `installedExtensionTier` and refuses revisions that fail hard
   * trust admission (`tier === "refused"`, e.g. missing official publisher proof, integrity
   * mismatch, or invalid bootstrap pin) with `409 extension.admission_refused` without mutating
   * state; revisions awaiting approval still enable and stay pending until approved. Another
   * enabled extension providing one of its single-provider extension points -> 409
   * `extension.single_provider_enabled` (the super admin disables that one first; checked under the
   * point's lock, see {@link SingleProviderGuard}).
   */
  enable(
    name: string,
    actor: string | null,
    actorTokenId?: string,
    owner?: ExtensionOpsOwner,
    /** Merged into the audit detail (a write made through the Platform tool). */
    auditDetail?: Record<string, unknown>,
    opts?: EnableOptions,
  ): Promise<AdminExtensionView> {
    return setExtensionState(
      this.host(),
      name,
      "enabled",
      actor,
      actorTokenId,
      owner,
      auditDetail,
      opts,
    );
  }

  /**
   * The enable of an install or import path: like {@link enable}, but an occupied single-provider
   * extension point leaves the extension disabled instead of failing, and returns the refusal
   * (`enabled: false`) for the caller to report. Every other error is thrown.
   */
  async enableUnlessOccupied(
    name: string,
    actor: string | null,
    actorTokenId?: string,
    owner?: ExtensionOpsOwner,
    opts?: EnableOptions,
  ): Promise<{ enabled: true } | { enabled: false; refusal: ApiError; note: SingleProviderNote }> {
    try {
      await this.enable(name, actor, actorTokenId, owner, undefined, opts);
      return { enabled: true };
    } catch (e) {
      if (e instanceof ApiError && isSingleProviderCode(e.code)) {
        this.log.info(
          "extension installed disabled: its single-provider extension point is taken",
          {
            plugin: name,
            details: e.details,
          },
        );
        return { enabled: false, refusal: e, note: singleProviderNote(e) };
      }
      throw e;
    }
  }

  /**
   * Disables on the deployment (audit `extension.disabled`); no change when already disabled. Every
   * replica unloads it (draining in-flight calls), and the extensions that `requires` it unload with
   * it; the org enablement switch is unchanged and the org page shows it as unavailable. A required
   * bootstrap plugin -> `extension.required`.
   */
  disable(
    name: string,
    actor: string | null,
    actorTokenId?: string,
    owner?: ExtensionOpsOwner,
    auditDetail?: Record<string, unknown>,
  ): Promise<AdminExtensionView> {
    return setExtensionState(
      this.host(),
      name,
      "disabled",
      actor,
      actorTokenId,
      owner,
      auditDetail,
    );
  }

  /**
   * Uninstall: a required bootstrap plugin -> `extension.required`; must be disabled first
   * (otherwise `extension.not_disabled`); deletes the install record
   * and its catalog source items (`extension_catalog_sources`, same transaction; audit
   * `extension.uninstalled`), and keeps the data: the extension schema, secrets, org configs,
   * approval history and the package in the package store are untouched (a reinstall picks them
   * up).
   */
  async uninstall(
    name: string,
    actor: string | null,
    actorTokenId?: string,
    owner?: ExtensionOpsOwner,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    this.assertInstallable(name);
    await this.writeUninstall(name, actor, actorTokenId, owner, auditDetail);
  }

  @Transactional()
  private writeUninstall(
    name: string,
    actor: string | null,
    actorTokenId: string | undefined,
    owner: ExtensionOpsOwner | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return writeExtensionUninstallIn(this.host(), name, actor, actorTokenId, owner, auditDetail);
  }

  @Transactional()
  private writeState(input: WriteStateInput): Promise<{ row: LockedInstallRow; changed: boolean }> {
    return writeExtensionStateIn(this.host(), input);
  }

  /**
   * Post-commit view: when building the view fails (reading the package or status rows), the
   * operation has already taken effect and must not report failure; log an error and return a
   * degraded view.
   */
  private async viewAfterCommit(
    name: string,
    known: { version: string; sha256: string; state: "enabled" | "disabled" | undefined },
  ): Promise<AdminExtensionView> {
    try {
      return await this.admin.get(name, { allowUnreadable: true });
    } catch (err) {
      this.log.error("plugin change committed, but its admin view cannot be built", {
        plugin: name,
        err,
      });
      return fallbackView(name, known, err);
    }
  }

  /**
   * Re-checks the actor in the operation's transaction: a super admin, or for an owner's operation
   * an admin of the owner org; no account (the CLI, the kernel itself) is not checked.
   */
  @Transactional({ propagation: "mandatory" })
  private async authorize(actor: string | null, owner: ExtensionOpsOwner | undefined) {
    if (owner?.rollback === true) return;
    if (owner !== undefined) {
      if (actor === null) throw new Error("an owner's extension operation has an actor");
      await this.orgLock.lockAndAuthorize(owner.orgId, actor, "catalog.upload");
    } else if (actor !== null) {
      await this.adminLock.lockAndAuthorize(actor);
    }
  }

  /** Config-declared extensions are not managed through install records. */
  private assertInstallable(name: string): void {
    const declared = this.registry.declared().get(name);
    if (declared === "config") {
      throw new ApiError(
        "extension.config_declared",
        `Extension ${name} is declared in the startup config (extensions); change that list and restart instead`,
      );
    }
  }

  /**
   * Trust-admission gate shared by {@link writeInstall} and {@link writeState} (`state === "enabled"`):
   * reuses `installedExtensionTier` and (when `enforceIsolatedSection` is true) `assertPlacementFits`
   * with the revision's live grant (or caller-verified pending grant). Throws
   * `409 extension.admission_refused` before any state change.
   */
  @Transactional({ propagation: "mandatory" })
  private assertRevisionAdmitted(input: RevisionAdmissionInput): Promise<void> {
    return assertRevisionAdmittedIn(this.host(), input);
  }

  /** Serializes by extension name (`PluginInstallLock`, covering new installs) then locks the existing install row. */
  @Transactional({ propagation: "mandatory" })
  private async lockRow(name: string): Promise<LockedInstallRow | undefined> {
    await this.installLock.lock(name);
    return this.db
      .selectFrom("extension_installs")
      .innerJoin("extension_packages", "extension_packages.sha256", "extension_installs.sha256")
      .select([
        "extension_installs.sha256",
        "extension_installs.install_generation",
        "extension_installs.candidate_version",
        "extension_installs.candidate_sha512",
        "extension_installs.version",
        "extension_installs.source",
        "extension_installs.desired_state",
        "extension_installs.catalog_item_id",
        "extension_installs.required",
        "extension_installs.migrated_sha",
        "extension_packages.sha512",
        "extension_packages.blob_store",
        "extension_packages.package_name",
        "extension_packages.section",
      ])
      .where("extension_installs.name", "=", name)
      .forUpdate("extension_installs")
      .executeTakeFirst();
  }

  private async audit(
    actor: string | null,
    actorTokenId: string | undefined,
    action: string,
    name: string,
    version: string,
    sha256: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await audit(this.db, {
      ...(actor !== null && { actorAccountId: actor }),
      ...(actorTokenId !== undefined && { actorTokenId }),
      action,
      target: name,
      detail: { name, version, sha256, ...extra },
    });
  }

  /** Notifies replicas after commit; logs a warning on publish failure and triggers local reconcile. */
  private async notify(name: string, withdrawn = false): Promise<void> {
    if (withdrawn) this.lifecycle.withdrawDisabledCutover(name);
    try {
      await this.bus.publish(PLUGINS_CHANGED_TOPIC, {
        plugin: name,
        ...(withdrawn && { withdrawn }),
      });
    } catch (err) {
      this.log.warn(
        "cannot publish plugins.changed; replicas converge on the next periodic reconcile",
        { plugin: name, err },
      );
      this.lifecycle
        .reconcile(`changed:${name}`)
        .catch((e: unknown) => this.log.error("plugin reconcile failed", { plugin: name, err: e }));
    }
  }
}
