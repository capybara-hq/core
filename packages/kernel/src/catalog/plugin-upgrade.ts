// The platform plugin update (plugin and component management spec §7, plugin scope phase 2,

// Task 7): a platform plugin has one version for the deployment, so an update is previewed and
// confirmed once by the super admin, per component. The per-org upgrade routes are retired (ruling
// F2).
import { createHash } from "node:crypto";
import type { ConnectorTemplateFile, ParsedTheme, PluginManifest } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { onTemplatesUpgraded } from "../automations/plugin-lifecycle.js";
import type { KernelSchemaDb, SkillManifest } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import {
  ExtensionAdminOps,
  type FrozenInstall,
  pendingGrantFromReview,
} from "../extensions/admin-ops.js";
import { ExtensionBlobs } from "../extensions/blobs.js";
import type { LoadedBootstrapManifest } from "../extensions/bootstrap-extra.js";
import { PluginInstallLock } from "../extensions/locks.js";
import type { PackageWarning } from "../extensions/permission-view.js";
import type { PermissionApproveResult } from "../extensions/permissions.schemas.js";
import { ExtensionPermissions, type PreparedApproval } from "../extensions/permissions.service.js";
import { PluginGuides, type TemplateGuideChange } from "../extensions/plugin-guides.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import {
  assertReviewConfirmable,
  checkAcknowledgement,
  type FullAccessAcknowledgement,
  type RevisionReview,
} from "../extensions/revision-review.js";
import type { SingleProviderNote } from "../extensions/single-provider.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { notifySharedUpdate } from "../inbox/org-notices.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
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
import type { PrivateEndpointReview } from "../net/private-endpoints.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { OfficialPublisherProof } from "../packages/official-publisher.js";
import { sha512Hex } from "../packages/provenance.js";
import { packagePath } from "../packages/tgz.js";
import { StorageService } from "../storage/storage.service.js";
import {
  assertNotPlatformDefault,
  pickedByIn,
  type ThemePreview,
  themesPreview,
} from "../themes/theme-usage.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { type ConnectorSetup, setupNeed } from "../tools/connector-setup.js";
import type { PreparedTemplateUpdate, TemplateUpdateInput } from "../tools/connectors.service.js";
import { ConnectorsService } from "../tools/connectors.service.js";
import type { ConnectorAuth } from "../tools/credentials.js";
import {
  type CatalogVersionFiles,
  dirDigest,
  getPath,
  readCatalogAgentTemplates,
  readCatalogTemplates,
  readCatalogThemes,
  setPath,
  skillFilesDigest,
  templatePluginProblem,
  themeAssetsDigest,
} from "./catalog-content.js";
import { markVersionApplied, versionUsable } from "./catalog-items.js";
import {
  agentsUsing,
  type ComponentKind,
  clashingOrgSkills,
  clashingPlatformSkills,
  componentOn,
  connectorsMadeFrom,
  connectorTemplatesOn,
  listedIn,
  loadComponents,
  loadScopeState,
  pluginFactsOf,
  switchOf,
  themeIdClashes,
} from "./component-state.js";
import { credentialKey } from "./credential-key.js";
import { refreshCatalogDependencyEdges } from "./dependency-edges.js";
import { EFFECT_CANDIDATES_LOCK } from "./effect-work.js";
import { reconcileEnableRequestsOf } from "./enable-requests.js";
import { CatalogItemLock } from "./locks.js";
import { requireMarketplacePublisher } from "./marketplace-fetch.js";
import { orgPluginEffectIntent, orgUsable } from "./org-intent.js";
import { isUsable } from "./ownership.js";
import { PlanStale, PlatformComponents, type PreparedSync } from "./platform-components.js";
import { catalogSkillNames, PluginInstaller } from "./plugin-install.js";
import { assertDeclarativeUpload } from "./plugin-package.js";
import { officialPublisherIdentity, type PublisherEvidence } from "./provenance.js";
import { OFFICIAL_MARKETPLACE_ID, officialPublisherProofMode } from "./publisher-policy.js";
import type { PluginScope } from "./scope.js";
import { PluginScopeSync } from "./scope-sync.js";
import { oweTemplateConnectors } from "./template-connector-jobs.js";
import { compareVersions, satisfiesRange } from "./versions.js";

/** How a component differs between the platform's current and the target version (spec §7.1). */
export type UpdateChange = "added" | "removed" | "upgrade" | "downgrade" | "same";

/** One component of an update preview. */
export interface PlatformUpdateComponent {
  kind: ComponentKind;
  /** The platform component (null: added by the target). */
  id: string | null;
  /** Skill or agent template name; a connector template's or a theme's id. */
  name: string;
  change: UpdateChange;
  /** The catalog version of the component's current version (null: added, or no catalog version). */
  from: string | null;
  /** The target version (null: removed). */
  to: string | null;
  /** The current version was updated on its own (spec §7.2): the confirm moves it to the plugin's. */
  updatedOnOwn: boolean;
  /** The component has its own scope (spec §5 rule 2); the update keeps it. */
  ownScope: boolean;
  /**
   * The orgs where the component is on whose linked copy is pinned to its own version (ruling B2):
   * the confirm clears those pins, except for a removed component (the copy keeps its version).
   */
  pinnedOrgs: string[];
  /**
   * A removed skill or agent template agents use: it stays (spec §7.3), listed with the orgs and
   * agents using it. Absent otherwise.
   */
  kept?: { orgId: string; agents: { id: string; name: string }[] }[];
}

/** The org connectors an update touches (ruling E2, spec §6). */
export interface PlatformUpdateConnectorOrg {
  orgId: string;
  /**
   * Connectors made from a changed template: they get the template's endpoint preset (the org's
   * values at the editable paths), auth preset and default policies; `credentialsReset` when the
   * auth method or the credentials it needs changed (cleared: the org re-enters them).
   */
  connectors: { id: string; name: string; templateId: string; credentialsReset: boolean }[];
  /**
   * The connectors the update creates in the org where the plugin is on (plugin pages spec
   * §5.2.3): one per template it turns on there (added ones, and ones the target no longer ships
   * off without an org switch) that has no live connector in the org yet, and whose connector
   * extension is on in the org. `setup`: the state the connector starts in, `needs_config` when
   * its template needs an org credential or OAuth client ({@link setupNeed}).
   */
  created: {
    templateId: string;
    displayName: ConnectorTemplateFile["displayName"];
    setup: ConnectorSetup;
  }[];
  /**
   * Templates turned on in the org whose connector the update does not create (ruling R27): the
   * connector extension of their `kind` is not on in the org (or not loaded yet). The update owes
   * the org's template connector ensure, which creates each once its connector plugin is on there.
   */
  deferred: {
    templateId: string;
    displayName: ConnectorTemplateFile["displayName"];
    kind: string;
  }[];
  /**
   * Templates the target ships off (`defaultEnabled: false`) that were on in the org only by
   * default (no org switch): they turn off there, with the agents using them; the connectors made
   * from them stay as the org's own (`connectorsKept`). Absent when none.
   */
  turnedOff?: {
    templateId: string;
    agents: { id: string; name: string }[];
    connectorsKept: number;
  }[];
}

/** The permission review of an update's target revision, as its preview shows it. */
export type TargetReview = Pick<
  RevisionReview,
  "hash" | "acknowledge" | "consent" | "blocked" | "display"
> & {
  /** The target package's risky migration statements, read before acknowledging. */
  warnings: PackageWarning[];
  /** The target's private endpoint aliases as the deployment configures them (#1536). */
  privateEndpoints: PrivateEndpointReview;
};

function reviewNeedsApproval(review: Pick<RevisionReview, "blocked" | "consent"> | undefined) {
  return review === undefined || review.blocked !== undefined || review.consent.kind === "review";
}

/** `POST /api/v1/admin/catalog/items/:id/update/preview`. */
export interface PlatformUpdatePreview {
  itemId: string;
  name: string;
  /** The platform's current version (null: never synced). */
  from: string | null;
  to: string;
  components: PlatformUpdateComponent[];
  /**
   * The deployment's extension moves (`from` null: installed by the update); null: unchanged.
   * `orgs`: the orgs using it (where the plugin is on; spec §7.4, one version for all of them);
   * `needsApproval`: the target extension revision needs a new review,
   * so it waits as `pending_approval` until the super admin approves them.
   */
  extension: {
    from: string | null;
    /** null: the target drops the extension (an owner update only, ruling P3-12'). */
    to: string | null;
    orgs: string[];
    needsApproval: boolean;
    /**
     * The permission review the target revision gets once installed (`items/:id/update/preview`
     * only, when the update moves the extension to a stored package; #1512): a full-access
     * acknowledgement sent with the update names its `hash` and exactly its `acknowledge`. Not in
     * `diffHash`.
     */
    review?: TargetReview;
  } | null;
  connectorOrgs: PlatformUpdateConnectorOrg[];
  /**
   * The orgs where the scope sync owed with the update will install the plugin (plugin pages spec
   * §5.2.3): its scope wants it on there and the org has no live install (one that waited for
   * connector input before installs took none). `failing`: the scope sync's last attempt there
   * failed (an `install_failed` effects row), `lastFailure` its message. Sorted by org
   * id. Hashed by org id and `failing` only. An owner's preview ({@link
   * PlatformPluginUpdater.previewForOwner}) drops both for orgs other than the owner.
   */
  scopeInstalls: { orgId: string; orgName: string; failing?: true; lastFailure?: string }[];
  /**
   * Connector templates whose setup guide the update changes (code blocks or checks of the admin
   * text): "the setup guide of template X changed; org admins of N orgs will be asked to update
   * their app" (spec 2026-11-09-setup-guides-v2-design.md §11). Counts only. Not covered by
   * `diffHash` (nothing the confirm does depends on it).
   */
  guideChanges: TemplateGuideChange[];
  /**
   * The themes the update removes that are on in some org (themes spec §6): the orgs whose default
   * each is and how many people picked it. Absent when no such theme is removed.
   */
  themes?: ThemePreview[];
  /**
   * An owner's update preview only ({@link PlatformPluginUpdater.previewForOwner}): the name of
   * every org the preview mentions, by id. An org admin cannot read other orgs, and these names
   * are already disclosed to the owner (rulings P3-14, P3-19). Not covered by `diffHash`.
   */
  orgNames?: Record<string, string>;
  /** Confirm with it; recomputed under the item lock at the confirm. */
  diffHash: string;
}

