import type {
  HttpAccess,
  IdentityPolicy,
  LocalizedName,
  PermissionPurpose,
  UiDropReason,
} from "@capybara-hq/plugin-sdk";
import type { PluginScope } from "../../catalog/scope.js";
import type { ReportBodyInput } from "../../client/client.schemas.js";
import type { RouteFacts } from "../permission-set.js";
import type { ExtensionSource, ReplicaServing } from "../sources.js";

/** One group in the permission listing, grouped by category with `sensitive` highlighting categories that need admin attention. */
export interface PermissionGroup {
  category:
    | "provides"
    | "requires"
    | "optional"
    | "config"
    | "tables"
    | "secrets"
    | "storage"
    | "http"
    | "publicRoutes"
    | "embedRoutes"
    | "tools"
    | "silentTools"
    | "hooks"
    | "models"
    | "network"
    | "privateEndpoints"
    | "ui"
    | "components"
    | "client"
    | "dialIn"
    | "deviceAccess"
    | "triggers"
    | "inbox"
    | "agents"
    | "conversations"
    | "people"
    | "peopleFields"
    | "personalCredentials"
    | "fullAccess";
  /**
   * Sensitive category: secrets, public routes, tools, hooks, client components, client code,
   * device services, raw egress; also
   * the "provides" group when it holds one of {@link SENSITIVE_EXTENSION_POINTS}, and the "UI" group
   * (views and embeds) when it holds an embedded app (embed: the extension's own page in an iframe).
   */
  sensitive: boolean;
  items: string[];
  /** One-to-one with `items`: per-item sensitivity flag and reason (the UI highlights and explains using this without deciding itself). */
  entries: PermissionItem[];
}

export type Category = PermissionGroup["category"];

/**
 * Sensitive reason codes (the UI translates them by code): secrets, public routes, embed routes,
 * tools, hooks, embedded apps, client code and client components (client extensions spec §5.4: code that runs with
 * full trust in members' browsers), device services (`device_access`: long-lived processes in
 * conversations' devices), loopback port grants (`device_loopback_ports`: its device services may
 * reach local ports of the person's device), and sensitive extension points
 * ({@link SENSITIVE_EXTENSION_POINTS}; the code is the extension point name without `@<major>`, with
 * `-` replaced by `_`).
 */
export type SensitiveReason =
  | "secrets"
  | "public_routes"
  | "embed_routes"
  | "tools"
  | "silent_tool"
  | "hooks"
  | "ui_embed"
  | "client_code"
  | "ui_component"
  | "channel"
  | "directory"
  | "identity_source"
  | "device_provider"
  | "object_store"
  | "context"
  | "push_provider"
  | "device_access"
  | "device_loopback_ports"
  | "device_site_access"
  | "device_host_service"
  | "raw_egress"
  | "private_endpoint"
  | "people_field"
  | "personal_credential"
  | "migration_warnings";

export type EmailVerifiedRule = NonNullable<IdentityPolicy["mapping"]["emailVerifiedRequireAny"]>;

/** One item in a permission listing (inside a group, or one permission key in `added`). */
export interface PermissionItem {
  value: string;
  sensitive: boolean;
  /** Reason code when sensitive. */
  reason?: SensitiveReason;
  /** The publisher's declared purpose, rendered as plain text. */
  purpose?: PermissionPurpose;
  /** Whether the exact revision has a serving grant for this silent tool (admin view). */
  granted?: boolean;
  /**
   * On the identity exchange entry: the reviewed conditions that narrow a verified email
   * (`identityPolicy.mapping.emailVerifiedRequireAny`), shown so the reviewer sees what they approve.
   */
  emailVerifiedRequireAny?: EmailVerifiedRule;
  /**
   * On a route entry (plan task 3.2c): its access and the facts the kernel enforces besides it
   * (surfaces, response mode, extra request headers, limits). Bound to the revision, shown so the
   * reviewer sees them; they do not change the route's permission key.
   */
  route?: { access: HttpAccess } & RouteFacts & {
      /** Its response mode differs from the approved revision's (`from`), highlighted in reviews. */
      responseChanged?: { from: string };
    };
}

/** The groups whose items are routes. */
export const ROUTE_CATEGORIES: ReadonlySet<string> = new Set([
  "http",
  "publicRoutes",
  "embedRoutes",
]);

