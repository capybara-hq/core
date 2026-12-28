import { apiFetch } from "./api";
import type { LocalizedName, PluginScope } from "./catalog";
import { sortExtensions } from "./extension-capabilities";
import { extensionLabel, labelLocale } from "./extension-label";
import type { PermissionGroup, PermissionItem } from "./extensions";
import type { ConfigIssue, JsonSchema } from "./json-schema";
import type {
  ExtensionPermissionApproval,
  ExtensionPermissionApprovalResult,
  ExtensionPermissionRestore,
  ExtensionPermissionReview,
  TargetApprovalScope,
} from "./permission-review";
import { scopeReviewSearch } from "./permission-review";

/**
 * Deployment-level extension management (`/api/v1/admin/extensions/*`, kernel
 * `admin/extensions.controller.ts`, super admins): list and detail, upload / npm import
 * (returns the review), install / approve / enable / disable / uninstall, deployment config.
 * Writes only set the desired state and return; replicas converge afterwards (the returned status
 * may be `converging`).
 */

/** Deployment-level extension status (kernel `DeploymentExtensionStatus`). */
export const EXTENSION_STATUSES = [
  "enabled",
  "disabled",
  "pending_approval",
  "pending_config",
  "pending_migration",
  "converging",
  "degraded",
  "failed",
  "dependency",
  "conflict",
  "bootstrap_pin_moved",
] as const;
export type ExtensionStatus = (typeof EXTENSION_STATUSES)[number];

/**
 * Where the kernel loads an extension from: the startup config `extensions` list, or an install
 * record (kernel `ExtensionSource`).
 */
export type ExtensionLoadSource = "config" | "install";

/** Where an install record's package came from (kernel `AdminExtensionView.installSource`). */
export type InstallSource = "npm" | "file" | "catalog" | "bootstrap";

/**
 * The source the console shows and filters by: bootstrap (installed by the deployment's bootstrap
 * step from the plugins the core image carries), the startup config, or installed (admin console,
 * CLI, catalog).
 */
export const EXTENSION_SOURCES = ["bootstrap", "config", "install"] as const;
export type ExtensionSource = (typeof EXTENSION_SOURCES)[number];

/** {@link ExtensionSource} of an extension. */
export const displaySource = (
  p: Pick<AdminExtension, "source" | "installSource">,
): ExtensionSource =>
  p.source === "install" && p.installSource === "bootstrap" ? "bootstrap" : p.source;

export interface ExtensionReplica {
  replicaId: string;
  version: string;
  /** `loaded` / `failed` / `unloaded` / `pending`。 */
  state: string;
  /** 原因码（内核给的，如 `setup_failed`、`approval`）；界面按 `detail.replicaReason.<码>` 翻译。 */
  reason: string | null;
  detail: string | null;
  /** 这一行的版本没加载成、该副本仍在用的旧版本（新版失败 / 待批准时旧版照常）；否则 null。 */
  servingVersion?: string | null;
  heartbeatAt: string;
}

/** An extension's client build (kernel `AdminExtensionView.client`). */
export interface AdminExtensionClient {
  build: string;
  files: { path: string; bytes: number }[];
  apiVersion: number;
}

/** One stored error report of a client build (kernel `AdminExtensionView.clientReports`). */
export interface ClientReportRow {
  /** null: reported from an admin page. */
  orgId: string | null;
  contribution: string | null;
  kind: "load" | "render" | "event" | "api" | "budget";
  count: number;
  firstAt: string;
  lastAt: string;
  lastMessage: string;
}