/** `PUT /api/v1/admin/catalog/items/:id/update`. */
export interface PlatformUpdateResult {
  itemId: string;
  /** The plugin's name, which its extension (when it ships one) has too. */
  name: string;
  version: string;
  components: PlatformUpdateComponent[];
  extension: PlatformUpdatePreview["extension"];
  connectorOrgs: PlatformUpdateConnectorOrg[];
  /**
   * The update installed the extension but left it disabled: another enabled extension provides a
   * single-provider extension point it provides (an extension the update added, or a new version
   * that newly provides the point). Code `extension.single_provider_enabled` (disable that one
   * first) or `extension.single_provider_required` (a required plugin holds it: no replacing).
   */
  extensionLeftDisabled?: SingleProviderNote;
  /**
   * The moved extension revision still waits for a person's permission review (no grant recorded
   * by this update, and its review is not a continuation): the confirm page is where it goes next.
   */
  permissionReviewPending?: true;
  /**
   * What the update did with the target revision's grant when it was sent a full-access
   * acknowledgement (#1512): approved in the update's transaction, as the confirm page would.
   */
  grant?: PermissionApproveResult["grant"];
}

/** The update's input: the preview's `diffHash`, and optionally a full-access acknowledgement. */
export interface PlatformUpdateInput {
  version: string;
  diffHash: string;
  fullAccessAcknowledgement?: FullAccessAcknowledgement | undefined;
}

interface VersionRow extends CatalogVersionFiles {
  version: string;
  manifest: PluginManifest;
  extension_sha256: string | null;
  source?: string;
  source_ref?: string | null;
  source_detail?: unknown;
  integrity?: string | null;
}

/**
 * An update's target read from somewhere other than `catalog_item_versions`: an org upload's
 * staging (pre-flight F3), so the org's review can show the update before the version is imported.
 * Its files are at `object_prefix`, where the confirm's version row will point too.
 */
export type UpdateTarget = VersionRow;

/** The owner org an update acts for (ruling P3-12): its admin instead of the super admin. */
interface OwnerMode {
  orgId: string;
}

/** The deployment's extension step of an update. */
interface ExtensionStep {
  from: string | null;
  /** null: the target drops the extension; the update disables and uninstalls it (P3-12'). */
  to: string | null;
  /** The package to install; null for a removal. */
  sha256: string | null;
  /** The installation before the update, including the source used for admission. */
  previous: { sha256: string; source: string; catalog_item_id: string | null } | null;
  needsApproval: boolean;
  orgs: string[];
}

/** The target version's contents read from object storage (outside any transaction). */
interface TargetContents {
  skillNames: string[];
  agents: Awaited<ReturnType<typeof readCatalogAgentTemplates>>;
  templates: Awaited<ReturnType<typeof readCatalogTemplates>>;
  themes: Awaited<ReturnType<typeof readCatalogThemes>>;
}

/** What the confirm's transaction reuses from the diff computed before it. */
interface Pre {
  frozen?: FrozenInstall;
  contents: TargetContents;
  /** The extension step the update ran before the transaction (null: none). */
  extension: ExtensionStep | null;
  /** The orgs the diff creates connectors in (locked with the other orgs, before the item). */
  createOrgs: string[];
  publisherProof?: OfficialPublisherProof;
  /** The target revision's approval, written at the end of the transaction (#1512). */
  approval?: PreparedApproval;
  /** Rechecks a target that required no acknowledgement before the extension moved. */
  recheckConsent?: () => Promise<void>;
}

/** A connector the update creates from a template it turns on in an org. */
interface ConnectorCreate {
  orgId: string;
  templateId: string;
  file: ConnectorTemplateFile;
}

/** A connector the update changes, with what its update needs. */
interface ConnectorChange {
  orgId: string;
  id: string;
  name: string;
  connector: string;
  endpoint: unknown;
  templateId: string;
  file: ConnectorTemplateFile;
  credentialsReset: boolean;
}

/** Everything a confirm does, computed before anything is written. */
interface UpdateDiff {
  itemId: string;
  name: string;
  from: string | null;
  to: VersionRow;
  components: PlatformUpdateComponent[];
  extension: ExtensionStep | null;
  connectors: ConnectorChange[];
  creates: ConnectorCreate[];
  /** The orgs with a deferred template connector (ruling R27), sorted. */
  deferredOrgs: string[];
  connectorOrgs: PlatformUpdateConnectorOrg[];
  scopeInstalls: PlatformUpdatePreview["scopeInstalls"];
  /** See {@link PlatformUpdatePreview.themes}. */
  themes?: ThemePreview[];
  contents: TargetContents;
  dependencies: string[];
  diffHash: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const itemNotFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");
const stale = () =>
  new ApiError(
    "plugin.upgrade_stale",
    "The update preview is out of date (the catalog version, the platform components, a pin or a connector changed); preview the update again",
  );
const ackInvalid = (why: string) =>
  new ApiError(
    "plugin.full_access_ack_invalid",
    `The full-access acknowledgement does not match this update: ${why}; preview it again`,
    [{ reason: why }],
  );
const targetInvalid = (message: string, details?: unknown[]) =>
  new ApiError("plugin.upgrade_target_invalid", message, details);
/** A version an org uploaded that was never applied (P3-37, P3-52). */
const notApplied = (name: string, version: string) =>
  targetInvalid(
    `Version ${version} of plugin ${name} was uploaded by an organization and never applied or confirmed (or was rejected); the generic update cannot apply it`,
    [{ reason: "org_version_not_applied", version }],
  );
const KIND_ORDER: Record<ComponentKind, number> = {
  skill: 0,
  agent_template: 1,
  connector_template: 2,
  theme: 3,
};
/** How long one update holds its item (renewed while it runs). */
const UPDATE_LOCK_TTL_MS = 60_000;

/** The digest of all files of a catalog version. */
const filesDigest = (row: CatalogVersionFiles): string =>
  skillFilesDigest(row.files.map((f) => ({ path: f.path, sha256: f.sha256 })));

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
// org-filter: the platform plugin update (one version per deployment) moves the item's installs,
// connectors and pinned copies in every org by design, keyed by the platform item / template ids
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
    private readonly permissions: Pick<
      ExtensionPermissions,
      | "reviewTarget"
      | "prepareTargetReview"
      | "prepareApproval"
      | "approvePrepared"
      | "notifyApproved"
    >,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** The update preview (see the class comment); writes nothing. */
  async preview(itemId: string, version: string): Promise<PlatformUpdatePreview> {
    const d = await this.diff(itemId, version);
    const preview = await this.withGuideChanges(d);
    if (preview.extension === null || !d.extension?.sha256) return preview;
    const review = await this.targetReview(itemId, d, await this.expectedPublisher(d.to));
    return {
      ...preview,
      extension: {
        ...preview.extension,
        needsApproval: reviewNeedsApproval(review),
        ...(review !== undefined && { review }),
      },
    };
  }

  /**
   * The publisher evidence an update to `to` records: verified when it is an official marketplace
   * revision the update must prove (the proof is written in its transaction, so the stored row
   * does not carry it yet); otherwise what the stored row says (undefined).
   */
  private async expectedPublisher(to: VersionRow): Promise<PublisherEvidence | undefined> {
    if (to.source !== "marketplace" || !to.source_ref?.startsWith(`${OFFICIAL_MARKETPLACE_ID}:`)) {
      return undefined;
    }
    if ((await officialPublisherProofMode(this.db)) === "pin-only") return undefined;
    return { evidence: "verified", identity: officialPublisherIdentity() };
  }

  /**
   * The permission review of the revision an update installs (none when the extension does not
   * move to a stored package). Display: an unreadable package leaves it out, and the update then
   * refuses an acknowledgement the same way.
   */
  private async targetReview(
    itemId: string,
    d: UpdateDiff,
    publisher: PublisherEvidence | undefined,
  ): Promise<TargetReview | undefined> {
    // the package the diff installs (never looked up by version: a `+git.<sha12>` re-import shares
    // its manifest version with the original)
    const ext = d.extension;
    if (!ext?.to || !ext.sha256) return undefined;
    try {
      const r = await this.permissions.reviewTarget(
        d.name,
        { version: ext.to, sha256: ext.sha256, catalogItemId: itemId },
        { publisher },
      );
      return {
        hash: r.hash,
        acknowledge: r.acknowledge,
        consent: r.consent,
        ...(r.blocked !== undefined && { blocked: r.blocked }),
        warnings: r.warnings,
        privateEndpoints: r.privateEndpoints,
        // what the person reads before acknowledging: the same display the confirm page shows
        display: r.display,
      };
    } catch (e) {
      if (e instanceof ApiError) return undefined;
      throw e;
    }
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
    if (target.version !== version) {
      throw new Error(
        `internal: previewStaged got the staged target of version ${target.version} for version ${version}`,
      );
    }
    return this.withGuideChanges(await this.diff(itemId, version, { target }));
  }

  /** The preview of a diff with the template guides it changes. */
  private async withGuideChanges(d: UpdateDiff): Promise<PlatformUpdatePreview> {
    return {
      ...previewOf(d),
      guideChanges: await this.guides.templateGuideChanges(d.itemId, d.from, d.to),
    };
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
    // An internal invariant, not reachable from input: the only caller (OrgPluginUploads) passes
    // the staged target together with its own version (PluginImport.stagedTarget)
    if (staged !== undefined && staged.version !== version) {
      throw new Error(
        `internal: previewForOwner got the staged target of version ${staged.version} for version ${version}`,
      );
    }
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    await this.assertOwnedItem(orgId, itemId);
    // org-filter: deployment-wide impact preview for this owned plugin across its subscribers.
    const preview = await asPlatform(
      "preview the owned plugin update across affected organizations",
      async () =>
        this.withGuideChanges(
          await this.diff(itemId, version, {
            owner: { orgId },
            ...(staged !== undefined && { target: staged }),
          }),
        ),
    );
    // The owner sees the names of the orgs whose default a removed theme is (named like the other
    // orgs the preview mentions, P3-14 / P3-19), but people only of its own org: other orgs'
    // member counts were never disclosed to it. Display only: `diffHash` covers the full preview.
    const themes =
      preview.themes === undefined
        ? undefined
        : await Promise.all(
            preview.themes.map(async (t) => ({
              ...t,
              pickedBy: await pickedByIn(this.db, t.id, new Set([orgId])),
            })),
          );
    // Other orgs' scope sync failures are theirs: the owner sees only that the scope sync will try
    // to install there (their names, P3-19), not whether or why it failed. Display only as well
    const scopeInstalls = preview.scopeInstalls.map((o) =>
      o.orgId === orgId ? o : { orgId: o.orgId, orgName: o.orgName },
    );
    const owned = { ...preview, scopeInstalls, ...(themes !== undefined && { themes }) };
    return { ...owned, orgNames: await this.orgNamesOf(owned) };
  }