/**
 * Sensitive capabilities (D10 + planned extensions, F-AI): `device-provider@2` runs arbitrary commands in
 * the deployment, `object-store@1` holds every attachment and plugin package (D10); `channel@1`
 * receives the org's IM conversations (Ruling A33), `directory@1` can add people to orgs (creating
 * their accounts and identities), `identity-source@1` decides who can sign in as which account;
 * `context@1` adds text to the model's context in conversations of orgs that enable it (memory
 * plugin spec §6.1); `push-provider@1` receives the title and in-app path of every push
 * notification and the device tokens it delivers to (mobile app spec §9);
 * `conversation-target@1` receives the messages people send to their local agents (local agents
 * spec, part 2). A plugin providing any
 * of them has its "provides" group marked sensitive and `sensitive` true in the admin plugin
 * list, for the super admin to approve. Display only: the keys of the normalized permission set do not
 * change.
 */
export const SENSITIVE_EXTENSION_POINTS: readonly string[] = [
  "channel@1",
  "directory@1",
  "identity-source@1",
  "device-provider@2",
  "object-store@1",
  "context@1",
  "push-provider@1",
  "conversation-target@1",
];

/**
 * Deployment-level extension status (for admin display; F-I: replica rows store reasons and this
 * derives the display status).
 * `dependency`: a required capability has no loaded provider (F-M: ranked after `failed`, before `pending_approval`).
 * `conflict`: it provides a single-provider extension point another loaded extension provides (same
 * rank as `dependency`); it loads once that one is disabled.
 */
export type DeploymentExtensionStatus =
  | "enabled"
  | "disabled"
  | "pending_approval"
  | "pending_config"
  | "pending_migration"
  | "converging"
  /** Some replica's isolation supervisor fails: that replica does not serve it (the others do). */
  | "degraded"
  | "failed"
  | "dependency"
  | "conflict"
  /**
   * A bootstrap install on a version that is neither this kernel's pin nor one the deployment
   * recorded: no trust to admit it by (`BootstrapPinMovedError`); updating it to the pin fixes it.
   */
  | "bootstrap_pin_moved";