/** One row of the admin extension list (kernel `AdminExtensionView`). */
export interface AdminExtension {
  name: string;
  /** The extension's display name; null when it has none (show the id). */
  displayName?: LocalizedName | null;
  /** The URL of its plugin's icon (an admin catalog icon route); null without one: the initial. */
  icon?: string | null;
  version: string;
  source: ExtensionLoadSource;
  /** An install record's package source; null for a config-declared extension. */
  installSource: InstallSource | null;
  /**
   * A required bootstrap plugin: enabled in every organization, cannot be disabled or uninstalled
   * (a super admin may upgrade it).
   */
  required: boolean;
  /** Who the plugin shipping the extension is offered to (`all` for builtin); null without a catalog item. */
  scope?: PluginScope | null;
  /** Orgs it is on in. */
  enabledOrgs?: number;
  /** Shipped with the deployment (a required bootstrap plugin). */
  builtin?: boolean;
  /**
   * The catalog item whose detail owns the extension's tab (kernel `canonicalItemId`): its one live
   * source item; null without one or with several.
   */
  canonicalItemId?: string | null;
  /** Every live source item of the extension (kernel `sourceItemIds`). */
  sourceItemIds?: string[];
  sha256: string | null;
  status: ExtensionStatus;
  desired: { version: string; sha256: string; state: "enabled" | "disabled" } | null;
  replicas: ExtensionReplica[];
  serving: "serving" | "none" | "unknown";
  permissions: PermissionGroup[];
  /** Reviewed tool defaults for the installed revision when it is loaded on this replica. */
  toolDefaults?: Record<string, "allow" | "ask">;
  added: string[];
  /** `added` 逐项的敏感标记与原因码（内核判定）。 */
  addedItems: PermissionItem[];
  removed: string[];
  reviewHash: string;
  sensitive: boolean;
  /** 安装记录包里迁移 SQL 的审阅警告（批准前同样要确认）。 */
  warnings: PackageWarning[];
  /** The extension points the manifest provides, in declared order (`channel@1`); empty when unreadable. */
  provides: string[];
  configurable: boolean;
  configValid: boolean;
  /**
   * Orgs with the extension on whose effective config is not valid because the platform left an
   * overridable field empty (spec A §5.4a); absent when none.
   */
  orgsNeedingConfig?: number;
  removable: boolean;
  /** 包读不到时的说明（此时 status 为 failed、权限为空）。 */
  error?: string;
  /**
   * UI contributions the loaded instance left out at load (UI slots spec §3.2): a slot the catalog
   * does not know, or not at that version. `[]` when the extension is not loaded.
   */
  uiDropped: { id: string; ref: string; reason: "unknown-slot" | "unsupported-version" }[];
  /**
   * The client build of the package the install record names (client extensions spec §9.1, §10.4):
   * the build id (the package sha256), every file by its path inside `dist/client/` with its size,
   * and the client API version; null without client code (or not installed). Absent from a kernel
   * before client extensions.
   */
  client?: AdminExtensionClient | null;
  /** The current build's error reports, newest first (at most 50). */
  clientReports?: ClientReportRow[];
  /**
   * Only with status `conflict`: the single-provider extension point (`object-store@1`) and the other
   * extensions providing it; disabling them loads this one, no restart.
   */
  conflict?: {
    extensionPoint: string;
    providers: { name: string; displayName: LocalizedName | null }[];
    /** The provider elected for the point (the first of `providers`) is not loaded: none runs. */
    unprovided?: true;
  };
  /**
   * Only on a disabled install: another enabled extension provides a single-provider extension
   * point this one provides, so the kernel refuses to enable it (409
   * `extension.single_provider_enabled`, same details) until that one is disabled.
   */
  enableBlocked?: SingleProviderBlock;
  /**
   * The extension's dedicated database login (kernel `AdminExtensionView.dbLogin`); null while it
   * has none yet.
   */
  dbLogin?: ExtensionDbLogin | null;
}

/**
 * An extension's dedicated database login (kernel `extension_db_logins`).
 * The extension starts only while it is desired `active` and `ready`.
 */
export interface ExtensionDbLogin {
  desired: "active" | "disabled" | "purged";
  state: "pending" | "ready" | "disabled" | "failed";
  /** The cause of `failed` (a provisioner code, `isolated_auth`, `purge_unconfirmed`) or `purge_settling`. */
  errorCode: string | null;
  generation: number;
  provisionedAt: string | null;
}

/** An uninstalled extension whose data the deployment keeps (kernel `DataKeptExtension`). */
export interface DataKeptExtension {
  name: string;
  dbLogin: ExtensionDbLogin;
}