  /**
   * Locks, in sorted order and before the item (ruling P3-50), every live org the update may
   * write in: the orgs with connectors made from the plugin's connector templates, the orgs the
   * update creates connectors in (`creating`, from the diff before the transaction) and the item's
   * owner org. `acting`: the owner org an owner update acts for, locked with its admin re-checked
   * (`catalog.upload`; deleted -> 404 `org.not_found`). Returns the live orgs locked; another
   * deleted one is skipped.
   */
  private async lockUpdateOrgs(
    itemId: string,
    creating: readonly string[],
    acting?: { orgId: string; actor: string },
  ): Promise<Set<string>> {
    const item = await this.db
      .selectFrom("catalog_items")
      .select("owner_org_id")
      .where("id", "=", itemId)
      .executeTakeFirst();
    const made = await this.db
      .selectFrom("connectors as c")
      .innerJoin("platform_connector_templates as t", "t.id", "c.platform_template_id")
      .select("c.org_id")
      .distinct()
      .where("t.catalog_item_id", "=", itemId)
      .where("c.deleted_at", "is", null)
      .execute();
    const ids = new Set([...made.map((r) => r.org_id), ...creating]);
    if (item?.owner_org_id) ids.add(item.owner_org_id);
    if (acting !== undefined) ids.add(acting.orgId);
    const live = new Set<string>();
    for (const orgId of [...ids].sort()) {
      if (orgId === acting?.orgId) {
        await withOrgScope(orgId, () =>
          this.orgLock.lockAndAuthorize(orgId, acting.actor, "catalog.upload"),
        );
        live.add(orgId);
      } else if (await this.orgLock.tryLock(orgId)) {
        live.add(orgId);
      }
    }
    return live;
  }

  /** The names of the orgs a preview mentions, by id (an owner's preview, see `orgNames`). */
  private async orgNamesOf(p: PlatformUpdatePreview): Promise<Record<string, string>> {
    const ids = new Set<string>([
      ...(p.extension?.orgs ?? []),
      ...p.connectorOrgs.map((c) => c.orgId),
      ...p.scopeInstalls.map((o) => o.orgId),
      ...p.components.flatMap((c) => [...c.pinnedOrgs, ...(c.kept ?? []).map((k) => k.orgId)]),
      ...(p.themes ?? []).flatMap((t) => t.orgDefaults.map((o) => o.orgId)),
    ]);
    if (ids.size === 0) return {};
    const rows = await this.db
      .selectFrom("orgs")
      .select(["id", "name"])
      .where("id", "in", [...ids])
      .where("deleted_at", "is", null)
      .execute();
    return Object.fromEntries(rows.map((r) => [r.id, r.name]));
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
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    await this.authorizeOwner(orgId, actor);
    await this.assertOwnedItem(orgId, itemId);
    return this.locked(itemId, () => {
      // org-filter: deployment-wide update of this owned plugin and its subscribers in one transaction.
      return asPlatform("apply the owned plugin update across affected organizations", () =>
        this.updateLocked(actor, itemId, { version, diffHash }, opts, { orgId }),
      );
    });
  }

