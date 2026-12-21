import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  extensionPointRefs,
  type PluginExtensionSection,
  SDK_VERSION,
  staticPermissionDeclarations,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import semver from "semver";
import type { KernelAppOptions } from "../app.js";
import { oweDeployedExtensionSync } from "../catalog/effect-work.js";
import { itemRemovedError } from "../catalog/ownership.js";
import {
  OFFICIAL_MARKETPLACE_ID,
  officialPublisherProofMode,
} from "../catalog/publisher-policy.js";
import { pluginSchemaName } from "../ctx/create-ctx.js";
import { ConfiguredExtensionDbIdentity, type ExtensionDbIdentity } from "../db/extension-db.js";
import { EMPTY_EXTENSION_SCHEMA_COMMENT } from "../db/extension-login-provisioner.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { oweHostServicesStop } from "../device-access/host-service-stop.js";
import { revokeSiteGrantsOfExtensionEverywhere } from "../device-access/site-grants.js";
import { assertWithdrawalComplete } from "../devices/withdrawal-fence.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { EXTENSION_EFFECT_HANDOFF } from "../infra/database/extension-handoff.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { currentStore, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import { type HintPublisher, publishPlatformCapabilities } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { KERNEL_APP_OPTIONS, KERNEL_FIXTURE_TRUST } from "../lifecycle/tokens.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { OfficialPublisherProof } from "../packages/official-publisher.js";
import { packagePath } from "../packages/tgz.js";
import { refuseTokenGrantConfirmation } from "./ack-token.js";
import { ExtensionAdmin, type PublishBus } from "./admin-view.js";
import type { InstallWarmPermit } from "./approved-permissions.js";
import { ExtensionBlobs } from "./blobs.js";
import { type LoadedBootstrapManifest, loadBootstrapManifest } from "./bootstrap-extra.js";
import { recordedBootstrapPins } from "./bootstrap-recorded-pins.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { InstallAttempts } from "./install-attempts.js";
import { supersedesCandidate } from "./install-candidate.js";
import type { DesiredExtension } from "./installs.js";
import { IsolationStatusReader } from "./isolated/status.js";
import {
  assertPlacementFits,
  BootstrapPinMovedError,
  type ExtensionTier,
  installedExtensionTier,
  type PinOnlyAdmission,
  publisherProofMissing,
  publisherProofRefusal,
  REVIEWED_GRANTS,
  type ReviewedGrants,
  revisionPlacementOf,
} from "./isolated/tier.js";
import { testIsolatedPointsFor } from "./isolation-test-seam.js";
import { ExtensionLifecycle, PLUGINS_CHANGED_TOPIC } from "./lifecycle.js";
import { CUTOVER_TOPIC } from "./lifecycle-topics.js";
import { PluginDeploymentConfigLock, PluginInstallLock } from "./locks.js";
import { ensureMigrated, migrationHostServices, unrunMigrations } from "./migrate-lock.js";
import {
  ExtensionPackageError,
  extensionPackageApiError,
  permissionSetOfSection,
  readExtensionPackage,
} from "./package.js";
import { reviewedPackageFiles } from "./package-files.js";
import type { AdminExtensionView } from "./permission-view.js";
import { STORAGE_PLUGIN, verifyStorageArchive } from "./personal-storage.js";
import { extensionSourcesQuery } from "./plugin-items.js";
import { ExtensionRegistry } from "./registry.js";
import { ExtensionRevisionApprovals } from "./revision-approvals.js";
import { ExtensionRevisionGrants, type RevisionGrant } from "./revision-grants.js";
import {
  type FullAccessAcknowledgement,
  type RevisionGrantOutcome,
  type RevisionReview,
  RevisionReviews,
} from "./revision-review.js";
import { readGrantSurfaceBySha256 } from "./revocation-leases.js";
import {
  isSingleProviderCode,
  SingleProviderGuard,
  type SingleProviderNote,
  singleProviderNote,
} from "./single-provider.js";
import { captureSourceIntent, restoreSourceIntent } from "./source-intent.js";
import { replicaReportId } from "./sources.js";
import { packageRootOf, syncPackage } from "./sync.js";

/**
 * Deployment-level extension install / enable / disable / uninstall (C16 / D15): writes only the PG
 * desired state (`extension_installs`) and the audit, then publishes `kernel.plugins.changed` after
 * the commit (a failure only warns; the periodic reconcile catches up); replicas converge through
 * reconcile, no restart. It does not wait for replicas: the returned view may say `converging`.
 * Stateless, shared by every replica; the CLI uses it too (`actor` is null).
 * Every write runs in a transaction: first `lockSuperAdminsAndAuthorize` (skipped by the CLI),
 * then an advisory lock by extension name and a lock on the install record row.
 */
/**
 * An operation an org admin runs as the owner of an org plugin (an owner update removing or putting
 * back its extension, ruling P3-12'): the actor is re-checked as an admin of `orgId`
 * (`catalog.upload`, under the org row lock) instead of as a super admin, and the audit records
 * the actor with `ownerOrgId`.
 */
export interface ExtensionOpsOwner {
  orgId: string;
  /**
   * Putting the extension back after a failed owner update: the actor was authorized when the
   * update started, so no role is checked again (a demotion meanwhile must not leave the
   * deployment without the extension it had); the audit keeps the actor, marked `rollback`.
   */
  rollback?: true;
}

/**
 * The admin view after an install; `leftDisabled`: this version change left the enabled extension
 * disabled because its new version provides a single-provider point another extension holds.
 */
export type InstallView = AdminExtensionView & { leftDisabled?: SingleProviderNote };

/**
 * Freshly verified publisher proof or human-reviewed grant that the caller will persist in its
 * commit step right after {@link ExtensionAdminOps.install}. Used only when its identity matches
 * the exact catalog revision / extension revision being installed.
 */
export interface InstallVerifiedEvidence {
  proof?: OfficialPublisherProof;
  reviewedGrant?: () => RevisionGrant | undefined;
}

/**
 * Builds the in-memory `RevisionGrant` representation of a freshly verified and acknowledged
 * {@link RevisionReview} whose DB row is written immediately after `ops.install` commits.
 */
export function pendingGrantFromReview(review: RevisionReview): RevisionGrant {
  const purposes = review.display.rows.map(({ key, zh, en }) => ({ key, zh, en }));
  return {
    revision: { ...review.revision },
    generation: 0,
    keys: purposes.map((p) => p.key),
    purposes,
    purposesDigest: "",
    realms: review.display.execution.realms,
    reviewHash: review.hash,
    approvalScope: review.display.approvalScope,
    source: "review",
    authority: review.display.authority,
    publisher: review.publisher.evidence === "verified" ? review.publisher.identity : null,
    publisherEvidence: review.publisher.evidence,
    continuedFrom: null,
    state: "approved",
    revokedByKeys: false,
    disabledKeys: [],
    retiredKeys: [],
    retiredForcing: {},
    approvedBy: null,
    approvedAt: new Date(0),
    stateChangedBy: null,
    stateChangedAt: null,
  };
}

export interface FrozenInstall {
  publish(finish: () => Promise<void>): Promise<RevisionGrantOutcome | undefined>;
  abort(): Promise<void>;
}
type InstallOptions = {
  review?: () => RevisionReview | undefined;
  acknowledgement?: FullAccessAcknowledgement;
  deferPublication?: (install: FrozenInstall) => void;
  catalogItemId?: string;
  liveItem?: true;
  /** Checks catalog update consent under the item and install locks, before changing the install. */
  checkTargetConsent?: () => Promise<void>;
  owner?: ExtensionOpsOwner;
  /** Selects a verified bootstrap installation, including restoration during rollback. */
  bootstrap?: true;
  /**
   * The bootstrap manifest being applied (e.g. CLI `--manifest` or a custom test manifest).
   * Note: serving kernel replicas always validate bootstrap pins against their own built-in
   * `bootstrap.json` + `bootstrap.extraManifest`, not a one-off CLI `--manifest`.
   */
  bootstrapManifest?: LoadedBootstrapManifest;
  /** Freshly verified publisher proof or reviewed grant the caller commits right after install. */
  verifiedEvidence?: InstallVerifiedEvidence;
};

type EnableOptions = {
  /** The bootstrap manifest being applied (see `InstallOptions.bootstrapManifest`). */
  bootstrapManifest?: LoadedBootstrapManifest;
  /** Freshly verified publisher proof or reviewed grant the caller commits right after enable. */
  verifiedEvidence?: InstallVerifiedEvidence;
};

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

  private pinOnlyAdmission(pendingGrant?: RevisionGrant): PinOnlyAdmission | undefined {
    const grants = this.reviewedGrants;
    if (!grants && !pendingGrant) return undefined;
    return {
      mode: () => officialPublisherProofMode(this.db),
      reviewedGrant: async (revision) => {
        const stored = grants ? await grants.reviewedGrant(revision) : undefined;
        if (stored) return stored;
        if (
          pendingGrant &&
          pendingGrant.revision.plugin === revision.plugin &&
          pendingGrant.revision.version === revision.version &&
          pendingGrant.revision.sha512 === revision.sha512
        ) {
          return pendingGrant;
        }
        return undefined;
      },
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

  private async admissionRefused(candidate: DesiredExtension): Promise<ApiError> {
    if (publisherProofMissing(candidate)) {
      const mode = await officialPublisherProofMode(this.db);
      return new ApiError("extension.admission_refused", publisherProofRefusal(mode).detail);
    }
    const marketplace = candidate.marketplaceId ?? candidate.catalogEvidence?.marketplaceId;
    if (candidate.source === "catalog" && marketplace === OFFICIAL_MARKETPLACE_ID) {
      return new ApiError(
        "extension.admission_refused",
        `Extension ${candidate.name} ${candidate.version} did not pass trust admission for the official marketplace; import a verified release from the official marketplace instead`,
      );
    }
    return new ApiError(
      "extension.admission_refused",
      `Extension ${candidate.name} ${candidate.version} did not pass trust admission`,
    );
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
  async install(
    name: string,
    sha256: string,
    actor: string | null,
    actorTokenId?: string,
    opts: InstallOptions = {},
  ): Promise<InstallView> {
    this.assertInstallable(name);
    const pkg = await this.db
      .selectFrom("extension_packages")
      .select([
        "sha256",
        "sha512",
        "name",
        "package_name",
        "version",
        "source",
        "blob_store",
        "section",
      ])
      .where("sha256", "=", sha256)
      .executeTakeFirst();
    if (!pkg) {
      throw new ApiError(
        "extension.package_not_found",
        `Extension package ${sha256} is not in the package store; upload it first`,
      );
    }
    if (pkg.name !== name) {
      throw new ApiError(
        "extension.name_mismatch",
        `Package ${sha256} contains extension ${pkg.name}, not ${name}`,
      );
    }
    // The downgrade and trust-admission checks need the target package bytes (and the bootstrap
    // manifest only when installing a bootstrap revision): read outside the transaction so no
    // storage or filesystem I/O runs inside the database transaction, and so a missing or invalid
    // `bootstrap.extraManifest` never breaks ordinary npm/file/catalog installs.
    const bytes = await this.blobs.get(sha256);
    const target = await readExtensionPackage(bytes, {
      maxBytes: this.config.get().packages.maxBytes,
      hostSdkVersion: SDK_VERSION,
    }).catch((e: unknown) => {
      throw e instanceof ExtensionPackageError ? extensionPackageApiError(e) : e;
    });
    const needsBootstrapManifest =
      opts.bootstrap === true ||
      pkg.source === "bootstrap" ||
      (opts.catalogItemId !== undefined &&
        (
          await this.db
            .selectFrom("catalog_item_versions")
            .select("source")
            .where("item_id", "=", opts.catalogItemId)
            .where("version", "=", pkg.version)
            .where("extension_sha256", "=", sha256)
            .executeTakeFirst()
        )?.source === "bootstrap");
    const preloadedManifest = needsBootstrapManifest
      ? await this.bootstrapManifest(opts.bootstrapManifest)
      : undefined;
    const write = (publish?: { permit: InstallWarmPermit; finish: () => Promise<void> }) =>
      this.writeInstall(
        name,
        sha256,
        pkg,
        bytes,
        target,
        preloadedManifest,
        actor,
        actorTokenId,
        opts,
        publish,
      );
    const nested = currentStore() !== undefined;
    const changed = await write();
    if (changed.pending)
      throw new ApiError(
        "extension.permission_review_stale",
        "Review the pending target revision, then repeat the isolated update.",
      );
    if (changed.permit) {
      if (nested)
        throw new ApiError("conflict", "Stage the isolated upgrade outside a transaction");
      const permit = changed.permit;
      let reason: "preparation" | "publication" = "preparation";
      const abort = async () => {
        await this.attempts.abort(name, permit.attemptId, { reason });
        await this.signalCutover(name);
      };
      try {
        await this.prepareReplicas(permit, target.section);
        reason = "publication";
        const frozen: FrozenInstall = {
          abort,
          publish: async (finish) => {
            return (await write({ permit, finish })).reviewed;
          },
        };
        if (opts.deferPublication) opts.deferPublication(frozen);
        else await frozen.publish(async () => {});
      } catch (err) {
        await abort();
        throw err;
      }
    }
    const view = await this.viewAfterCommit(name, {
      version: pkg.version,
      sha256,
      state: changed.state,
    });
    if (changed.leftDisabled === undefined) return view;
    this.log.info(
      "extension upgraded but left disabled: its single-provider extension point is taken",
      {
        plugin: name,
        details: changed.leftDisabled.singleProvider,
      },
    );
    return { ...view, leftDisabled: changed.leftDisabled };
  }

  private async signalCutover(name: string) {
    await this.bus
      .publish(CUTOVER_TOPIC, { plugin: name })
      .catch((err: unknown) =>
        this.log.warn("Install decision hint failed", { plugin: name, err }),
      );
  }

  /** Never wait for another replica under the install lock or inside a transaction. */
  private async prepareReplicas(permit: InstallWarmPermit, section: PluginExtensionSection) {
    const name = permit.plugin;
    const config = this.config.get();
    const url = await syncPackage(config.extensionHost.dir, name, permit.sha256, this.blobs, {
      maxBytes: config.packages.maxBytes,
    });
    // the SQL run is checked against digests from the verified package bytes, not the cache
    const migrations = section.migrations
      ? {
          hostServices: migrationHostServices(section),
          dir: resolve(
            packageRootOf(url, packagePath(section.entry)),
            packagePath(section.migrations),
          ),
          reviewed: {
            path: packagePath(section.migrations),
            files: await reviewedPackageFiles(
              name,
              await this.blobs.get(permit.sha256),
              { sha256: permit.sha256 },
              { maxBytes: config.packages.maxBytes },
            ),
          },
        }
      : undefined;
    if (
      (await ensureMigrated(
        {
          db: this.db,
          dbUrl: config.db.url,
          extensionDb: () => this.extensionDbIdentity.resolve(name),
          connectTimeoutMs: config.db.connectTimeoutMs,
          timeoutMs: Math.min(120000, config.extensionHost.migrationTimeoutSeconds * 1000),
          bus: this.bus,
        },
        name,
        permit.sha256,
        migrations,
        permit,
      )) !== "migrated"
    )
      throw new ApiError("conflict", "The staged migration did not complete");
    await this.lifecycle.cutoverHint(name);
    const blockers = await this.attempts.blockers(name);
    if (blockers.length)
      this.log.warn("Restore isolation or upgrade the blocking replicas before retrying", {
        plugin: name,
        attemptId: permit.attemptId,
        blockers: blockers.map(({ replicaId, reason }) => ({
          replicaId: replicaReportId(replicaId, config.masterKey),
          reason,
        })),
      });
    let freezing = false;
    for (;;) {
      const phase = await this.attempts.phase(permit.attemptId);
      if (phase === "aborted") {
        const error = await this.attempts.abortError(permit);
        this.log.warn("Isolated upgrade aborted", {
          plugin: name,
          attemptId: permit.attemptId,
          details: error.details,
        });
        throw error;
      }
      if (phase === "published")
        throw new ApiError("conflict", "The isolated update has already been published.");
      if (!freezing && (await this.attempts.freeze(permit))) {
        freezing = true;
        await this.signalCutover(name);
      }
      if (freezing && (await this.txHost.run(() => this.attempts.barrier(permit, "freezing"))))
        return;
      await sleep(freezing ? 25 : 150);
    }
  }

  @Transactional()
  private async writeInstall(
    name: string,
    sha256: string,
    pkg: {
      sha512: string | null;
      package_name: string;
      version: string;
      source: "npm" | "file" | "catalog" | "bootstrap";
      blob_store: "pg" | "object";
      section: unknown;
    },
    bytes: Uint8Array,
    target: {
      migrationSql: { file: string; sql: string }[];
      section: PluginExtensionSection & { name: string; version: string };
    },
    preloadedManifest: LoadedBootstrapManifest | undefined,
    actor: string | null,
    actorTokenId: string | undefined,
    opts: InstallOptions,
    publish?: { permit: InstallWarmPermit; finish: () => Promise<void> },
  ): Promise<{
    permit?: InstallWarmPermit;
    reviewed?: RevisionGrantOutcome;
    pending?: boolean;
    changed: boolean;
    state: "enabled" | "disabled";
    leftDisabled?: SingleProviderNote;
  }> {
    const db = this.db;
    await this.authorize(actor, opts.owner);
    // The source item's row before the install lock (the global lock order: the item, then the
    // install lock; ruling P3-50): the catalog source and install rows written below check it by
    // foreign key (FOR KEY SHARE), and an org deletion or an item removal holds it FOR UPDATE
    // while it waits for the install lock (CatalogService.removeIn). Taken after the install lock
    // instead, the two deadlock (40P01).
    let lockedItem:
      | { deleted_at: Date | null; marketplace_id: string | null; package_name: string | null }
      | undefined;
    if (opts.catalogItemId !== undefined) {
      lockedItem = await db
        .selectFrom("catalog_items")
        .select(["deleted_at", "marketplace_id", "package_name"])
        .where("id", "=", opts.catalogItemId)
        .forKeyShare()
        .executeTakeFirst();
      // The lock waits out a removal holding the row; the row read then is the removed one
      if (opts.liveItem && (lockedItem === undefined || lockedItem.deleted_at !== null)) {
        throw itemRemovedError(name);
      }
    }
    const row = await this.lockRow(name);
    const staged =
      row?.candidate_version && row.candidate_sha512
        ? { version: row.candidate_version, sha512: row.candidate_sha512 }
        : undefined;
    const superseded = staged && supersedesCandidate(pkg, staged);
    if (publish && row?.desired_state !== "enabled")
      throw new ApiError("conflict", "The install is no longer enabled");
    await opts.checkTargetConsent?.();
    // Blob metadata records the first upload of these bytes. Admission follows this install
    // and, for a catalog install, the exact catalog revision selected by its caller.
    const catalogRevision =
      opts.catalogItemId === undefined
        ? undefined
        : await db
            .selectFrom("catalog_item_versions")
            .select(["version", "source", "integrity", "source_detail"])
            .where("item_id", "=", opts.catalogItemId)
            .where("version", "=", pkg.version)
            .where("extension_sha256", "=", sha256)
            .executeTakeFirst();
    const source =
      opts.bootstrap || catalogRevision?.source === "bootstrap"
        ? "bootstrap"
        : catalogRevision
          ? "catalog"
          : pkg.source === "npm"
            ? "npm"
            : "file";
    // Keep the existing catalog item link when reinstalling outside the catalog (C22).
    const catalogItemId = opts.catalogItemId ?? row?.catalog_item_id ?? null;
    // Install-time trust admission: reuse the exact `installedExtensionTier` + `assertIsolatedSection`
    // rules the host enforces before mutating `extension_installs`, so a refused revision keeps
    // the serving one. A new or disabled install stays disabled until reviewed/approved (e.g. a
    // browser full-access grant is only recorded after install), and a verified extra-manifest
    // bootstrap pin awaits `capybara bootstrap approve` for its trusted grant.
    await this.assertRevisionAdmitted({
      name,
      sha256,
      version: pkg.version,
      source,
      required: row?.required ?? false,
      migratedSha: row?.migrated_sha ?? null,
      sha512: pkg.sha512,
      catalogItemId,
      blobStore: pkg.blob_store,
      section: target.section,
      catalogRevision,
      lookupCatalogRevision: false,
      lockedItem: catalogItemId === opts.catalogItemId ? lockedItem : undefined,
      preloadedBytes: { sha256, bytes },
      preloadedManifest,
      verifiedEvidence: opts.verifiedEvidence,
      enforceIsolatedSection: row?.desired_state === "enabled",
    });
    const sourceIntent =
      row &&
      opts.catalogItemId !== undefined &&
      !(await db
        .selectFrom(extensionSourcesQuery(db, name).as("source"))
        .select("item_id")
        .where("item_id", "=", opts.catalogItemId)
        .executeTakeFirst())
        ? await captureSourceIntent(db, name, "add")
        : undefined;
    const linkSource = async () => {
      if (opts.catalogItemId !== undefined) {
        await db
          .insertInto("extension_catalog_sources")
          .values({ plugin: name, item_id: opts.catalogItemId })
          .onConflict((oc) => oc.columns(["plugin", "item_id"]).doNothing())
          .execute();
      }
    };
    if (row && row.package_name !== pkg.package_name) {
      throw new ApiError(
        "extension.name_conflict",
        `Extension ${name} is already installed from package ${row.package_name}; package ${pkg.package_name} uses the same extension name`,
      );
    }
    // The first package owns the name across uninstall. Retained grants and configuration
    // without a recorded owner also reserve the name against an unrelated package.
    const owned = await db
      .selectFrom("extension_name_owners")
      .select("package_name")
      .where("name", "=", name)
      .executeTakeFirst();
    if (!owned && (await hasRetainedData(db, name))) {
      throw new ApiError(
        "extension.name_conflict",
        `Extension name ${name} already has retained data (permission approval, deployment config or organization settings) from an extension that is not installed here, and no package owns the name; package ${pkg.package_name} cannot take it over. Remove that data or use a different extension name`,
      );
    }
    await db
      .insertInto("extension_name_owners")
      .values({ name, package_name: pkg.package_name })
      .onConflict((oc) => oc.column("name").doNothing())
      .execute();
    const owner = await db
      .selectFrom("extension_name_owners")
      .select("package_name")
      .where("name", "=", name)
      .executeTakeFirstOrThrow();
    if (owner.package_name !== pkg.package_name) {
      throw new ApiError(
        "extension.name_conflict",
        `Extension name ${name} was previously used by package ${owner.package_name}; its data, secrets and permission approval are retained for that package, so package ${pkg.package_name} cannot take over the name`,
      );
    }
    // The same bytes can be selected through a different source.
    if (row?.sha256 === sha256) {
      if (publish) throw new ApiError("conflict", "The install changed during cutover");
      await linkSource();
      if (row.catalog_item_id !== catalogItemId || row.source !== source) {
        await db
          .updateTable("extension_installs")
          .set({ catalog_item_id: catalogItemId, source })
          .where("name", "=", name)
          .execute();
        await this.audit(
          actor,
          actorTokenId,
          "extension.install_source_changed",
          name,
          pkg.version,
          sha256,
          {
            catalogItemId,
            previousCatalogItemId: row.catalog_item_id,
            source,
            previousSource: row.source,
          },
        );
        afterCommit(() => this.notify(name));
      }
      if (sourceIntent) await restoreSourceIntent(db, name, sourceIntent, actor);
      return { changed: false, state: row.desired_state };
    }
    if (row && isDowngrade(pkg.version, row.version)) {
      const unrun = await unrunMigrations(
        name,
        target.migrationSql,
        () => this.extensionDbIdentity.resolve(name),
        this.config.get().db.connectTimeoutMs,
      );
      if (unrun.length > 0) {
        throw new ApiError(
          "extension.downgrade_unsupported",
          `Extension ${name} ${pkg.version} has migrations that were never run here (${unrun.join(", ")}); extension migrations only expand, so downgrade only to a version whose migrations have all been applied`,
          unrun.map((file) => ({ file })),
        );
      }
    }
    // An enabled extension whose new version newly provides a single-provider point another one
    // holds: installed disabled (the provider running keeps the point), and the result says why
    let leftDisabled: SingleProviderNote | undefined;
    if (row?.desired_state === "enabled") {
      const before = new Set(providesOf(row.section));
      const added = providesOf(pkg.section).filter((p) => !before.has(p));
      const block = await this.singleProvider.lockedOccupant(name, added);
      if (block) {
        if (publish) throw new ApiError("conflict", "The new provider is occupied");
        leftDisabled = await this.singleProvider.note(block, name);
        await db
          .updateTable("extension_installs")
          .set({ desired_state: "disabled", enabled_at: null })
          .where("name", "=", name)
          .execute();
        publishPlatformCapabilities(this.hints);
        await this.dbLogins.desire(name, "disabled");
        await this.audit(actor, actorTokenId, "extension.disabled", name, row.version, row.sha256, {
          singleProvider: block,
          ...ownerDetail(opts.owner),
        });
      }
    }
    const review = opts.review?.();
    const evidence = { publisher: review?.publisher ?? { evidence: "none" as const } };
    if (
      !publish &&
      !leftDisabled &&
      row?.desired_state === "enabled" &&
      (await this.isolation.reviewProfile()) === "available"
    ) {
      const points = testIsolatedPointsFor(this.appOptions, name);
      const previous = await readGrantSurfaceBySha256(db, row.sha256);
      const targetGrant = await readGrantSurfaceBySha256(db, sha256);
      const before = revisionPlacementOf(
        { name, version: row.version, section: row.section as PluginExtensionSection },
        "available",
        previous,
        points,
      );
      const after = revisionPlacementOf(
        { name, version: pkg.version, section: target.section },
        "available",
        opts.verifiedEvidence?.reviewedGrant?.() ?? targetGrant,
        points,
      );
      if (
        before.placement === "isolated" &&
        (after.placement === "isolated" ||
          (after.placement === "pending_review" && after.decision.server.mode === "isolated")) &&
        previous &&
        (previous.state === "approved" || previous.state === "partially_revoked")
      ) {
        if (!pkg.sha512) throw new ApiError("conflict", "The target digest is unavailable");
        const permissions = permissionSetOfSection(target.section, target.migrationSql);
        const revision = { plugin: name, version: pkg.version, sha512: pkg.sha512 };
        const base = {
          plugin: name,
          previousSha: row.sha256,
          installGeneration: row.install_generation,
          sha256,
          permissions,
          configHash: await this.attempts.configHash(name),
          drainSeconds: this.config.get().extensionHost.drainSeconds,
        };
        if (review?.consent.kind === "review" && actor && opts.acknowledgement) {
          refuseTokenGrantConfirmation(actorTokenId, opts.acknowledgement);
          if (opts.owner || !opts.checkTargetConsent || !opts.deferPublication)
            throw new ApiError(
              "forbidden",
              "An acknowledged upgrade requires a platform catalog update",
            );
          const permit = await this.attempts.prepare({
            ...base,
            reviewer: actor,
            review,
            ack: opts.acknowledgement,
          });
          return { changed: true, state: "enabled", permit };
        }
        const plan = await this.revisions.prepareForCutover(
          revision,
          permissions,
          evidence,
          isDowngrade(pkg.version, row.version) ? "rollback" : "upgrade",
        );
        if (
          plan.status === "pending" ||
          review?.consent.kind === "review" ||
          after.placement === "pending_review"
        ) {
          // A super admin may explicitly select a different build at the same precedence.
          const explicitBuild =
            staged &&
            actor !== null &&
            !actorTokenId &&
            !opts.owner &&
            !opts.bootstrap &&
            semver.valid(pkg.version) &&
            semver.valid(staged.version) &&
            semver.eq(pkg.version, staged.version);
          if (!staged || superseded || supersedesCandidate(row, staged) || explicitBuild) {
            await this.grants.setCandidate(name, revision);
          }
          return { changed: false, state: "enabled", pending: true };
        }
        const permit = await this.attempts.prepare({
          ...base,
          ...(plan.continued
            ? { continuity: evidence }
            : { targetGeneration: plan.grant.generation, reviewHash: plan.grant.reviewHash }),
        });
        return { changed: true, state: "enabled", permit };
      }
    }
    const persist = async (): Promise<{
      changed: boolean;
      state: "enabled" | "disabled";
      leftDisabled?: SingleProviderNote;
    }> => {
      await linkSource();
      await db
        .insertInto("extension_installs")
        .values({
          name,
          sha256,
          version: pkg.version,
          source,
          desired_state: "disabled",
          installed_by: actor,
          updated_by: actor,
          catalog_item_id: catalogItemId,
        })
        .onConflict((oc) =>
          oc.column("name").doUpdateSet({
            sha256,
            version: pkg.version,
            // Both ordinary installs and isolated publication persist under the install lock.
            ...(superseded ? { candidate_version: null, candidate_sha512: null } : {}),
            source,
            updated_by: actor,
            catalog_item_id: catalogItemId,
            updated_at: sql<Date>`now()` as unknown as Date,
          }),
        )
        .execute();
      if (sourceIntent) await restoreSourceIntent(db, name, sourceIntent, actor);
      if (!publish) await this.promoteRevision(name, sha256, pkg.version, target, row ?? undefined);
      if (
        leftDisabled !== undefined ||
        staticPermissionDeclarations(target.section.manifest).permissions.deviceAccess
          ?.siteAccess !== true
      ) {
        await revokeSiteGrantsOfExtensionEverywhere(db, name);
      }
      await this.audit(actor, actorTokenId, "extension.installed", name, pkg.version, sha256, {
        catalogItemId,
        ...ownerDetail(opts.owner),
      });
      afterCommit(() => (publish ? this.signalCutover(name) : this.notify(name)));
      if (leftDisabled !== undefined) {
        await oweHostServicesStop(
          db,
          this.outbox,
          { extension: name },
          "an extension installed disabled on the deployment",
        );
        return { changed: true, state: "disabled", leftDisabled };
      }
      // A new version of an enabled extension is a deploy: it owes its plugin's scope sync, and
      // what it offers every org may change (`platform-caps`)
      if (row?.desired_state === "enabled") {
        publishPlatformCapabilities(this.hints);
        await oweDeployedExtensionSync(this.outbox, db, name);
      }
      return { changed: true, state: row?.desired_state ?? "disabled" };
    };
    if (!publish) return persist();
    await this.deploymentLock.lock(name);
    if ((await this.attempts.configHash(name)) !== publish.permit.configHash)
      throw new ApiError("conflict", "Deployment config changed during cutover");
    let reviewed: RevisionGrantOutcome | undefined;
    const confirmation =
      review?.consent.kind === "review" && actor && opts.acknowledgement
        ? {
            actor,
            hash: review.hash,
            confirm: async () => {
              const outcome = await this.reviews.confirm({
                actor,
                actorTokenId,
                prepared: review,
                pkg: target,
                set: publish.permit.permissions,
                approvalScope: review.display.approvalScope,
                ack: opts.acknowledgement,
                requireConfirmable: true,
                replaceScope: true,
              });
              if (outcome === "stale" || outcome.status !== "granted")
                throw new ApiError(
                  "extension.permission_review_stale",
                  "Review the target revision again",
                );
              reviewed = outcome;
              return outcome.generation;
            },
          }
        : undefined;
    await this.attempts.publish(
      publish.permit,
      evidence,
      async () => {
        await persist();
        await publish.finish();
      },
      confirmation,
    );
    return { changed: true, state: "enabled", ...(reviewed && { reviewed }) };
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
    return this.setState(name, "enabled", actor, actorTokenId, owner, auditDetail, opts);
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
    return this.setState(name, "disabled", actor, actorTokenId, owner, auditDetail);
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
  private async writeUninstall(
    name: string,
    actor: string | null,
    actorTokenId: string | undefined,
    owner: ExtensionOpsOwner | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    const db = this.db;
    await this.authorize(actor, owner);
    const row = await this.lockRow(name);
    if (!row) throw notFound(name);
    if (row.required) throw required(name);
    if (row.desired_state !== "disabled") {
      throw new ApiError(
        "extension.not_disabled",
        `Extension ${name} is enabled; disable it before uninstalling`,
      );
    }
    await db.deleteFrom("extension_installs").where("name", "=", name).execute();
    // the data stays, so the login stays too, without LOGIN
    await this.dbLogins.desire(name, "disabled");
    // 来源条目随安装记录一起删：之后不经目录重新安装时不再受旧条目的策略约束（T26 裁决）
    await db.deleteFrom("extension_catalog_sources").where("plugin", "=", name).execute();
    await this.audit(actor, actorTokenId, "extension.uninstalled", name, row.version, row.sha256, {
      ...ownerDetail(owner),
      ...auditDetail,
    });
    afterCommit(() => this.notify(name, true));
  }

  private async setState(
    name: string,
    state: "enabled" | "disabled",
    actor: string | null,
    actorTokenId: string | undefined,
    owner?: ExtensionOpsOwner,
    auditDetail?: Record<string, unknown>,
    enableOpts?: EnableOptions,
  ): Promise<AdminExtensionView> {
    this.assertInstallable(name);
    let preloadedSha: string | undefined;
    let preloadedBytes: { sha256: string; bytes: Uint8Array } | undefined;
    let preloadedManifest: LoadedBootstrapManifest | undefined;
    if (state === "enabled") {
      // Preload package bytes and bootstrap manifest outside the transaction only when trust
      // admission needs them, so no storage or filesystem I/O runs inside `@Transactional()` and
      // a missing/invalid `bootstrap.extraManifest` never breaks non-bootstrap enables.
      const current = await this.db
        .selectFrom("extension_installs")
        .leftJoin("catalog_items", "catalog_items.id", "extension_installs.catalog_item_id")
        .select([
          "extension_installs.sha256",
          "extension_installs.source",
          "extension_installs.desired_state",
          "catalog_items.marketplace_id",
        ])
        .where("extension_installs.name", "=", name)
        .executeTakeFirst();
      if (current && current.desired_state !== "enabled") {
        preloadedSha = current.sha256;
        if (current.source === "bootstrap") {
          preloadedManifest = await this.bootstrapManifest(enableOpts?.bootstrapManifest);
        }
        if (
          current.source === "bootstrap" ||
          (current.source === "catalog" && current.marketplace_id === OFFICIAL_MARKETPLACE_ID)
        ) {
          preloadedBytes = {
            sha256: current.sha256,
            bytes: await this.blobs.get(current.sha256),
          };
        }
      }
    }
    const result = await this.writeState(
      name,
      state,
      actor,
      actorTokenId,
      owner,
      auditDetail,
      enableOpts,
      preloadedSha,
      preloadedBytes,
      preloadedManifest,
    );
    return this.viewAfterCommit(name, {
      version: result.row.version,
      sha256: result.row.sha256,
      state,
    });
  }

  @Transactional()
  private async writeState(
    name: string,
    state: "enabled" | "disabled",
    actor: string | null,
    actorTokenId: string | undefined,
    owner?: ExtensionOpsOwner,
    auditDetail?: Record<string, unknown>,
    enableOpts?: EnableOptions,
    preloadedSha?: string,
    preloadedBytes?: { sha256: string; bytes: Uint8Array },
    preloadedManifest?: LoadedBootstrapManifest,
  ) {
    const db = this.db;
    await this.authorize(actor, owner);
    const row = await this.lockRow(name);
    if (!row) throw notFound(name);
    if (state === "disabled" && row.required) throw required(name);
    if (row.desired_state === state) return { row, changed: false };
    if (state === "enabled") {
      await assertWithdrawalComplete(db, name);
      if (preloadedSha !== undefined && preloadedSha !== row.sha256) {
        throw new ApiError(
          "conflict",
          `Extension ${name} changed while checking trust admission; retry the operation`,
        );
      }
      await this.assertRevisionAdmitted({
        name,
        sha256: row.sha256,
        version: row.version,
        source: row.source,
        required: row.required,
        migratedSha: row.migrated_sha,
        sha512: row.sha512,
        catalogItemId: row.catalog_item_id,
        blobStore: row.blob_store,
        section: row.section as PluginExtensionSection,
        lookupCatalogRevision: row.source === "catalog",
        preloadedBytes,
        preloadedManifest,
        verifiedEvidence: enableOpts?.verifiedEvidence,
        enforceIsolatedSection: false,
      });
      await this.singleProvider.assertFree(name, providesOf(row.section));
    }
    await db
      .updateTable("extension_installs")
      .set({
        desired_state: state,
        // When it became enabled: the earliest enabled of two providers of a single-provider point
        // is the one replicas load (only state left from before a second enable was refused)
        enabled_at: state === "enabled" ? (sql<Date>`now()` as unknown as Date) : null,
        updated_by: actor,
        updated_at: sql<Date>`now()` as unknown as Date,
      })
      .where("name", "=", name)
      .execute();
    // switched on or off for the whole platform: every org's members refetch
    publishPlatformCapabilities(this.hints);
    // its database login follows: an enabled extension keeps its grant
    await this.dbLogins.desire(name, state === "enabled" ? "active" : "disabled");
    if (state === "disabled") {
      await revokeSiteGrantsOfExtensionEverywhere(db, name);
      // its host services stop on every machine that runs one (local agents spec, call 5)
      await oweHostServicesStop(
        db,
        this.outbox,
        { extension: name },
        "an extension disabled on the deployment",
      );
    }
    await this.audit(
      actor,
      actorTokenId,
      state === "enabled" ? "extension.enabled" : "extension.disabled",
      name,
      row.version,
      row.sha256,
      { ...ownerDetail(owner), ...auditDetail },
    );
    afterCommit(() => this.notify(name, state === "disabled"));
    // The enable is the deploy: it owes its plugin's scope sync, which installs it where its scope
    // wants it on (a replica that has not loaded it yet retries)
    if (state === "enabled") await oweDeployedExtensionSync(this.outbox, db, name);
    return { row, changed: true };
  }

  /**
   * 提交后的视图：拼视图失败（读包、查状态行出错）时操作已经生效，不能再报失败——记 error，返回降级视图。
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

  /** 配置声明的插件不经安装记录管理。 */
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
   * reuses `installedExtensionTier` and (when `enforceIsolatedSection` is true) `assertIsolatedSection`
   * with the revision's live grant (or caller-verified pending grant). Throws
   * `409 extension.admission_refused` before any state change.
   */
  @Transactional({ propagation: "mandatory" })
  private async assertRevisionAdmitted(input: {
    name: string;
    sha256: string;
    version: string;
    source: "npm" | "file" | "catalog" | "bootstrap";
    required: boolean;
    migratedSha: string | null;
    sha512: string | null;
    catalogItemId: string | null;
    blobStore: "pg" | "object";
    section: PluginExtensionSection;
    catalogRevision?:
      | {
          version: string;
          source: "npm" | "file" | "marketplace" | "bootstrap" | "git";
          integrity: string | null;
          source_detail: { publisherProof?: unknown } | null;
        }
      | undefined;
    lookupCatalogRevision: boolean;
    lockedItem?: { marketplace_id: string | null; package_name: string | null } | undefined;
    preloadedBytes?: { sha256: string; bytes: Uint8Array } | undefined;
    preloadedManifest?: LoadedBootstrapManifest | undefined;
    verifiedEvidence?: InstallVerifiedEvidence | undefined;
    enforceIsolatedSection: boolean;
  }): Promise<void> {
    const db = this.db;
    const {
      name,
      sha256,
      version,
      source,
      required,
      migratedSha,
      sha512,
      catalogItemId,
      blobStore,
      section,
    } = input;
    const catalogRevision =
      input.catalogRevision !== undefined
        ? input.catalogRevision
        : input.lookupCatalogRevision && catalogItemId !== null
          ? await db
              .selectFrom("catalog_item_versions")
              .select(["version", "source", "integrity", "source_detail"])
              .where("item_id", "=", catalogItemId)
              .where("version", "=", version)
              .where("extension_sha256", "=", sha256)
              .executeTakeFirst()
          : undefined;
    const catalogItem =
      catalogItemId === null
        ? undefined
        : input.lockedItem !== undefined
          ? input.lockedItem
          : await db
              .selectFrom("catalog_items")
              .select(["marketplace_id", "package_name"])
              .where("id", "=", catalogItemId)
              .executeTakeFirst();
    const suppliedProof = input.verifiedEvidence?.proof;
    const verifiedProof =
      suppliedProof !== undefined &&
      catalogRevision !== undefined &&
      catalogItem?.package_name != null &&
      suppliedProof.revision.name === catalogItem.package_name &&
      suppliedProof.revision.version === catalogRevision.version &&
      suppliedProof.revision.integrity === catalogRevision.integrity
        ? suppliedProof
        : undefined;
    const suppliedGrant = input.verifiedEvidence?.reviewedGrant?.();
    const pendingGrant =
      suppliedGrant !== undefined &&
      sha512 !== null &&
      suppliedGrant.revision.plugin === name &&
      suppliedGrant.revision.version === version &&
      suppliedGrant.revision.sha512 === sha512
        ? suppliedGrant
        : undefined;
    const candidate: DesiredExtension = {
      name,
      sha256,
      version,
      source,
      required,
      migratedSha,
      sha512,
      catalogItemId,
      blobStore,
      section,
      marketplaceId: catalogItem?.marketplace_id ?? null,
      ...(catalogRevision !== undefined && {
        catalogEvidence: {
          marketplaceId: catalogItem?.marketplace_id ?? null,
          npmName: catalogItem?.package_name ?? null,
          version: catalogRevision.version,
          source: catalogRevision.source,
          integrity: catalogRevision.integrity,
          proof: catalogRevision.source_detail?.publisherProof ?? verifiedProof,
        },
      }),
    };
    const revisionChanged = () =>
      new ApiError(
        "conflict",
        `Extension ${name} changed while checking trust admission; retry the operation`,
      );
    const readBytes = async () => {
      if (input.preloadedBytes?.sha256 !== sha256) throw revisionChanged();
      return input.preloadedBytes.bytes;
    };
    const manifestForBootstrap = async () => {
      if (input.preloadedManifest === undefined) throw revisionChanged();
      return input.preloadedManifest;
    };
    let tier: ExtensionTier;
    try {
      if (this.config.get().extensionHost.personalStorage && name === STORAGE_PLUGIN) {
        // Bootstrap writes the required flag after install and enable. Check its
        // manifest here and check the persisted flag again before any activation.
        const manifest = await manifestForBootstrap();
        const pin = manifest.plugins.find((p) => p.name === name);
        if (
          blobStore !== "pg" ||
          manifest.extra?.plugins.includes(name) ||
          !pin?.required ||
          pin.source !== "npm" ||
          pin.npm !== "@capybara-hq/plugin-object-store-s3" ||
          pin.version !== version ||
          pin.integrity !== `sha512-${Buffer.from(sha512 ?? "", "hex").toString("base64")}`
        )
          throw await this.admissionRefused(candidate);
        candidate.personalStorage = await verifyStorageArchive(
          { ...candidate, required: pin.required },
          await readBytes(),
          this.config.get().packages.maxBytes,
        );
      }
      tier = await installedExtensionTier(
        candidate,
        manifestForBootstrap,
        { get: readBytes },
        true,
        this.pinOnlyAdmission(pendingGrant),
        this.reviewedGrants,
        recordedBootstrapPins(() => this.db),
      );
    } catch (err) {
      // a bootstrap version this deployment never pinned: nothing to trust it by, so refused
      if (!(err instanceof BootstrapPinMovedError)) throw err;
      tier = "refused";
    }
    if (tier === "refused") {
      throw await this.admissionRefused(candidate);
    }
    if (!input.enforceIsolatedSection) return;
    const fixtures = this.appOptions?.[KERNEL_FIXTURE_TRUST];
    const fixtureTrusted = fixtures === true || fixtures?.installDigests.includes(sha256) === true;
    if (fixtureTrusted) return;
    if (tier === "isolated" && candidate.source === "bootstrap") {
      const manifest = await manifestForBootstrap();
      const bytes = await readBytes();
      const isVerifiedExtraBootstrapPin =
        manifest.extra?.plugins.includes(name) === true &&
        manifest.plugins.some(
          (entry) =>
            entry.name === name &&
            entry.source === "npm" &&
            entry.version === version &&
            `sha512-${createHash("sha512").update(bytes).digest("base64")}` === entry.integrity,
        );
      if (isVerifiedExtraBootstrapPin) return;
    }
    const grant = pendingGrant ?? (await readGrantSurfaceBySha256(db, sha256));
    // Placement follows the execution decision (plan task 1.5a), on the host profile the review
    // binds: without a live grant the revision waits for its review (nothing to check yet), and
    // one the decision runs in the kernel process under a grant covering every forcing key needs
    // no isolated section
    const host = await this.isolation.reviewProfile();
    try {
      // the host's own placement check, whatever the trust tier (one function: they never differ)
      assertPlacementFits(
        candidate,
        host,
        grant,
        testIsolatedPointsFor(this.appOptions, candidate.name),
      );
    } catch (err) {
      throw new ApiError(
        "extension.admission_refused",
        `Extension ${name} ${version} cannot run in the isolated tier: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 按插件名串行（`PluginInstallLock`，覆盖「还没有行」的新装），再锁住已有的安装记录行。 */
  @Transactional({ propagation: "mandatory" })
  private async lockRow(name: string) {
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

  /** 提交后通知各副本；发布失败只告警（周期 reconcile 兜底），本副本自己先 reconcile。 */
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

/**
 * 拼不出视图时的降级项（与后台列表里包读不到的项同形：status failed、权限为空、带 `error`）。
 */
function fallbackView(
  name: string,
  known: { version: string; sha256: string; state: "enabled" | "disabled" | undefined },
  err: unknown,
): AdminExtensionView {
  return {
    name,
    // the degraded item reads nothing more (the read that failed may be the database)
    displayName: null,
    version: known.version,
    source: "install",
    provides: [],
    sha256: known.sha256,
    status: "failed",
    desired:
      known.state === undefined
        ? null
        : { version: known.version, sha256: known.sha256, state: known.state },
    replicas: [],
    serving: "unknown",
    permissions: [],
    added: [],
    addedItems: [],
    removed: [],
    reviewHash: "",
    sensitive: false,
    warnings: [],
    configurable: false,
    configValid: true,
    removable: true,
    required: false,
    scope: null,
    enabledOrgs: 0,
    builtin: false,
    canonicalItemId: null,
    sourceItemIds: [],
    installSource: null,
    uiDropped: [],
    client: null,
    clientReports: [],
    error: `the change was saved, but its current status cannot be read: ${err instanceof Error ? err.message : String(err)}`,
  };
}

/** Retained grant history, deployment or org config, or the extension schema reserve its name. */
async function hasRetainedData(db: KernelSchemaDb, name: string): Promise<boolean> {
  return asPlatform("whether any org kept config for a plugin", async () => {
    const schema = await sql<{
      x: number;
    }>`SELECT 1 AS x FROM pg_catalog.pg_namespace n
      WHERE n.nspname = ${pluginSchemaName(name)} AND (
        pg_catalog.obj_description(n.oid, 'pg_namespace') IS DISTINCT FROM ${EMPTY_EXTENSION_SCHEMA_COMMENT}
        OR EXISTS (
          SELECT FROM pg_catalog.pg_depend d
          WHERE d.refclassid = 'pg_catalog.pg_namespace'::regclass AND d.refobjid = n.oid
            AND d.deptype = 'n'
            AND NOT EXISTS (
              SELECT FROM pg_catalog.pg_class c
              WHERE d.classid = 'pg_catalog.pg_class'::regclass AND c.oid = d.objid
                AND c.relname = ${EXTENSION_EFFECT_HANDOFF} AND c.relkind = 'r'
                AND c.relowner <> n.nspowner
            )
        )
      )`.execute(db);
    if (schema.rows.length > 0) return true;
    // org-filter: whether any org kept config for the plugin name (a deployment-wide existence check)
    const hit = await db
      .selectFrom("extension_revision_grants")
      .select(sql<number>`1`.as("x"))
      .where("plugin", "=", name)
      .union(
        db
          .selectFrom("extension_deployment_configs")
          .select(sql<number>`1`.as("x"))
          .where("plugin", "=", name),
      )
      .union(
        db
          .selectFrom("component_org_switches")
          .select(sql<number>`1`.as("x"))
          .where("kind", "=", "extension")
          .where("component_id", "=", name),
      )
      .union(
        db
          .selectFrom("extension_org_overrides")
          .select(sql<number>`1`.as("x"))
          .where("plugin", "=", name),
      )
      .limit(1)
      .executeTakeFirst();
    return hit !== undefined;
  });
}

const required = (name: string) =>
  new ApiError(
    "extension.required",
    `Extension ${name} is required by this deployment (a bootstrap plugin): it is enabled in every organization and cannot be disabled or uninstalled; a super admin can upgrade it`,
  );

const notFound = (name: string) =>
  new ApiError("extension.not_found", `Extension ${name} is not installed in this deployment`);

/** `to` 比 `from` 旧（任一方不是合法 semver 时不算降级）。 */
const isDowngrade = (to: string, from: string): boolean =>
  semver.valid(to) !== null && semver.valid(from) !== null && semver.lt(to, from);

/** The extension points a stored package's reviewed manifest provides. */
function providesOf(section: unknown): string[] {
  return extensionPointRefs((section as PluginExtensionSection | null)?.manifest?.provides ?? []);
}

/** The audit detail of an owner's operation. */
function ownerDetail(owner: ExtensionOpsOwner | undefined): Record<string, unknown> {
  if (owner === undefined) return {};
  return { ownerOrgId: owner.orgId, ...(owner.rollback === true && { rollback: true }) };
}