/** What stands in the way of "uninstall and delete data" (kernel `ExtensionDeleteDataBlocker`). */
export type DeleteDataBlocker =
  | { reason: "declared" }
  | { reason: "required" }
  | {
      reason: "catalog";
      itemId: string;
      name: string;
      displayName: LocalizedName | null;
      owner: { kind: "platform" } | { kind: "org"; orgId: string; name: string | null };
      builtin: boolean;
    };

/** What the confirmation shows before anything is sent (kernel `DeleteDataPreflight`). */
export interface DeleteDataPreflight {
  blockers: DeleteDataBlocker[];
  installed: boolean;
  enabled: boolean;
}

/**
 * The single-provider point and the enabled extension providing it; `required`: a required plugin
 * of the deployment, which cannot be disabled, so it cannot be replaced.
 */
export interface SingleProviderBlock {
  extensionPoint: string;
  enabled: { name: string; displayName: LocalizedName | null };
  required?: true;
}

/** The kernel's single-provider refusal codes (another provider enabled / a required one). */
export const SINGLE_PROVIDER_CODES: readonly string[] = [
  "extension.single_provider_enabled",
  "extension.single_provider_required",
];

/** The block of a single-provider refusal (its first detail), if well formed. */
export function singleProviderBlockOf(details: unknown[]): SingleProviderBlock | undefined {
  const d = details[0] as Partial<SingleProviderBlock> | undefined;
  return typeof d?.extensionPoint === "string" && typeof d.enabled?.name === "string"
    ? {
        extensionPoint: d.extensionPoint,
        enabled: { name: d.enabled.name, displayName: d.enabled.displayName ?? null },
        ...(d.required === true && { required: true as const }),
      }
    : undefined;
}

/** A plugin's extension installed but left disabled by an update (kernel `SingleProviderNote`). */
export interface SingleProviderNote {
  code: string;
  message: string;
  singleProvider: SingleProviderBlock;
}

/** 迁移 SQL 的审阅警告（敏感，不拒绝）。 */
export interface PackageWarning {
  kind: "destructive_migration" | "dynamic_sql" | "foreign_schema";
  sensitive: true;
  file: string;
  line: number;
  statement: string;
}

/** 部署级配置的一个字段（内核 `DeploymentConfigField`）。 */
export interface DeploymentConfigField {
  path: string;
  secret: boolean;
  hot: boolean;
  source: "env" | "file" | "nacos" | "db" | "default" | "unset";
  readonly: boolean;
  value?: unknown;
  set?: boolean;
  /**
   * Only on a secret record some `x-ui.secrets[].path` names: the record's keys that are set (item
   * names, never values); saved per key through `secretEntries`.
   */
  keys?: string[];
  /**
   * What orgs may do with the field: `override` = overridable (an org may save its own copy),
   * `platform` = platform-only (orgs neither see nor change it).
   */
  level: "platform" | "override";
}

/** One operation on a secret record drawn per item (kernel `SecretEntry`). */
export interface SecretEntry {
  path: string;
  key: string;
  /** A string sets the key, `null` removes it. */
  value?: string | null;
  /** Moves the value at this key to `key` first. */
  renameFrom?: string;
}

/** `GET / PUT /admin/extensions/:name/config` (kernel `DeploymentConfigView`). */
export interface DeploymentConfigView {
  plugin: string;
  /** The plugin's display name; null when it has none. */
  displayName?: LocalizedName | null;
  version: string;
  configurable: boolean;
  fields: DeploymentConfigField[];
  schema: JsonSchema | null;
  valid: boolean;
  /** false：本副本没加载这个插件，`valid` 不是校验结果（加载时才校验）。 */
  validated: boolean;
  issues: ConfigIssue[];
  /** The required overridable fields the platform left empty: each org must configure them itself. */
  orgMustConfigure?: string[];
}

/** One org copy of the overridable config (kernel `OrgOverrideSummary`). */
export interface OrgOverrideSummary {
  orgId: string;
  orgName: string;
  createdAt: string;
  /** The overridable non-secret fields whose copy value differs from the platform's. */
  differing: string[];
  secrets: { path: string; set: boolean }[];
}