  /** Check ownership before widening the preview or update. The diff checks it again. */
  private async assertOwnedItem(orgId: string, itemId: string): Promise<void> {
    const item = await this.db
      .selectFrom("catalog_items")
      .select("id")
      .where("id", "=", itemId)
      .where("owner_org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!item) throw itemNotFound();
  }

  /** The actor is an admin of the owner org (a read of the membership under the org row lock). */
  @Transactional()
  private async authorizeOwner(orgId: string, actor: string): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actor, "catalog.upload");
  }

  /** Runs `f` holding the item's update lock (another update -> `plugin.install_in_progress`). */
  private async locked<T>(itemId: string, f: () => Promise<T>): Promise<T> {
    const handle = await this.locks.acquire(`plugin-update-${itemId}`, {
      ttlMs: UPDATE_LOCK_TTL_MS,
    });
    if (!handle) {
      throw new ApiError(
        "plugin.install_in_progress",
        "This plugin is being updated; try again when that update finishes",
      );
    }
    try {
      return await f();
    } finally {
      await handle.release();
    }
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
    opts: { actorTokenId?: string; auditDetail?: Record<string, unknown> } = {},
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
    opts: { actorTokenId?: string; auditDetail?: Record<string, unknown> } = {},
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
    opts: { actorTokenId?: string; auditDetail?: Record<string, unknown> },
    owner?: OwnerMode,
    mode: "standalone" | "reviewed-import" | "bootstrap" = "standalone",
    bootstrapManifest?: LoadedBootstrapManifest,
  ): Promise<PlatformUpdateResult> {
    // Storage is read and written here, before any transaction (see the class comment)
    const checked = await this.diff(itemId, input.version, {
      ...(owner && { owner }),
    });
    if (checked.diffHash !== input.diffHash) throw stale();
    // A combined import/update already rechecked the proof before approval. Bootstrap
    // authorizes its own revision through the reviewed pin, without an attestation lookup.
    const publisherProof =
      actor !== null && owner === undefined && mode === "standalone"
        ? await this.verifyStoredPublisher(checked.to)
        : undefined;
    const ext = checked.extension;
    if (owner !== undefined && ext?.sha256) {
      throw new ApiError(
        "catalog.org_upload_code",
        "Remove the extension before uploading to an organization, or ask a super admin to import the package on the platform.",
      );
    }
    const ack = input.fullAccessAcknowledgement;
    // the evidence the update records: the proof it just verified is written in its transaction
    const publisher: PublisherEvidence | undefined =
      publisherProof !== undefined
        ? { evidence: "verified", identity: officialPublisherIdentity() }
        : undefined;
    // Check the standalone review or recheck the combined import's live grant before installing.
    const reviewTarget =
      mode !== "bootstrap" && owner === undefined && ext?.sha256 && ext.to !== null
        ? { version: ext.to, sha256: ext.sha256, catalogItemId: itemId }
        : undefined;
    if (ack !== undefined && (actor === null || reviewTarget === undefined)) {
      throw ackInvalid("this update installs no extension revision to acknowledge");
    }
    const rebuildReview =
      reviewTarget === undefined
        ? undefined
        : await this.permissions.prepareTargetReview(checked.name, reviewTarget, { publisher });
    let frozen: FrozenInstall | undefined;
    let targetReview: RevisionReview | undefined;
    let acknowledgedReview: RevisionReview | undefined;
    const checkTargetConsent =
      rebuildReview &&
      (async () => {
        const review = await rebuildReview();
        assertReviewConfirmable(review);
        targetReview = review;
        checkAcknowledgement(review, ack);
        if (mode === "reviewed-import" && review.consent.kind !== "granted") {
          throw new ApiError(
            "plugin.review_stale",
            `The confirmed revision of ${checked.name} no longer has a covering grant; review it again`,
          );
        }
        if (ack !== undefined) acknowledgedReview = review;
        if (ext !== null) ext.needsApproval = reviewNeedsApproval(review);
      });
    await checkTargetConsent?.();
    const prepared = await this.platform.prepareSync(itemId, input.version);
    // The extension admin re-checks the actor: a super admin, or for an owner update the owner
    // org's admin (and audits it with `ownerOrgId`)
    const opsOwner = owner && { orgId: owner.orgId };
    let step: "extension" | "components" = "extension";
    let extensionMoved = false;
    let enabledHere = false;
    let leftDisabled: SingleProviderNote | undefined;
    /** A removal: the extension was enabled before it (put back enabled on failure). */
    let removedEnabled = false;
    let result: PlatformUpdateResult;
    let granted = false;
    try {
      if (ext?.sha256 === null) {
        // The target drops the extension (P3-12'): disabled (drained), then uninstalled
        const row = await this.db
          .selectFrom("extension_installs")
          .select("desired_state")
          .where("name", "=", checked.name)
          .executeTakeFirst();
        removedEnabled = row?.desired_state === "enabled";
        await this.ops.disable(checked.name, actor, opts.actorTokenId, opsOwner);
        extensionMoved = true;
        await this.ops.uninstall(checked.name, actor, opts.actorTokenId, opsOwner);
      } else if (ext) {
        const verifiedEvidence =
          publisherProof !== undefined || ack !== undefined
            ? {
                ...(publisherProof !== undefined && { proof: publisherProof }),
                ...(ack !== undefined && {
                  reviewedGrant: () =>
                    acknowledgedReview !== undefined
                      ? pendingGrantFromReview(acknowledgedReview)
                      : undefined,
                }),
              }
            : undefined;
        const installed = await this.ops.install(
          checked.name,
          ext.sha256,
          actor,
          opts.actorTokenId,
          {
            catalogItemId: itemId,
            ...(opsOwner && { owner: opsOwner }),
            ...(checkTargetConsent && { checkTargetConsent }),
            review: () => targetReview,
            ...(ack && { acknowledgement: ack }),
            deferPublication: (install) => {
              frozen = install;
            },
            ...(bootstrapManifest !== undefined && { bootstrapManifest }),
            ...(verifiedEvidence !== undefined && { verifiedEvidence }),
          },
        );
        extensionMoved = !frozen;
        // A new version newly providing a held single-provider point: left disabled by the install
        leftDisabled = installed.leftDisabled;
        if (ext.previous === null) {
          // An occupied single-provider point leaves it installed disabled
          const r = await this.ops.enableUnlessOccupied(
            checked.name,
            actor,
            opts.actorTokenId,
            opsOwner,
            {
              ...(bootstrapManifest !== undefined && { bootstrapManifest }),
              ...(verifiedEvidence !== undefined && { verifiedEvidence }),
            },
          );
          enabledHere = r.enabled;
          if (!r.enabled) leftDisabled = r.note;
        }
      }
      // Carry the acknowledged review rebuilt under the install lock into the approval
      // transaction. Load the installed package outside that transaction without rebasing
      // the review's previous grant after a replica's automatic promotion.
      let approval: PreparedApproval | undefined;
      if (ack !== undefined && !frozen) {
        if (!ext?.sha256 || acknowledgedReview === undefined) {
          throw new Error("Catalog update lost its checked approval target");
        }
        approval = await this.permissions.prepareApproval(
          checked.name,
          ext.sha256,
          ack,
          acknowledgedReview,
        );
      }
      step = "components";
      const { diff, grant } = await this.commit(
        actor,
        itemId,
        input,
        opts,
        {
          contents: checked.contents,
          ...(frozen && { frozen }),
          extension: ext,
          createOrgs: [...new Set(checked.creates.map((c) => c.orgId))],
          ...(publisherProof !== undefined && { publisherProof }),
          ...(approval !== undefined && { approval }),
          ...(ack === undefined && checkTargetConsent && { recheckConsent: checkTargetConsent }),
        },
        prepared,
        owner,
      );
      granted = grant !== undefined;
      result = {
        itemId,
        name: diff.name,
        version: diff.to.version,
        components: diff.components,
        extension: extensionView(diff.extension, grant === undefined),
        connectorOrgs: diff.connectorOrgs,
        ...(leftDisabled !== undefined && { extensionLeftDisabled: leftDisabled }),
        ...(grant !== undefined && { grant }),
      };
    } catch (e) {
      if (frozen) await frozen.abort();
      let rolledBack = true;
      if (extensionMoved && ext) {
        // An owner update was authorized at its start: the put-back is not checked again
        const back = opsOwner && { ...opsOwner, rollback: true as const };
        try {
          if (ext.previous !== null) {
            const { source, sha256, catalog_item_id } = ext.previous;
            await this.ops.install(checked.name, sha256, actor, opts.actorTokenId, {
              ...(source === "catalog" && catalog_item_id && { catalogItemId: catalog_item_id }),
              ...(source === "bootstrap" && {
                bootstrap: true,
                ...(bootstrapManifest !== undefined && { bootstrapManifest }),
              }),
              ...(back && { owner: back }),
            });
            // Restore the serving state after a removal or a single-provider conflict.
            if (removedEnabled || leftDisabled !== undefined) {
              await this.ops.enable(
                checked.name,
                actor,
                opts.actorTokenId,
                back,
                undefined,
                source === "bootstrap" && bootstrapManifest !== undefined
                  ? { bootstrapManifest }
                  : undefined,
              );
            }
          } else {
            // Installed by this update: an uninstall needs it disabled first
            if (enabledHere) await this.ops.disable(checked.name, actor, opts.actorTokenId, back);
            await this.ops.uninstall(checked.name, actor, opts.actorTokenId, back);
          }
        } catch (u) {
          rolledBack = false;
          this.log.error("putting a plugin's extension back after a failed update failed", {
            itemId,
            plugin: checked.name,
            err: u,
          });
        }
      }
      const code = e instanceof ApiError ? e.code : "internal";
      await this.auditFailure(actor, checked, { step, code, rolledBack }, opts);
      // A refusal found under the lock (stale, disabled meanwhile, a conflict, a downgrade the
      // extension's migrations refuse): returned as it is
      if (e instanceof ApiError && e.status < 500 && rolledBack) throw e;
      throw new ApiError(
        "plugin.upgrade_failed",
        rolledBack
          ? `Updating the plugin failed at step ${step} (${code}); the platform is back at version ${checked.from ?? "(none)"}`
          : `Updating the plugin failed at step ${step} (${code}) and putting its extension back failed; check the extension in the admin console`,
        [
          {
            step,
            code,
            ...(e instanceof ApiError && { message: e.message }),
            ...(e instanceof ApiError && e.details !== undefined && { causeDetails: e.details }),
            rolledBack,
          },
        ],
      );
    }
    // After the commit and outside the put-back's reach: hints and display reads only
    if (granted) await this.permissions.notifyApproved(checked.name);
    else if (actor !== null && owner === undefined && ext?.sha256 && ext.to !== null) {
      // the moved revision still waits for a person's review: the Platform handoff says so
      const pending = await this.permissions
        .reviewTarget(checked.name, { version: ext.to, sha256: ext.sha256, catalogItemId: itemId })
        .then((r) => r.consent.kind === "review")
        .catch(() => false);
      if (pending) result = { ...result, permissionReviewPending: true };
    }
    return result;
  }

  /** `plugin.platform_update_failed`, in a transaction of its own. */
  @Transactional({ propagation: "requires_new" })
  private async auditFailure(
    actor: string | null,
    diff: UpdateDiff,
    f: { step: string; code: string; rolledBack: boolean },
    opts: { actorTokenId?: string },
  ): Promise<void> {
    await audit(this.db, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      action: "plugin.platform_update_failed",
      target: diff.itemId,
      detail: { name: diff.name, from: diff.from, to: diff.to.version, ...f },
    });
  }

  /** Checks a marketplace revision chosen directly from the stored version list. */
  private async verifyStoredPublisher(to: VersionRow): Promise<OfficialPublisherProof | undefined> {
    const prefix = `${OFFICIAL_MARKETPLACE_ID}:`;
    if (to.source !== "marketplace" || !to.source_ref?.startsWith(prefix)) return undefined;
    const version = to.manifest.version;
    const suffix = `@${version}`;
    const name = to.source_ref.slice(prefix.length, -suffix.length);
    if (
      !name ||
      !to.source_ref.endsWith(suffix) ||
      !to.integrity ||
      sha512Hex(to.integrity) === undefined
    ) {
      throw new ApiError(
        "marketplace.publisher_unverified",
        "The official marketplace revision has no exact npm identity",
      );
    }
    if (to.extension_sha256 !== null) {
      const bytes = await this.blobs.get(to.extension_sha256);
      const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
      if (to.integrity !== actual) {
        throw new ApiError(
          "marketplace.integrity_mismatch",
          "The stored revision does not match the marketplace SHA-512",
        );
      }
    }
    if ((await officialPublisherProofMode(this.db)) === "pin-only") return undefined;
    return requireMarketplacePublisher(this.config.get(), {
      name,
      version,
      integrity: to.integrity,
    });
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
    opts: { actorTokenId?: string; auditDetail?: Record<string, unknown> },
    pre: Pre,
    prepared: PreparedSync,
    owner?: OwnerMode,
  ): Promise<{ diff: UpdateDiff; grant?: PermissionApproveResult["grant"] }> {
    if (owner !== undefined && actor === null) {
      throw new Error("an owner update needs the acting account");
    }
    await this.xactLock.lock(EFFECT_CANDIDATES_LOCK);
    // null: the kernel itself (the bootstrap step), no super admin to re-check
    if (owner === undefined && actor !== null) await this.adminLock.lockAndAuthorize(actor);
    // The global lock order (ruling P3-50): the orgs (sorted; the acting owner org's admin
    // re-checked at its place), then the item, then its components; an org deletion locks its org
    // row, then the items it owns
    const liveOrgs = await this.lockUpdateOrgs(
      itemId,
      pre.createOrgs,
      owner && actor !== null ? { orgId: owner.orgId, actor } : undefined,
    );
    const named = await this.db
      .selectFrom("catalog_items")
      .select("name")
      .where("id", "=", itemId)
      .executeTakeFirst();
    if (!named) throw itemNotFound();
    await this.itemLock.lock(named.name);
    if (pre.recheckConsent !== undefined || pre.frozen) {
      // Take the item row before the install lock, like ExtensionAdminOps.install.
      const item = await this.db
        .selectFrom("catalog_items")
        .select("id")
        .where("id", "=", itemId)
        .where("deleted_at", "is", null)
        .forUpdate()
        .executeTakeFirst();
      if (!item) throw itemNotFound();
      await this.installLock.lock(named.name);
    }
    const apply = async (): Promise<{
      diff: UpdateDiff;
      grant?: PermissionApproveResult["grant"];
    }> => {
      const diff = await this.diff(itemId, input.version, {
        pre,
        ...(owner && { owner }),
      });
      if (diff.diffHash !== input.diffHash) throw stale();
      if (!pre.frozen) await pre.recheckConsent?.();
      const t = this.db;

      if (pre.publisherProof !== undefined) {
        const { revision } = pre.publisherProof;
        if (
          diff.to.integrity !== revision.integrity ||
          diff.to.source_ref !== `official:${revision.name}@${revision.version}`
        ) {
          throw stale();
        }
        await t
          .updateTable("catalog_item_versions")
          .set({
            source_detail: JSON.stringify({
              ...(diff.to.source_detail as object | null),
              publisherProof: pre.publisherProof,
            }),
          })
          .where("item_id", "=", itemId)
          .where("version", "=", input.version)
          .execute();
      }

      // The platform versions (files copied before the transaction; rows only here)
      try {
        await this.platform.applySyncIn(prepared);
      } catch (e) {
        if (e instanceof PlanStale) throw stale();
        throw e;
      }

      // Removals (spec §7.3): kept while agents use it; otherwise soft-deleted
      const now = sql<Date>`now()`;
      let removedConnectorTemplate = false;
      for (const c of diff.components) {
        if (c.change !== "removed" || c.id === null || c.kept !== undefined) continue;
        if (c.kind === "connector_template") removedConnectorTemplate = true;
        const table =
          c.kind === "skill"
            ? "platform_skills"
            : c.kind === "agent_template"
              ? "platform_agent_templates"
              : c.kind === "theme"
                ? "platform_themes"
                : "platform_connector_templates";
        await t
          .updateTable(table as "platform_skills")
          .set({ deleted_at: now, updated_at: now })
          .where("id", "=", c.id)
          .execute();
        // every org's pending enable requests that name it (target, subject or a follower's)
        await reconcileEnableRequestsOf(t, this.hints, { kind: c.kind, id: c.id }, null);
      }

      // Pins of linked copies: moved to the plugin's version (spec §7.1)
      for (const c of diff.components) {
        if (c.change === "removed" || c.id === null || c.pinnedOrgs.length === 0) continue;
        if (c.kind === "skill") {
          await t
            .updateTable("skills")
            .set({ pinned_version: null, updated_at: now })
            .where("platform_skill_id", "=", c.id)
            .where("org_id", "in", c.pinnedOrgs)
            .where("pinned_version", "is not", null)
            .execute();
        } else if (c.kind === "agent_template") {
          await t
            .updateTable("agent_templates")
            .set({ pinned_version: null, updated_at: now })
            .where("platform_template_id", "=", c.id)
            .where("org_id", "in", c.pinnedOrgs)
            .where("pinned_version", "is not", null)
            .execute();
        }
      }

      // Connectors made from changed templates, in every org (ruling E2)
      const orgs = [...new Set(diff.connectors.map((c) => c.orgId))].sort();
      for (const orgId of orgs) {
        if (!liveOrgs.has(orgId)) {
          // Locked before the item (P3-50): an org not locked then is deleted (its connectors go
          // with it), or its connector was made since, which changes what the update does
          const live = await t
            .selectFrom("orgs")
            .select("id")
            .where("id", "=", orgId)
            .where("deleted_at", "is", null)
            .executeTakeFirst();
          if (live === undefined) continue;
          throw stale();
        }
        for (const c of diff.connectors.filter((x) => x.orgId === orgId)) {
          const prepared = await this.prepare(actor, itemId, diff.to.version, c);
          await this.connectors.applyTemplateIn(orgId, c.id, actor, prepared, opts.actorTokenId);
        }
      }

      // Connectors of the templates the update turns on, in every org where the plugin is on (plugin
      // pages spec §5.2.3): rows only, no outbound call; a ready one's tool list is owed through the
      // outbox. Created by the kernel itself (no actor: the super admin need not be an org member)
      for (const c of diff.creates) {
        // Locked before the item (P3-50) from the diff before the transaction, which the diffHash
        // check matched: the recomputed diff names only live, locked orgs (an org deleted since
        // drops out of it and fails the hash check as stale), so this guards the invariant only
        if (!liveOrgs.has(c.orgId)) throw stale();
        await this.createTemplateConnectorIn(itemId, diff.to.version, c);
      }
      // A deferred connector writes nothing (ruling R27): the org's ensure creates it once its
      // connector extension is on there and loaded (the job retries while it is not loaded)
      for (const orgId of diff.deferredOrgs) await oweTemplateConnectors(this.outbox, t, orgId);

      // One version for the deployment: every live org install of the plugin moves with it (one
      // still installing too; an install marked installed later records the platform version
      // current at its commit, PluginInstaller.markInstalled)
      await t
        .updateTable("plugin_installs")
        .set({ version: diff.to.version })
        .where("item_id", "=", itemId)
        .where("version", "is not", null)
        .execute();
      if (owner !== undefined) {
        // An org's version becomes its latest once applied
        await t
          .updateTable("catalog_items")
          .set({ latest_version: diff.to.version })
          .where("id", "=", itemId)
          .execute();
        await markVersionApplied(t, itemId, diff.to.version);
      }
      await refreshCatalogDependencyEdges(t);
      // its members' automations follow the templates of the version now serving (spec §4.5)
      const served = await t
        .selectFrom("catalog_item_versions")
        .select("automation_templates")
        .where("item_id", "=", itemId)
        .where("version", "=", diff.to.version)
        .executeTakeFirst();
      await onTemplatesUpgraded(
        t,
        this.outbox,
        diff.name,
        (served?.automation_templates ?? []).map((x) => ({ name: x.template.name, hash: x.hash })),
      );
      if (removedConnectorTemplate) {
        afterCommit(() => this.events.emit("catalog.org-intent-changed", {}));
      }
      // The orgs using a shared org-owned plugin are told, one notice per plugin (a platform-owned
      // plugin tells nobody); a plugin never synced before has no version to come from
      if (diff.from !== null) {
        await notifySharedUpdate(
          t,
          this.hints,
          { kind: "plugin", id: itemId },
          { name: diff.name, from: diff.from, to: diff.to.version },
        );
      }
      await audit(t, {
        actorAccountId: actor,
        ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
        action: "plugin.platform_updated",
        target: itemId,
        detail: {
          name: diff.name,
          from: diff.from,
          to: diff.to.version,
          ...(owner !== undefined && { ownerOrgId: owner.orgId }),
          components: diff.components.map((c) => ({
            kind: c.kind,
            name: c.name,
            change: c.change,
            ...(c.kept !== undefined && { kept: true }),
            ...(c.pinnedOrgs.length > 0 && c.change !== "removed" && { unpinned: c.pinnedOrgs }),
          })),
          ...(diff.extension && {
            extension: extensionView(diff.extension, pre.approval === undefined),
          }),
          connectors: diff.connectors.map((c) => ({
            orgId: c.orgId,
            id: c.id,
            credentialsReset: c.credentialsReset,
          })),
          ...(diff.deferredOrgs.length > 0 && {
            deferredConnectors: diff.connectorOrgs.flatMap((o) =>
              o.deferred.map((d) => ({ orgId: o.orgId, templateId: d.templateId, kind: d.kind })),
            ),
          }),
          ...opts.auditDetail,
        },
      });
      // The scope sync of the item and its dependencies is owed with the update (outbox spec §8.1)
      for (const id of [itemId, ...diff.dependencies]) await this.sync.enqueueItem(id);
      // The acknowledged revision's grant commits with the update or not at all (#1512)
      if (pre.approval !== undefined && actor !== null) {
        const grant = await this.permissions.approvePrepared(actor, pre.approval, {
          ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
        });
        return { diff, grant };
      }
      return { diff };
    };
    if (!pre.frozen) return apply();
    let result: Awaited<ReturnType<typeof apply>> | undefined;
    const grant = await pre.frozen.publish(async () => {
      result = await apply();
    });
    if (!result) throw stale();
    return grant ? { ...result, grant } : result;
  }

  /**
   * The template update of one connector: the new endpoint preset with the org's values at the
   * editable paths, the auth preset and default policies; credentials cleared (no new ones: they
   * are the org's) when the credential shape changed.
   */
  private async prepare(
    actor: string | null,
    itemId: string,
    version: string,
    c: ConnectorChange,
  ): Promise<PreparedTemplateUpdate> {
    const template = c.file.template;
    const endpoint = structuredClone(template.endpoint) as Record<string, unknown>;
    for (const e of template.editableEndpoint ?? []) {
      const v = getPath(c.endpoint, e);
      if (v !== undefined) setPath(endpoint, e, v);
    }
    const input: TemplateUpdateInput = {
      endpoint,
      auth: template.auth as unknown as ConnectorAuth,
      ...(template.git !== undefined && { git: template.git }),
      template: {
        itemId,
        version,
        templateId: c.templateId,
        ...(template.defaultToolPolicies !== undefined && {
          defaultToolPolicies: template.defaultToolPolicies,
        }),
      },
      resetCredentials: false,
    };
    // Checked without credentials (nothing outbound); a changed shape then clears the old ones
    const prepared = await this.connectors.prepareTemplateUpdate(actor, c.connector, input);
    return c.credentialsReset
      ? { ...prepared, input: { ...prepared.input, resetCredentials: true } }
      : prepared;
  }

  /**
   * Creates the connector of a template the update turns on in an org, in the update's
   * transaction (the org row locked): as an install creates it (`PluginInstaller.planConnector`,
   * `ConnectorsService.createDeferredIn`: no outbound call, `needs_config` when the template needs
   * an org credential or OAuth client), by the kernel itself, and recorded on the org's live
   * install of the plugin when there is one (a builtin plugin has none).
   */
  private async createTemplateConnectorIn(
    itemId: string,
    version: string,
    c: ConnectorCreate,
  ): Promise<void> {
    const ci = this.installer.planConnector(
      null,
      { itemId, version },
      { id: c.templateId, file: c.file },
      "",
      undefined,
    );
    const connectorId = await this.connectors.createDeferredIn(c.orgId, null, ci, {
      auditDetail: { via: "platform_update" },
    });
    await this.installer.recordTemplateConnectorIn(c.orgId, itemId, connectorId, c.templateId);
  }

  /**
   * Computes an update (see the class comment). `target`: the target read from an org's staging
   * instead of `catalog_item_versions` (pre-flight F3). `owner`: an owner update (P3-12): the item
   * must be the org's, an extension-bearing target is refused, and a target dropping the
   * extension removes it.
   */
  private async diff(
    itemId: string,
    version: string,
    o: { pre?: Pre; target?: UpdateTarget; owner?: OwnerMode } = {},
  ): Promise<UpdateDiff> {
    const db = this.db;
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    const item = await db
      .selectFrom("catalog_items")
      .select([
        "id",
        "name",
        "scope",
        "disabled",
        "builtin",
        "deleted_at",
        "platform_synced_version",
        "owner_org_id",

        "latest_version",
      ])
      .where("id", "=", itemId)
      .executeTakeFirst();
    if (!item || item.deleted_at !== null) throw itemNotFound();
    // A super admin can update an org's plugin only to its currently applied version.
    if (o.owner === undefined && item.owner_org_id !== null && version !== item.latest_version) {
      throw notApplied(item.name, version);
    }
    if (o.owner !== undefined && item.owner_org_id !== o.owner.orgId) throw itemNotFound();
    if (item.disabled) {
      throw new ApiError(
        "catalog.item_disabled",
        "This plugin is disabled on the deployment; enable it before updating",
      );
    }
    const name = item.name;
    const versions = (await db
      .selectFrom("catalog_item_versions")
      .select([
        "version",
        "manifest",
        "object_prefix",
        "files",
        "extension_sha256",
        "applied_at",
        "source",
        "source_ref",
        "source_detail",
        "integrity",
      ])
      .where("item_id", "=", itemId)
      .execute()) as (VersionRow & { applied_at: Date | null })[];
    const to = o.target ?? versions.find((v) => v.version === version);
    if (!to)
      throw new ApiError("catalog.item_not_found", `Version ${version} of this item not found`);
    // Whoever owns the item now (a transfer keeps the version rows), the generic update never
    // reaches a version that was never applied (ruling P3-52)
    const row = versions.find((v) => v.version === version);
    if (o.owner === undefined && row && !versionUsable(row)) {
      throw notApplied(item.name, version);
    }
    if (o.owner !== undefined) assertDeclarativeUpload(to.manifest);
    const from = item.platform_synced_version;
    const fromRow = versions.find((v) => v.version === from);
    if (from === to.version) {
      // Confirming a preview whose update already ran (a concurrent confirm won): stale
      if (o.pre) throw stale();
      throw targetInvalid(`The platform already runs version ${from} of plugin ${name}`, [
        { reason: "same_version", version: from },
      ]);
    }

    const target = await this.extensionTarget(name, fromRow, to, o.owner !== undefined);
    let extension: ExtensionStep | null;
    if (o.pre) {
      // The confirm's transaction: the extension this update moved is expected in place (a
      // removed one gone)
      if (o.pre.extension) {
        const row = await db
          .selectFrom("extension_installs")
          .select("sha256")
          .where("name", "=", name)
          .executeTakeFirst();
        if ((row?.sha256 ?? null) !== o.pre.extension.sha256) throw stale();
        extension = o.pre.extension;
      } else {
        if (target !== null) throw stale();
        extension = null;
      }
    } else {
      extension = target && {
        ...target,
        needsApproval: false,
        orgs: [],
      };
    }
    const contents = o.pre?.contents ?? (await this.readContents(to));
    const dependencies = await this.checkDependents(name, to);

    // The platform's components of the plugin and the target's
    const live = await this.liveComponents(itemId);
    const components: PlatformUpdateComponent[] = [];
    const direction = (fromVersion: string | null): UpdateChange =>
      fromVersion === null || compareVersions(to.version, fromVersion) >= 0
        ? "upgrade"
        : "downgrade";
    const added = (kind: ComponentKind, n: string): PlatformUpdateComponent => ({
      kind,
      id: null,
      name: n,
      change: "added",
      from: null,
      to: to.version,
      updatedOnOwn: false,
      ownScope: false,
      pinnedOrgs: [],
    });

    // Skills (by name, by their files' digest)
    const toSkills = contents.skillNames.map((n, i) => {
      const entry = (to.manifest.skills ?? [])[i];
      return {
        name: n,
        digest: dirDigest(to, packagePath(entry?.path as string)),
      };
    });
    for (const s of toSkills) {
      const l = live.skills.find((x) => x.name === s.name);
      if (!l) {
        components.push(added("skill", s.name));
        continue;
      }
      const same = skillFilesDigest(l.manifest.files) === s.digest;
      components.push({
        kind: "skill",
        id: l.id,
        name: s.name,
        change: same ? "same" : direction(l.catalogVersion),
        from: l.catalogVersion,
        to: to.version,
        updatedOnOwn: l.updatedOnOwn,
        ownScope: l.ownScope,
        pinnedOrgs: [],
      });
    }
    for (const l of live.skills) {
      if (toSkills.some((s) => s.name === l.name)) continue;
      components.push({
        kind: "skill",
        id: l.id,
        name: l.name,
        change: "removed",
        from: l.catalogVersion,
        to: null,
        updatedOnOwn: l.updatedOnOwn,
        ownScope: l.ownScope,
        pinnedOrgs: [],
      });
    }

    // Agent templates (by name, canonical definition)
    const toAgents = contents.agents;
    for (const a of toAgents) {
      const l = live.agentTemplates.find((x) => x.name === a.template.name);
      if (!l) {
        components.push(added("agent_template", a.template.name));
        continue;
      }
      const same = canonicalJson(l.definition) === canonicalJson(a.template);
      components.push({
        kind: "agent_template",
        id: l.id,
        name: l.name,
        change: same ? "same" : direction(l.catalogVersion),
        from: l.catalogVersion,
        to: to.version,
        updatedOnOwn: l.updatedOnOwn,
        ownScope: l.ownScope,
        pinnedOrgs: [],
      });
    }
    for (const l of live.agentTemplates) {
      if (toAgents.some((a) => a.template.name === l.name)) continue;
      components.push({
        kind: "agent_template",
        id: l.id,
        name: l.name,
        change: "removed",
        from: l.catalogVersion,
        to: null,
        updatedOnOwn: l.updatedOnOwn,
        ownScope: l.ownScope,
        pinnedOrgs: [],
      });
    }

    // Connector templates (by id, canonical file) and the connectors made from them
    const toTemplates = contents.templates;
    const deps = this.installer.templateDeps();
    const connectors: ConnectorChange[] = [];
    const shippedOff = (f: ConnectorTemplateFile) => f.defaultEnabled === false;
    /** Templates whose `defaultEnabled` the target flips: id -> shipped off, and the platform id. */
    const flipped = new Map<string, boolean>();
    const flippedIds = new Map<string, string>();
    for (const ct of toTemplates) {
      const l = live.templates.find((x) => x.name === ct.id);
      if (!l) {
        const problem = templatePluginProblem(deps, ct.file.template);
        if (problem !== undefined) throw new ApiError("catalog.not_deployed", problem);
        components.push(added("connector_template", ct.id));
        continue;
      }
      const same = canonicalJson(l.file) === canonicalJson(ct.file);
      components.push({
        kind: "connector_template",
        id: l.id,
        name: ct.id,
        change: same ? "same" : direction(l.version),
        from: l.version,
        to: to.version,
        updatedOnOwn: false,
        ownScope: l.ownScope,
        pinnedOrgs: [],
      });
      if (same) continue;
      if (shippedOff(l.file) !== shippedOff(ct.file)) {
        flipped.set(ct.id, shippedOff(ct.file));
        flippedIds.set(ct.id, l.id);
      }
      const before = l.file.template;
      const after = ct.file.template;
      if (before.plugin !== after.plugin || before.connector !== after.connector) {
        throw targetInvalid(
          `Connector template ${ct.id} moves to another connector (${after.plugin} "${after.connector}"); remove the plugin and import the new version as a new plugin instead`,
          [
            {
              reason: "template_connector",
              template: ct.id,
              plugin: after.plugin,
              connector: after.connector,
            },
          ],
        );
      }
      const made = await db
        .selectFrom("connectors")
        .select(["id", "org_id", "name", "connector", "endpoint", "auth"])
        .where("platform_template_id", "=", l.id)
        .where("deleted_at", "is", null)
        .orderBy("org_id")
        .orderBy("id")
        .execute();
      if (made.length > 0) {
        const problem = templatePluginProblem(deps, after);
        if (problem !== undefined) throw new ApiError("catalog.not_deployed", problem);
      }
      for (const c of made) {
        connectors.push({
          orgId: c.org_id,
          id: c.id,
          name: c.name,
          connector: c.connector,
          endpoint: c.endpoint,
          templateId: ct.id,
          file: ct.file,
          credentialsReset:
            credentialKey(c.auth as ConnectorAuth) !==
            credentialKey(after.auth as unknown as ConnectorAuth),
        });
      }
    }
    for (const l of live.templates) {
      if (toTemplates.some((x) => x.id === l.name)) continue;
      components.push({
        kind: "connector_template",
        id: l.id,
        name: l.name,
        change: "removed",
        from: l.version,
        to: null,
        updatedOnOwn: false,
        ownScope: l.ownScope,
        pinnedOrgs: [],
      });
    }

    // Themes (by id, canonical definition and their assets' digest)
    const toThemes = contents.themes;
    for (const th of toThemes) {
      const l = live.themes.find((x) => x.name === th.id);
      if (!l) {
        components.push(added("theme", th.id));
        continue;
      }
      const same =
        canonicalJson(l.definition) === canonicalJson(th.theme) &&
        l.assetsDigest === th.assetsDigest;
      components.push({
        kind: "theme",
        id: l.id,
        name: th.id,
        change: same ? "same" : direction(l.catalogVersion),
        from: l.catalogVersion,
        to: to.version,
        updatedOnOwn: false,
        ownScope: l.ownScope,
        pinnedOrgs: [],
      });
    }
    for (const l of live.themes) {
      if (toThemes.some((x) => x.id === l.name)) continue;
      components.push({
        kind: "theme",
        id: l.id,
        name: l.name,
        change: "removed",
        from: l.catalogVersion,
        to: null,
        updatedOnOwn: false,
        ownScope: l.ownScope,
        pinnedOrgs: [],
      });
    }

    const onOrgs = await this.pluginOrgs(itemId);
    const appliedOrgs = item.builtin ? onOrgs : await this.appliedPluginOrgs(itemId);
    if (extension) extension = { ...extension, orgs: onOrgs };

    // Rule 10: an added skill must not take a name already used where the plugin is on
    const conflicts: { skill: string; orgId: string; conflicts: string[] }[] = [];
    for (const c of components) {
      if (c.kind !== "skill" || c.change !== "added") continue;
      for (const orgId of onOrgs) {
        const ids = [
          ...(await clashingOrgSkills(db, orgId, { id: "", itemId }, c.name)),
          ...(await clashingPlatformSkills(db, orgId, { id: "" }, c.name)).map((x) => x.id),
        ];
        if (ids.length > 0) conflicts.push({ skill: c.name, orgId, conflicts: ids.sort() });
      }
    }
    if (conflicts.length > 0) {
      throw new ApiError(
        "plugin.skill_conflict",
        `The update adds skills whose names organizations already use where the plugin is on (${[...new Set(conflicts.map((c) => c.skill))].join(", ")}); remove or rename those skills first`,
        conflicts,
      );
    }

    // Themes spec §7: an update never removes the platform default theme; rule 10 (§6): an added
    // theme must not take an id already on where the plugin is on
    const removedThemes = components
      .filter((c) => c.kind === "theme" && c.change === "removed" && c.id !== null)
      .map((c) => c.id as string);
    await assertNotPlatformDefault(db, removedThemes, () => "gone");
    const themeConflicts: { theme: string; orgId: string; themes: string[]; plugins: string[] }[] =
      [];
    for (const c of components) {
      if (c.kind !== "theme" || c.change !== "added") continue;
      for (const orgId of onOrgs) {
        const clash = await themeIdClashes(db, orgId, null, c.name);
        if (clash.length > 0) {
          themeConflicts.push({
            theme: c.name,
            orgId,
            themes: clash.map((x) => x.id),
            plugins: clash.map((x) => x.plugin ?? "platform"),
          });
        }
      }
    }
    if (themeConflicts.length > 0) {
      throw new ApiError(
        "theme.id_taken",
        `The update adds themes whose ids are already on in organizations where the plugin is on (${[...new Set(themeConflicts.map((c) => c.theme))].join(", ")}); switch those themes off there first`,
        themeConflicts,
      );
    }
    const themes = await this.themesLost(removedThemes);

    // Pinned copies (in orgs where the component is on) and removed components agents use
    for (const kind of ["skill", "agent_template"] as const) {
      const mine = components.filter((c) => c.kind === kind && c.id !== null);
      if (mine.length === 0) continue;
      const pins =
        kind === "skill"
          ? await db
              .selectFrom("skills")
              .select(["org_id", "platform_skill_id as platform_id"])
              .where(
                "platform_skill_id",
                "in",
                mine.map((c) => c.id as string),
              )
              .where("pinned_version", "is not", null)
              .where("deleted_at", "is", null)
              .execute()
          : await db
              .selectFrom("agent_templates")
              .select(["org_id", "platform_template_id as platform_id"])
              .where(
                "platform_template_id",
                "in",
                mine.map((c) => c.id as string),
              )
              .where("pinned_version", "is not", null)
              .where("deleted_at", "is", null)
              .execute();
      const facts = mine.map((c) => {
        const l = (kind === "skill" ? live.skills : live.agentTemplates).find((x) => x.id === c.id);
        return {
          id: c.id as string,
          itemId,
          scopeMode: l?.scopeMode ?? "follow",
          scope: l?.scope ?? "optional",
          disabled: l?.disabled ?? false,
        };
      });
      const st = await loadScopeState(db, kind, facts);
      for (const c of mine) {
        const f = facts.find((x) => x.id === c.id);
        if (!f) continue;
        const orgsPinned = [
          ...new Set(pins.filter((p) => p.platform_id === c.id).map((p) => p.org_id)),
        ];
        c.pinnedOrgs = orgsPinned
          .filter((orgId) =>
            componentOn(
              f,
              pluginFactsOf(st, itemId, orgId),
              listedIn(st, f.id, orgId),
              switchOf(st, f.id, orgId),
            ),
          )
          .sort();
        if (c.change !== "removed") continue;
        const kept: NonNullable<PlatformUpdateComponent["kept"]> = [];
        for (const orgId of await this.liveOrgs()) {
          const agents = await agentsUsing(db, orgId, kind, [c.id as string]);
          if (agents.length > 0) {
            kept.push({ orgId, agents: agents.map((a) => ({ id: a.id, name: a.name })) });
          }
        }
        if (kept.length > 0) c.kept = kept;
      }
    }

    // The org connectors: changed templates' connectors, templates turned on (their connectors
    // created) or off
    const addedTemplates = components
      .filter((c) => c.kind === "connector_template" && c.change === "added")
      .map((c) => c.name)
      // an added template shipped off is on nowhere (no org can have switched it on yet)
      .filter((id) => {
        const f = toTemplates.find((x) => x.id === id)?.file;
        return item.builtin || f === undefined || !shippedOff(f);
      });
    const byOrg = new Map<string, PlatformUpdateConnectorOrg>();
    const entry = (orgId: string) => {
      const e = byOrg.get(orgId) ?? { orgId, connectors: [], created: [], deferred: [] };
      byOrg.set(orgId, e);
      return e;
    };
    for (const c of connectors) {
      entry(c.orgId).connectors.push({
        id: c.id,
        name: c.name,
        templateId: c.templateId,
        credentialsReset: c.credentialsReset,
      });
    }
    const creates: ConnectorCreate[] = [];
    /** The orgs with a deferred connector: the update owes their template connector ensure. */
    const deferred = new Set<string>();
    if (addedTemplates.length > 0 || flipped.size > 0) {
      // a named plugin still on in an org it no longer lists gets nothing new there (the scope
      // sync removes it)
      const listedOrgs =
        item.scope === "named" && !item.builtin
          ? new Set(
              (
                await db
                  .selectFrom("catalog_item_scope_orgs")
                  .select("org_id")
                  .where("item_id", "=", itemId)
                  .execute()
              ).map((r) => r.org_id),
            )
          : undefined;
      const ids = [...flipped.keys()].sort();
      for (const orgId of appliedOrgs) {
        if (listedOrgs !== undefined && !listedOrgs.has(orgId)) continue;
        // a template the org already has a live connector from (one a switch-off kept) needs none
        const has = await this.installer.connectedTemplates(orgId, itemId);
        const turnedOn = [...(await connectorTemplatesOn(db, orgId, itemId, addedTemplates))];
        if (ids.length > 0) {
          const before = await connectorTemplatesOn(db, orgId, itemId, ids);
          const after = await connectorTemplatesOn(db, orgId, itemId, ids, flipped);
          for (const id of ids) {
            const platformId = flippedIds.get(id) as string;
            if (after.has(id) && !before.has(id)) {
              turnedOn.push(id);
            } else if (before.has(id) && !after.has(id)) {
              const agents = await agentsUsing(db, orgId, "connector_template", [platformId]);
              const e = entry(orgId);
              e.turnedOff = [
                ...(e.turnedOff ?? []),
                {
                  templateId: id,
                  agents: agents.map((a) => ({ id: a.id, name: a.name })),
                  connectorsKept: await connectorsMadeFrom(db, orgId, platformId),
                },
              ];
            }
          }
        }
        // A builtin plugin gets no connectors from an update until a design covers builtin
        // template connectors (ruling R28): it is on everywhere without an install
        if (item.builtin) continue;
        for (const id of turnedOn.sort()) {
          if (has.has(id)) continue;
          const file = toTemplates.find((x) => x.id === id)?.file;
          if (file === undefined) continue;
          const t = file.template;
          // Decided here, not only at the confirm (ruling R27), with the checks the confirm runs:
          // the template's connector extension loaded on this replica (planning; the bootstrap's
          // first pass runs before the extensions load) and its kind available in the org (the
          // create's own check, `ConnectorsService.kindAvailable`). Otherwise it waits; the update
          // owes the org's template connector ensure, which creates it once both hold
          if (
            !deps.findConnector(t.plugin, t.connector) ||
            !(await this.connectors.kindAvailable(orgId, t.connector))
          ) {
            deferred.add(orgId);
            entry(orgId).deferred.push({
              templateId: id,
              displayName: file.displayName,
              kind: t.connector,
            });
            continue;
          }
          creates.push({ orgId, templateId: id, file });
          entry(orgId).created.push({
            templateId: id,
            displayName: file.displayName,
            setup:
              setupNeed(t.auth as unknown as ConnectorAuth) === undefined
                ? "ready"
                : "needs_config",
          });
        }
      }
      // the connectors as the confirm plans them, checked now: a refusal shows in the preview as
      // a readable target refusal
      for (const id of new Set(creates.map((c) => c.templateId))) {
        const file = creates.find((c) => c.templateId === id)?.file as ConnectorTemplateFile;
        try {
          this.installer.planConnector(
            null,
            { itemId, version: to.version },
            { id, file },
            "",
            undefined,
          );
        } catch (e) {
          if (!(e instanceof ApiError)) throw e;
          throw targetInvalid(
            `Connector template ${id} of version ${to.version} cannot become a connector (${e.message}); fix the template and import a new version`,
            [
              {
                reason: "template_connector_invalid",
                template: id,
                code: e.code,
                ...(e.details !== undefined && { causeDetails: e.details }),
              },
            ],
          );
        }
      }
    }
    const toManifest = to.manifest as PluginManifest;
    const expectsSetup =
      toManifest.extension !== undefined ||
      (toManifest.connectorTemplates?.length ?? 0) > 0 ||
      (toManifest.dependencies?.length ?? 0) > 0;
    const scopeInstalls = expectsSetup ? await this.scopeInstallsOf(item, appliedOrgs) : [];
    const connectorOrgs = [...byOrg.values()]
      .map((e) => ({
        ...e,
        created: e.created.sort((a, b) => a.templateId.localeCompare(b.templateId)),
        deferred: e.deferred.sort((a, b) => a.templateId.localeCompare(b.templateId)),
        connectors: e.connectors.sort((a, b) =>
          `${a.templateId}\0${a.id}`.localeCompare(`${b.templateId}\0${b.id}`),
        ),
      }))
      .sort((a, b) => a.orgId.localeCompare(b.orgId));

    components.sort(
      (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name),
    );
    const diffHash = sha256(
      canonicalJson({
        itemId,
        from,
        to: to.version,
        manifest: to.manifest,
        files: filesDigest(to),
        // `needsApproval` is shown only: it does not change what the confirm does
        extension: extension && {
          from: extension.from,
          to: extension.to,
          orgs: extension.orgs,
          sha256: extension.sha256,
        },
        components,
        connectors: connectors.map((c) => ({
          id: c.id,
          endpoint: c.endpoint,
          reset: c.credentialsReset,
        })),
        connectorOrgs,
        // by org and failing state: an org's name or failure message changes nothing it does
        scopeInstalls: scopeInstalls.map((o) => ({ orgId: o.orgId, failing: o.failing === true })),
        // only when present: a diff without themes keeps the hash it had before themes
        ...(themes !== undefined && { themes }),
      }),
    );
    return {
      itemId,
      name,
      from,
      to,
      components,
      extension,
      connectors,
      creates,
      deferredOrgs: [...deferred].sort(),
      connectorOrgs,
      scopeInstalls,
      ...(themes !== undefined && { themes }),
      contents,
      dependencies,
      diffHash,
    };
  }

  /**
   * The target's skill names, agent templates, connector templates and themes, from object storage
   * (a theme failing its checks -> 400 `theme.invalid`, themes spec §6).
   */
  private async readContents(to: VersionRow): Promise<TargetContents> {
    return {
      skillNames: await catalogSkillNames(this.storage, to, to.manifest),
      agents: await readCatalogAgentTemplates(this.storage, to),
      templates: await readCatalogTemplates(this.storage, to),
      themes: await readCatalogThemes(this.storage, to),
    };
  }

  /**
   * The deployment's extension step: none when the target carries the extension the deployment
   * runs; a version without the extension the deployment runs for the plugin is refused, except
   * for an owner update (`allowRemove`, ruling P3-12': removing code runs none), which removes an
   * installed one; a move of a config-declared extension is refused.
   */
  private async extensionTarget(
    name: string,
    from: VersionRow | undefined,
    to: VersionRow,
    allowRemove = false,
  ): Promise<Omit<ExtensionStep, "needsApproval" | "orgs"> | null> {
    const want = to.manifest.extension;
    const row = await this.db
      .selectFrom("extension_installs")
      .select(["sha256", "version", "source", "catalog_item_id"])
      .where("name", "=", name)
      .executeTakeFirst();
    // Only an extension declared in the startup config runs without an install record; one this
    // replica still has loaded after its uninstall (until its reconcile) does not count
    const declared = this.registry.declared().get(name) === "config";
    const loaded = declared ? this.registry.manifests().find((m) => m.name === name) : undefined;
    if (!want) {
      if (allowRemove && from?.manifest.extension && row && !declared) {
        return { from: row.version, to: null, sha256: null, previous: row };
      }
      if (from?.manifest.extension && (row || declared)) {
        throw targetInvalid(
          `Version ${to.version} of plugin ${name} has no extension, but the deployment runs it; uninstall the extension first`,
          [{ reason: "extension_removed", version: to.version }],
        );
      }
      return null;
    }
    if (row) {
      if (row.sha256 === to.extension_sha256) return null;
    } else if (declared) {
      if (loaded?.version === want.manifest.version) return null;
      throw targetInvalid(
        `The extension of plugin ${name} is declared in the startup config at version ${loaded?.version ?? "(not loaded)"}; it cannot be moved to ${want.manifest.version} by an update`,
        [{ reason: "config_extension", deploymentVersion: loaded?.version ?? null }],
      );
    }
    if (to.extension_sha256 === null) {
      throw targetInvalid(`Version ${to.version} of plugin ${name} has no extension package`, [
        { reason: "extension_package", version: to.version },
      ]);
    }
    return {
      from: row?.version ?? null,
      to: want.manifest.version,
      sha256: to.extension_sha256,
      previous: row ?? null,
    };
  }

  /**
   * Other platform plugins depending on this one must accept the target (their platform version's
   * dependency range); returns the catalog items of the target's own dependencies (their scope
   * sync is owed with the update: rule 9).
   */
  private async checkDependents(name: string, to: VersionRow): Promise<string[]> {
    const rows = await this.db
      .selectFrom("catalog_items as i")
      .innerJoin("catalog_item_versions as v", (j) =>
        j
          .onRef("v.item_id", "=", "i.id")
          .on(
            sql<string>`v.version`,
            "=",
            sql<string>`coalesce(i.platform_synced_version, i.latest_version)`,
          ),
      )
      .select(["i.id", "i.name", "v.manifest"])
      .where("i.deleted_at", "is", null)
      .execute();
    for (const r of rows) {
      if (r.name === name) continue;
      const range = (r.manifest as PluginManifest).dependencies?.find(
        (d) => d.name === name,
      )?.version;
      if (range !== undefined && !satisfiesRange(to.version, range)) {
        throw targetInvalid(
          `Plugin ${r.name} depends on ${name}@${range}, which version ${to.version} does not satisfy`,
          [{ reason: "dependent_range", dependent: r.name, range, version: to.version }],
        );
      }
    }
    const wanted = new Set((to.manifest.dependencies ?? []).map((d) => d.name));
    return rows.filter((r) => wanted.has(r.name)).map((r) => r.id);
  }

  /** The plugin's live platform components with their current versions. */
  private async liveComponents(itemId: string) {
    const db = this.db;
    const skills = (
      await db
        .selectFrom("platform_skills as p")
        .innerJoin("platform_skill_versions as v", (j) =>
          j.onRef("v.skill_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
        )
        .select([
          "p.id",
          "p.name",
          "p.scope_mode",
          "p.scope",
          "p.disabled",
          "v.manifest",
          "v.catalog_version",
          "v.updated_on_own",
        ])
        .where("p.catalog_item_id", "=", itemId)
        .where("p.deleted_at", "is", null)
        .execute()
    ).map((r) => ({
      id: r.id,
      name: r.name,
      scopeMode: r.scope_mode,
      scope: r.scope,
      disabled: r.disabled,
      manifest: r.manifest as SkillManifest,
      catalogVersion: r.catalog_version,
      updatedOnOwn: r.updated_on_own,
      ownScope: r.scope_mode === "own",
    }));
    const agentTemplates = (
      await db
        .selectFrom("platform_agent_templates as p")
        .innerJoin("platform_agent_template_versions as v", (j) =>
          j.onRef("v.template_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
        )
        .select([
          "p.id",
          "p.name",
          "p.scope_mode",
          "p.scope",
          "p.disabled",
          "v.definition",
          "v.catalog_version",
          "v.updated_on_own",
        ])
        .where("p.catalog_item_id", "=", itemId)
        .where("p.deleted_at", "is", null)
        .execute()
    ).map((r) => ({
      id: r.id,
      name: r.name,
      scopeMode: r.scope_mode,
      scope: r.scope,
      disabled: r.disabled,
      definition: r.definition,
      catalogVersion: r.catalog_version,
      updatedOnOwn: r.updated_on_own,
      ownScope: r.scope_mode === "own",
    }));
    const templates = (
      await db
        .selectFrom("platform_connector_templates")
        .select(["id", "template_id", "current_version", "file", "scope_mode"])
        .where("catalog_item_id", "=", itemId)
        .where("deleted_at", "is", null)
        .execute()
    ).map((r) => ({
      id: r.id,
      name: r.template_id,
      version: r.current_version,
      file: r.file as ConnectorTemplateFile,
      ownScope: r.scope_mode === "own",
    }));
    const themes = (
      await db
        .selectFrom("platform_themes as p")
        .innerJoin("platform_theme_versions as v", (j) =>
          j.onRef("v.theme_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
        )
        .leftJoin("catalog_item_versions as cv", (j) =>
          j
            .onRef("cv.item_id", "=", "p.catalog_item_id")
            .onRef("cv.version", "=", "v.catalog_version"),
        )
        .select(["p.id", "p.name", "p.scope_mode", "v.definition", "v.catalog_version", "cv.files"])
        .where("p.catalog_item_id", "=", itemId)
        .where("p.deleted_at", "is", null)
        .execute()
    ).map((r) => ({
      id: r.id,
      name: r.name,
      definition: r.definition as ParsedTheme,
      catalogVersion: r.catalog_version,
      // no recorded files (should not happen): never equal, the update writes a new version
      assetsDigest: r.files === null ? null : themeAssetsDigest(r.files, r.definition),
      ownScope: r.scope_mode === "own",
    }));
    return { skills, agentTemplates, templates, themes };
  }

  /** The `themes` block of the preview: the orgs each of the removed themes `ids` is on in. */
  private async themesLost(ids: string[]): Promise<ThemePreview[] | undefined> {
    if (ids.length === 0) return undefined;
    const comps = await loadComponents(this.db, "theme", { ids });
    const st = await loadScopeState(this.db, "theme", comps);
    const orgs = await this.liveOrgs();
    const lost = new Map<string, Set<string>>();
    for (const c of comps) {
      const on = orgs.filter((orgId) =>
        componentOn(
          c,
          pluginFactsOf(st, c.itemId, orgId),
          listedIn(st, c.id, orgId),
          switchOf(st, c.id, orgId),
        ),
      );
      lost.set(c.id, new Set(on));
    }
    return themesPreview(this.db, lost);
  }

  /**
   * {@link PlatformUpdatePreview.scopeInstalls}: the live orgs without a live install (`onOrgs`
   * are those with one) that owe setup under the scope worker's intent predicate.
   * Builtin or unavailable plugins have no org setup plan.
   */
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
    if (item.builtin || !isUsable(item)) return [];
    const [orgs, failures] = await Promise.all([
      this.db
        .selectFrom("orgs")
        .select(["id", "name"])
        .where("deleted_at", "is", null)
        .where(({ ref }) => orgPluginEffectIntent(this.db, ref("orgs.id"), item.id))
        .orderBy("id")
        .execute(),
      this.db
        .selectFrom("plugin_installs")
        .select(["org_id", "error"])
        .where("status", "=", "install_failed")
        .where("item_id", "=", item.id)
        .execute(),
    ]);
    const failed = new Map(failures.map((r) => [r.org_id, r.error?.message]));
    const on = new Set(onOrgs);
    return orgs
      .filter((o) => !on.has(o.id))
      .map((o) => {
        const lastFailure = failed.get(o.id);
        return {
          orgId: o.id,
          orgName: o.name,
          ...(lastFailure !== undefined && { failing: true as const, lastFailure }),
        };
      });
  }

  private async pluginOrgs(itemId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom("orgs")
      .select("id")
      .where("deleted_at", "is", null)
      .where(({ ref }) => orgUsable(this.db, ref("orgs.id"), itemId))
      .orderBy("id")
      .execute();
    return rows.map((row) => row.id);
  }

  /** Applied org resources that the platform update must move with the catalog version. */
  private async appliedPluginOrgs(itemId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom("plugin_installs as a")
      .innerJoin("orgs as o", "o.id", "a.org_id")
      .select("a.org_id")
      .distinct()
      .where("a.item_id", "=", itemId)
      .where("a.version", "is not", null)
      .where("o.deleted_at", "is", null)
      .orderBy("a.org_id")
      .execute();
    return rows.map((r) => r.org_id);
  }

  private async liveOrgs(): Promise<string[]> {
    const rows = await this.db
      .selectFrom("orgs")
      .select("id")
      .where("deleted_at", "is", null)
      .orderBy("id")
      .execute();
    return rows.map((r) => r.id);
  }
}

/** The preview of a diff (without `guideChanges`, which reads PG). */
function previewOf(d: UpdateDiff): Omit<PlatformUpdatePreview, "guideChanges"> {
  return {
    itemId: d.itemId,
    name: d.name,
    from: d.from,
    to: d.to.version,
    components: d.components,
    extension: extensionView(d.extension),
    connectorOrgs: d.connectorOrgs,
    scopeInstalls: d.scopeInstalls,
    ...(d.themes !== undefined && { themes: d.themes }),
    diffHash: d.diffHash,
  };
}

/** The extension step as the preview and the result show it. */
function extensionView(
  e: ExtensionStep | null,
  canNeedApproval = true,
): PlatformUpdatePreview["extension"] {
  return (
    e && { from: e.from, to: e.to, orgs: e.orgs, needsApproval: canNeedApproval && e.needsApproval }
  );
}
