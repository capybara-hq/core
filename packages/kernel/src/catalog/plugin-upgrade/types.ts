import type { ConnectorTemplateFile, ParsedTheme, PluginManifest } from "@capybara-hq/plugin-sdk";
import type { SkillManifest } from "../../db/kernel-schema.js";
import type { FrozenInstall } from "../../extensions/admin-ops.js";
import type { PackageWarning } from "../../extensions/permission-view.js";
import type { PermissionApproveResult } from "../../extensions/permissions.schemas.js";
import type { PreparedApproval } from "../../extensions/permissions.service.js";
import type { TemplateGuideChange } from "../../extensions/plugin-guides.js";
import type {
  FullAccessAcknowledgement,
  RevisionReview,
} from "../../extensions/revision-review.js";
import type { SingleProviderNote } from "../../extensions/single-provider.js";
import type { PrivateEndpointReview } from "../../net/private-endpoints.js";
import type { OfficialPublisherProof } from "../../packages/official-publisher.js";
import type { ThemePreview } from "../../themes/theme-usage.js";
import type { ConnectorSetup } from "../../tools/connector-setup.js";
import type {
  CatalogVersionFiles,
  readCatalogAgentTemplates,
  readCatalogTemplates,
  readCatalogThemes,
} from "../catalog-content.js";
import type { ComponentKind } from "../component-state.js";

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
   * its template needs an org credential or OAuth client (`setupNeed`).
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
   * id. Hashed by org id and `failing` only. An owner's preview (`previewForOwner`) drops both
   * for orgs other than the owner.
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
   * An owner's update preview only (`previewForOwner`): the name of every org the preview
   * mentions, by id. An org admin cannot read other orgs, and these names are already disclosed to
   * the owner (rulings P3-14, P3-19). Not covered by `diffHash`.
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

export interface VersionRow extends CatalogVersionFiles {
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
export interface OwnerMode {
  orgId: string;
}

export type UpdateMode = "standalone" | "reviewed-import" | "bootstrap";

export interface UpdateActorOpts {
  actorTokenId?: string;
  auditDetail?: Record<string, unknown>;
}

/** The deployment's extension step of an update. */
export interface ExtensionStep {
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
export interface TargetContents {
  skillNames: string[];
  agents: Awaited<ReturnType<typeof readCatalogAgentTemplates>>;
  templates: Awaited<ReturnType<typeof readCatalogTemplates>>;
  themes: Awaited<ReturnType<typeof readCatalogThemes>>;
}

/** What the confirm's transaction reuses from the diff computed before it. */
export interface Pre {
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
export interface ConnectorCreate {
  orgId: string;
  templateId: string;
  file: ConnectorTemplateFile;
}

/** A connector the update changes, with what its update needs. */
export interface ConnectorChange {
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
export interface UpdateDiff {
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

/** The plugin's live platform components loaded from PostgreSQL for diffing. */
export interface LiveComponents {
  skills: {
    id: string;
    name: string;
    scopeMode: "follow" | "own";
    scope: "all" | "named" | "optional";
    disabled: boolean;
    manifest: SkillManifest;
    catalogVersion: string | null;
    updatedOnOwn: boolean;
    ownScope: boolean;
  }[];
  agentTemplates: {
    id: string;
    name: string;
    scopeMode: "follow" | "own";
    scope: "all" | "named" | "optional";
    disabled: boolean;
    definition: unknown;
    catalogVersion: string | null;
    updatedOnOwn: boolean;
    ownScope: boolean;
  }[];
  templates: {
    id: string;
    name: string;
    version: string;
    file: ConnectorTemplateFile;
    ownScope: boolean;
  }[];
  themes: {
    id: string;
    name: string;
    definition: ParsedTheme;
    catalogVersion: string | null;
    assetsDigest: string | null;
    ownScope: boolean;
  }[];
}