const base = "/api/v1/admin/extensions";
const one = (name: string) => `${base}/${encodeURIComponent(name)}`;
const post = (body?: unknown): RequestInit => ({
  method: "POST",
  ...(body !== undefined && { body: JSON.stringify(body) }),
});

/** A single extension (polled while the detail page converges); 409 `extension.package_unavailable` when the package cannot be read. */
export const getAdminExtension = (name: string) => apiFetch<AdminExtension>(one(name));

/**
 * Every extension; `drainSeconds`: how long in-flight tool calls drain on a disable or upgrade;
 * `dataKept`: uninstalled extensions whose data is kept.
 */
export const listAdminExtensions = () =>
  apiFetch<{
    extensions: AdminExtension[];
    drainSeconds: number;
    bootstrapRefusals: {
      name: string;
      version: string;
      action: "refused";
      leftDisabled: {
        code: "incompatible_extension_point";
        offered: string;
        accepted: string;
        message: string;
      };
    }[];
    dataKept?: DataKeptExtension[];
  }>(base);

const adminExtensionNeedsAttention = (p: AdminExtension): boolean =>
  p.status !== "enabled" && p.status !== "disabled";

export function sortedAdminExtensions(all: AdminExtension[], locale: string): AdminExtension[] {
  const rank = (p: AdminExtension) => {
    if (adminExtensionNeedsAttention(p)) return 0;
    return p.status === "enabled" ? 1 : 2;
  };
  return sortExtensions(all, rank, (p) => extensionLabel(p, labelLocale(locale)), locale);
}

export const extensionOrgCounts = (names: string[], signal: AbortSignal) =>
  apiFetch<{ counts: { name: string; enabledOrgs: number; orgsNeedingConfig?: number }[] }>(
    `${base}/counts/orgs?names=${encodeURIComponent(names.join(","))}`,
    { signal },
  );

const extensionPermissions = (name: string) =>
  `/api/v1/admin/extension-permissions/${encodeURIComponent(name)}`;

export const getExtensionPermissionReview = (name: string, scope?: TargetApprovalScope) =>
  apiFetch<ExtensionPermissionReview>(
    `${extensionPermissions(name)}/review${scopeReviewSearch(scope)}`,
  );

export const approveExtension = (name: string, body: ExtensionPermissionApproval) =>
  apiFetch<ExtensionPermissionApprovalResult>(`${extensionPermissions(name)}/approve`, post(body));

export const restoreExtensionPermissions = (name: string, body: ExtensionPermissionRestore) =>
  apiFetch<{ restored: string[] }>(`${extensionPermissions(name)}/restore`, post(body));

export const enableExtension = (name: string) =>
  apiFetch<AdminExtension>(`${one(name)}/enable`, post());
export const disableExtension = (name: string) =>
  apiFetch<AdminExtension>(`${one(name)}/disable`, post());
export const uninstallExtension = (name: string) => apiFetch<void>(one(name), { method: "DELETE" });
/** Retries the extension's database login reconcile. */
export const retryExtensionDbLogin = (name: string) =>
  apiFetch<{ generation: number }>(`${one(name)}/db-login/retry`, post());
/**
 * "Uninstall and delete data" (a human session only), confirmed with the
 * extension's name: turns the extension off, uninstalls it and confirms the data purge.
 */
export const deleteExtensionData = (name: string) =>
  apiFetch<{ generation: number }>(`${one(name)}/delete-data`, post({ confirm: name }));
/** What "uninstall and delete data" would do and what blocks it (read only). */
export const getDeleteDataPreflight = (name: string) =>
  apiFetch<DeleteDataPreflight>(`${one(name)}/delete-data`);

export const getExtensionConfig = (name: string) =>
  apiFetch<DeploymentConfigView>(`${one(name)}/config`);

