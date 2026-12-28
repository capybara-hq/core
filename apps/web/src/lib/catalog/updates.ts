import type { PackageWarning, SingleProviderNote } from "../admin-extensions";
import type { PlatformComponentKind } from "../components";
import type {
  PrivateEndpointReview,
  ReviewRealm,
  RevisionPermissionReview,
  TargetApprovalScope,
} from "../permission-review";
import type { CatalogItem, LocalizedName, PluginScope, ThemePreview } from "./types";

/** An org whose own skills already use the name of a skill a change would offer it (rule 10). */
export interface ScopeConflict {
  orgId: string;
  orgName: string;
  name: string;
  /** The clashing skill ids and the plugins they come from. */
  skills: string[];
  plugins: string[];
}

/** What a scope change or a disable would take away (kernel `ScopePreview`). */
export interface ScopePreview {
  affected: {
    orgId: string;
    orgName: string;
    agents: { id: string; name: string }[];
    /** The connectors the plugin created there; they stay as the org's own. */
    connectorsKept: number;
  }[];
  needsConfig: string[];
  /** A scope change: the plugin's components with their own scope, which then follow it again. */
  replaced?: { kind: string; id: string; name: string }[];
  /** Orgs that would newly be offered a skill whose name their own skills use: refused. */
  conflicts?: ScopeConflict[];
  /** The plugin's themes the change takes away from some orgs. */
  themes?: ThemePreview[];
  grantScope?: { mode: PluginScope; orgs: string[] };
  scopeReview?: { plugin: string; approvalScope: TargetApprovalScope };
  scopeHash: string;
}

/** `{ scope, orgs? }` (a scope change) or `{ disabled: true }` (a disable). */
export type ScopeTarget = { scope: PluginScope; orgs?: string[] } | { disabled: true };

/**
 * A staged import's target scope when previewing permissions for a specific scope selection.
 */
export type ImportScopeTarget = { scope: PluginScope; orgs: readonly string[] };

/** How a platform component differs between the platform's and the target version (spec §7.1). */
export type UpdateChange = "added" | "removed" | "upgrade" | "downgrade" | "same";

/** One component of a platform update preview (kernel `PlatformUpdateComponent`). */
export interface PlatformUpdateComponent {
  kind: PlatformComponentKind;
  /** The platform component (null: added by the target). */
  id: string | null;
  /** Skill or agent template name; a connector template's id. */
  name: string;
  change: UpdateChange;
  from: string | null;
  to: string | null;
  /** Updated on its own (spec §7.2): the confirm moves it to the plugin's version. */
  updatedOnOwn: boolean;
  /** It has its own scope: the update keeps it. */
  ownScope: boolean;
  /** Orgs whose copy is pinned to its own version: the confirm clears the pins. */
  pinnedOrgs: string[];
  /** A removed component agents still use: it stays, with the orgs and agents using it. */
  kept?: { orgId: string; agents: { id: string; name: string }[] }[];
}

/** The org connectors a platform update touches (kernel `PlatformUpdateConnectorOrg`). */
export interface PlatformUpdateConnectorOrg {
  orgId: string;
  connectors: { id: string; name: string; templateId: string; credentialsReset: boolean }[];
  /**
   * Connectors the update creates from the templates it turns on (added, or no longer shipped
   * off); `needs_config` ones wait for an org admin's configuration.
   */
  created: { templateId: string; displayName: LocalizedName; setup: "ready" | "needs_config" }[];
  /**
   * Templates turned on whose connector waits until the connector plugin of `kind` is on in the
   * org (then created for it).
   */
  deferred: { templateId: string; displayName: LocalizedName; kind: string }[];
  /** Templates now shipped off that turn off in the org; their connectors stay. Absent when none. */
  turnedOff?: {
    templateId: string;
    agents: { id: string; name: string }[];
    connectorsKept: number;
  }[];
}

/** `POST /api/v1/admin/catalog/items/:id/update/preview` (kernel `PlatformUpdatePreview`). */
export interface PlatformUpdatePreview {
  itemId: string;
  name: string;
  from: string | null;
  to: string;
  components: PlatformUpdateComponent[];
  /**
   * The deployment's extension moves (one version for every org using it); null: unchanged. `to`
   * null: the version drops the extension (an owner update only).
   */
  extension: {
    from: string | null;
    to: string | null;
    orgs: string[];
    needsApproval: boolean;
    /**
     * The permission review the target revision gets once installed (`items/:id/update/preview`
     * only): a full-access acknowledgement sent with the update names its hash and realms (#1512).
     */
    review?: {
      hash: string;
      acknowledge: ReviewRealm[];
      consent:
        | { kind: "granted"; generation: number }
        | { kind: "continuity" }
        | { kind: "review"; reason: string };
      blocked?: string;
      /** What the person reads before acknowledging (the confirm page's display). */
      display: RevisionPermissionReview["display"];
      /** The target package's risky migration statements, read before acknowledging. */
      warnings: PackageWarning[];
      /** The target's private endpoint aliases as the deployment configures them. */
      privateEndpoints: PrivateEndpointReview;
    };
  } | null;
  connectorOrgs: PlatformUpdateConnectorOrg[];
  /**
   * Orgs where the scope sync will try to install the plugin after the update (it wants it on
   * there); `failing`: its last attempt there failed, with `lastFailure`.
   */
  scopeInstalls: { orgId: string; orgName: string; failing?: true; lastFailure?: string }[];
  /**
   * The names of the orgs the preview mentions, by id (an owner's update preview, Task 9: an org
   * admin cannot read other orgs' names); absent from kernels that do not send it.
   */
  orgNames?: Record<string, string>;
  /** The themes the update removes that are on in some org. */
  themes?: ThemePreview[];
  /** Confirm with it; 409 `plugin.upgrade_stale` once what the update does changed. */
  diffHash: string;
}

/** `PUT /api/v1/admin/catalog/items/:id/update` (kernel `PlatformUpdateResult`). */
export interface PlatformUpdateResult {
  itemId: string;
  /** The plugin's name, which its extension (when it ships one) has too. */
  name: string;
  version: string;
  components: PlatformUpdateComponent[];
  extension: PlatformUpdatePreview["extension"];
  connectorOrgs: PlatformUpdateConnectorOrg[];
  /**
   * The update installed the extension but left it disabled: a single-provider extension point it
   * provides is held by another enabled extension (`required`: by a required plugin).
   */
  extensionLeftDisabled?: SingleProviderNote;
  /** The moved revision still waits for a person's permission review. */
  permissionReviewPending?: true;
  /** What the update did with the target revision's grant (sent with an acknowledgement). */
  grant?:
    | { status: "granted" | "kept"; generation: number }
    | { status: "continued"; generation: number; fullAccess: ReviewRealm[] }
    | { status: "skipped"; reason: string };
}

/** `POST /api/v1/admin/catalog/imports/:stagingId/update` (kernel `PlatformImportUpdateResult`). */
export interface PlatformImportUpdateResult {
  item: CatalogItem;
  update: PlatformUpdateResult;
}