/** One item of the admin extension list (`GET /api/v1/admin/extensions`). */
export interface AdminExtensionView {
  name: string;
  /** The plugin's display name (`ExtensionDisplayNames`); null when it has none. */
  displayName: LocalizedName | null;
  /**
   * The URL of its plugin's icon on the admin catalog route (`PluginIcons`); null when the plugin's
   * latest version has none or there is no catalog item; absent on a degraded view (the read failed).
   */
  icon?: string | null;
  version: string;
  source: ExtensionSource;
  /** Installed package sha256; null for config-declared extensions. */
  sha256: string | null;
  status: DeploymentExtensionStatus;
  /** Desired state of the install record; null for config-declared extensions (always wanted enabled). */
  desired: { version: string; sha256: string; state: "enabled" | "disabled" } | null;
  serving: ReplicaServing;
  /** Each replica's most recent load report. */
  replicas: {
    replicaId: string;
    version: string;
    state: string;
    reason: string | null;
    detail: string | null;
    /** Previous version still served by this replica when the target version failed or awaits approval; otherwise null. */
    servingVersion: string | null;
    heartbeatAt: string;
  }[];
  permissions: PermissionGroup[];
  /** Reviewed tool defaults for the installed revision when it is loaded on this replica. */
  toolDefaults?: Record<string, "allow" | "ask">;
  /** Permission keys added relative to the approved snapshot (all keys when no snapshot exists). */
  added: string[];
  /** Per-item sensitivity flag and reason for `added`. */
  addedItems: PermissionItem[];
  removed: string[];
  /** See `reviewHash`: returned when approving in the web UI. */
  reviewHash: string;
  /** True if any permission group is sensitive (consistent with `permissions[].sensitive`). */
  sensitive: boolean;
  /**
   * Migration SQL review warnings for the installed package (same as `PackageReview.warnings` on
   * upload; empty for config-declared extensions). Highlighted and confirmed before approval.
   */
  warnings: PackageWarning[];
  /**
   * The extension points the manifest provides, in declared order (the extension page draws one
   * section per point in this order); empty when the package cannot be read.
   */
  provides: string[];
  /** Whether the extension has deployment-level config fields. */
  configurable: boolean;
  configValid: boolean;
  /**
   * Only when the platform config leaves required overridable fields empty (spec A §5.4a; the
   * extension still runs): the number of orgs where it is on and that still need their own config.
   */
  orgsNeedingConfig?: number;
  /** Can be uninstalled from the deployment (install records only, excluding required bootstrap plugins; must be disabled first). */
  removable: boolean;
  /**
   * A required bootstrap plugin (package ecosystem spec §7): enabled in every org, cannot be
   * disabled or uninstalled; a super admin may upgrade it.
   */
  required: boolean;
  /** The scope of the catalog plugin the extension ships in (builtin: `all`); null without one. */
  scope: PluginScope | null;
  /** Orgs where the extension is enabled (a required plugin: every org). */
  enabledOrgs?: number;
  /** Shipped with the deployment (a builtin plugin or a required bootstrap plugin). */
  builtin: boolean;
  /**
   * The catalog item whose detail owns the extension's tab on the platform's Plugins surface: its
   * one live source item; null without one (declared in the startup config) or with several.
   */
  canonicalItemId: string | null;
  /** Every live source item of the extension (`extension_catalog_sources`), by id. */
  sourceItemIds: string[];
  /** Where the install record came from (`bootstrap` for the bootstrap step); null for config-declared. */
  installSource: "npm" | "file" | "catalog" | "bootstrap" | null;
  /**
   * UI contributions this replica's loaded instance left out at load (UI slots spec §3.2): a slot the
   * catalog does not know, or not at that version. `[]` when the extension is not loaded here.
   */
  uiDropped: { id: string; ref: string; reason: UiDropReason }[];
  /**
   * The client build that runs (client extensions spec §9.1, §9.3, §10.4): the one a live replica
   * serves (the install's own package when it runs, else the older one still served beside an
   * upgrade awaiting approval or failed), or the install record package's build when no replica
   * serves one; its id (the package sha256), every file with its size, and the client API
   * version; null when that package has no client code (or the view is degraded).
   */
  client: { build: string; files: { path: string; bytes: number }[]; apiVersion: number } | null;
  /**
   * Crash and load reports of that build, newest first, at most 50: `orgId` is null for admin
   * pages and may name an org deleted since (rows stay until the 30-day prune). Empty without a
   * client build.
   */
  clientReports: {
    orgId: string | null;
    contribution: string | null;
    /** As the report was sent (`ReportBody.kind`). */
    kind: ReportBodyInput["kind"];
    count: number;
    firstAt: string;
    lastAt: string;
    lastMessage: string;
  }[];
  /**
   * Only with status `conflict`: the single-provider extension point and the other extensions that
   * provide it (they keep this one from loading; disabling them loads it, no restart).
   */
  conflict?: {
    extensionPoint: string;
    providers: { name: string; displayName: LocalizedName | null }[];
    /**
     * The provider the single-provider election picked (the first of `providers`) is not loaded
     * (failed, pending), so the point has no running provider: an admin warning.
     */
    unprovided?: true;
  };
  /**
   * Only on a disabled install record: another enabled extension provides a single-provider
   * extension point this one provides, so enabling it is refused (409
   * `extension.single_provider_enabled`) until that one is disabled; `required`: that one is a
   * required bootstrap plugin, which cannot be disabled, so this one cannot replace it (409
   * `extension.single_provider_required`).
   */
  enableBlocked?: {
    extensionPoint: string;
    enabled: { name: string; displayName: LocalizedName | null };
    required?: true;
  };
  /**
   * Why the install record's package cannot be read (bytes missing or corrupt, over the current
   * size limit; status failed); permissions
   * are then empty.
   */
  error?: string;
  /**
   * The extension's dedicated login (`extension_db_logins`); null while it has no row yet. Only `desired: active` with `state:
   * ready` passes the start gate; otherwise the replicas report `reason: db_login` with the cause
   * in `detail` (`failed: isolated_auth` included). Never a login name or a password.
   */
  dbLogin?: {
    desired: "active" | "disabled" | "purged";
    state: "pending" | "ready" | "disabled" | "failed";
    /** The cause of `failed` (a provisioner code, `purge_unconfirmed`) or `purge_settling`. */
    errorCode: string | null;
    /** Bumped by every desired-state change and every retry. */
    generation: number;
    provisionedAt: string | null;
  } | null;
}

/** Input of `deriveExtensionStatus`. */
export interface StatusInput {
  source: ExtensionSource;
  /** Desired package and state of the install record; null for config-declared extensions. */
  desired: { sha256: string; state: "enabled" | "disabled" } | null;
  /** Permission set is not covered by the approved snapshot (F-N: independent of desired state). */
  pendingApproval: boolean;
  configValid: boolean;
  /** `migrated_sha` of the install record. */
  migratedSha: string | null;
  /** Counted replica rows (already filtered by heartbeat by the caller). */
  replicas: { state: string; reason: string | null; sha256: string | null }[];
}

/** One item of `PackageReview.warnings`. */
export interface PackageWarning {
  /**
   * `dynamic_sql`: `DO` block whose interior statements are not statically checked;
   * `foreign_schema`: writes outside the plugin's own schema, changes permissions/roles,
   * creates functions/triggers, or controls transactions (`isForeignSchemaSql`).
   */
  kind: "destructive_migration" | "dynamic_sql" | "foreign_schema";
  sensitive: true;
  /** Migration filename (under `capybara.migrations`). */
  file: string;
  line: number;
  /** Statement compressed onto one line with string literals stripped. */
  statement: string;
}

export interface ExtensionOrgCounts {
  name: string;
  enabledOrgs: number;
  orgsNeedingConfig?: number;
}