/** One extension's channel connections across orgs (kernel `ChannelConnectionSummary`). */
export interface ChannelConnectionSummary {
  /** Live connections. */
  connections: number;
  /** Orgs holding at least one. */
  orgs: number;
  /** Connections not switched off whose last connect or delivery failed (at most 20). */
  failing: {
    orgId: string;
    orgName: string;
    connectionId: string;
    name: string;
    lastError: string | null;
  }[];
}

/** The extension's channel connections across orgs (super admins; never a connection's config). */
export const getChannelSummary = (name: string) =>
  apiFetch<ChannelConnectionSummary>(`${one(name)}/channel-connections/summary`);

/** The orgs holding a copy of the extension's overridable config (read only). */
export const listExtensionOrgOverrides = (name: string) =>
  apiFetch<{ overrides: OrgOverrideSummary[] }>(`${one(name)}/org-overrides`);

/**
 * 保存部署级配置：键为字段点路径，`null` 清除，没给的字段不变；`secretEntries` 改带提示的密钥 record 的单个键。
 */
export const putExtensionConfig = (
  name: string,
  values: Record<string, unknown>,
  secretEntries: SecretEntry[] = [],
) =>
  apiFetch<DeploymentConfigView>(`${one(name)}/config`, {
    method: "PUT",
    body: JSON.stringify({ values, ...(secretEntries.length > 0 && { secretEntries }) }),
  });

/**
 * Clears the deployment config saved in the admin console (values and secrets); the startup
 * config's fields stay. Answers the config as it is now.
 */
export const clearExtensionConfig = (name: string) =>
  apiFetch<DeploymentConfigView>(`${one(name)}/config`, { method: "DELETE" });

/**
 * Whether the replicas agree: at least one reported, and every one has the same version and state
 * with none failed (`consistent`); `inSync` counts the ones that agree (the 副本 column reads
 * 「一致 2/2」, 「不一致 1/2」); `failed` lists the failed replicas.
 */
export function replicaSummary(p: Pick<AdminExtension, "replicas">): {
  total: number;
  /** Replicas that agree: not failed, same version and state as the first one that is not. */
  inSync: number;
  consistent: boolean;
  failed: ExtensionReplica[];
} {
  const failed = p.replicas.filter((r) => r.state === "failed");
  const first = p.replicas.find((r) => r.state !== "failed");
  const inSync =
    first === undefined
      ? 0
      : p.replicas.filter(
          (r) => r.state !== "failed" && r.version === first.version && r.state === first.state,
        ).length;
  const total = p.replicas.length;
  return { total, inSync, consistent: total > 0 && inSync === total, failed };
}

/** 审阅结果是否含敏感项（敏感分组或迁移警告）：确认安装 / 批准前须勾选「我已了解敏感项」。 */
export const reviewSensitive = (r: {
  permissions: PermissionGroup[];
  warnings: PackageWarning[];
}): boolean => r.permissions.some((g) => g.sensitive) || r.warnings.length > 0;

export interface E2bTemplateStatus {
  state:
    | "not_built"
    | "manual"
    | "building"
    | "ready"
    | "outdated"
    | "failed"
    | "awaiting_apply"
    | "unavailable";
  unavailable: "not_installed" | "not_approved" | "missing_config" | "startup_config" | null;
  alias: string | null;
  release: string | null;
  currentRelease: string;
  latest: null | {
    id: string;
    alias: string;
    release: string;
    phase: "requested" | "submitted" | "building" | "ready" | "applied" | "failed";
    failure:
      | "alias_taken"
      | "alias_mismatch"
      | "concurrent_build"
      | "build_failed"
      | "timeout"
      | "config_changed"
      | "endpoint_refused"
      | "provider_error"
      | null;
    createdAt: string;
    updatedAt: string;
  };
}
const templatePath = "/api/v1/admin/extensions/device-e2b/template";
export const getE2bTemplate = () => apiFetch<E2bTemplateStatus>(templatePath);
export const buildE2bTemplate = (applyId: string | null) =>
  apiFetch<E2bTemplateStatus>(
    applyId === null
      ? `${templatePath}/builds`
      : `${templatePath}/builds/${encodeURIComponent(applyId)}/apply`,
    { method: "POST", body: JSON.stringify({}) },
  );
