import { apiFetch } from "./api";
import type { SuggestedAppearance } from "./appearance";
import type { ClientBuildSummary, LocalizedName, PluginScope } from "./catalog";
import type { ConfigIssue, JsonSchema } from "./json-schema";

/**
 * Sensitive reason codes (kernel `SensitiveReason`): the UI translates them by code
 * (`extensions.review.reason.<code>`); only the kernel decides what is sensitive.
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
  | "push_provider"
  | "device_access"
  | "device_loopback_ports"
  | "device_site_access"
  | "device_host_service"
  | "raw_egress"
  | "device_engine"
  | "private_endpoint"
  | "people_field"
  | "personal_credential"
  | "silent_tool"
  | "context"
  | "migration_warnings";

/** 权限清单的一项（内核 `PermissionItem`）：逐项的敏感标记与原因码。 */
export interface PermissionItem {
  value: string;
  sensitive: boolean;
  reason?: SensitiveReason;
  /** The declared purpose, as plain text. */
  purpose?: { zh: string; en: string };
  /** Whether the reviewed revision has the permission. */
  granted?: boolean;
  /** On the identity exchange entry: the conditions that narrow a verified email. */
  emailVerifiedRequireAny?: ({ claimPresent: string } | { emailDomain: string[] })[];
  /**
   * On a route entry: its access and what the kernel enforces besides it (shown in the review,
   * never part of the permission key).
   */
  route?: {
    access: string;
    surfaces?: string[];
    response?: "stream" | "websocket";
    headers?: string[];
    limits?: Partial<Record<RouteLimit, number>>;
    /** Its response mode differs from the approved revision's (`from`). */
    responseChanged?: { from: string };
  };
}

/** The declared limits of a route, in display order. */
export const ROUTE_LIMITS = [
  "requestBytes",
  "responseBytes",
  "perMinute",
  "concurrent",
  "streamSeconds",
  "messageBytes",
  "messagesPerSecond",
] as const;
export type RouteLimit = (typeof ROUTE_LIMITS)[number];

/** 权限清单的一组（内核 `PermissionGroup`）：`sensitive` 为需要特别留意的类别，`entries` 与 `items` 一一对应。 */
export interface PermissionGroup {
  category: string;
  sensitive: boolean;
  items: string[];
  entries: PermissionItem[];
}

/** Why an extension cannot run on the platform (kernel `ExtensionUnavailableReason`). */
export type ExtensionUnavailableReason =
  | "not_deployed"
  | "needs_deployment_config"
  | "pending_approval"
  | "pending_migration"
  | "loading"
  | "dependency"
  | "conflict"
  | "failed"
  | "isolation_unavailable"
  | "deployment_disabled";

/** One extension from the org's view (kernel `OrgExtensionView`). */
export interface OrgExtension {
  plugin: string;
  /** The extension's display name; null when it has none (show the id). */
  displayName?: LocalizedName | null;
  /**
   * The URL of its plugin's icon (a kernel catalog icon route for this viewer's scope); null when
   * the plugin has none or the viewer may not see it: draw the initial.
   */
  icon?: string | null;
  version: string;
  enabled: boolean;
  configurable: boolean;
  permissions: PermissionGroup[];
  /** Reviewed defaults of the active extension tools, visible to org admins. */
  toolDefaults?: Record<string, "allow" | "ask">;
  /**
   * Org admins only: the plugin's suggested appearance (client extensions spec §6.5), null without
   * one; members never get it (they cannot apply it).
   */
  suggestedAppearance?: SuggestedAppearance | null;
  /**
   * Org admins only: the running package's client build (null without one), for the permission
   * review's 客户端代码 group.
   */
  client?: ClientBuildSummary | null;
  /** false：此插件在部署上当前不可用（如被停用；组织页显示「不可用」，启用设置保留、不能修改）。 */
  available?: boolean;
  /**
   * Only when unavailable: why it cannot run on the platform (kernel `OrgExtensionView.reason`),
   * e.g. `needs_deployment_config`.
   */
  reason?: ExtensionUnavailableReason;
  /**
   * A required bootstrap plugin (kernel `OrgExtensionView.required`): enabled in every org and
   * cannot be disabled (the kernel answers 409 `extension.required`); its org config can still be set.
   */
  required?: boolean;
  /** The catalog plugin the extension ships in and its scope (builtin counts as `all`); null without one. */
  catalogItem?: { itemId: string; scope: PluginScope } | null;
  /** The org admin can switch it: never for a required one or a builtin plugin's. */
  switchable?: boolean;
  /** Effective intent of the plugin whose switch this extension follows. */
  pluginUsable?: boolean | null;
  /**
   * The catalog item whose detail owns the extension's tab on the Plugins surface (kernel
   * `canonicalItemId`): its one live source item the org can see; null without one (declared in
   * the startup configuration) or with several.
   */
  canonicalItemId?: string | null;
  /** The live source items of the extension the org can see (kernel `sourceItemIds`). */
  sourceItemIds?: string[];
  /**
   * The extension points it provides (`web-search@1`, names only), for every role: members get no
   * permissions but this.
   */
  provides: string[];
  /**
   * The two-level deployment config in this org (spec A §5.3): the org `following` the platform, a
   * `copy` of the overridable fields, or `none` (no overridable field). Admins only.
   */
  overrideState?: "following" | "copy" | "none";
  /**
   * The org must configure the extension before it works here (the effective config is not valid,
   * or a required org-only field is missing), as the kernel decides.
   */
  needsConfig: boolean;
}

/** One field of an org's two-level config (kernel `OrgOverrideField`). */
export interface OrgOverrideField {
  path: string;
  secret: boolean;
  /** The platform's value (non-secret) or only whether it is set (secret). */
  platform: { value?: unknown; set?: boolean };
  /** With a copy, on an overridable field: the copy's value, or whether its secret is set. */
  org?: { value?: unknown; set?: boolean };
  /** With a copy, on an overridable non-secret field: the copy's value differs from the platform's. */
  differs?: boolean;
}

/**
 * `GET / PUT / DELETE …/extensions/:name/overrides` (kernel `OrgOverrideView`): hidden fields never
 * appear, secrets give only whether they are set. `schema` is the form's JSON Schema when the
 * kernel sends one; without it the form is drawn from the fields.
 */
export interface OrgOverrideView {
  state: "following" | "copy";
  createdAt?: string;
  fields: OrgOverrideField[];
  valid: boolean;
  issues: ConfigIssue[];
  schema?: JsonSchema | null;
}

/**
 * The permission groups the 扩展 page sorts by capability: `provides` from its own field (members
 * have it too), the rest (agent tools, UI views) from the permission list when the viewer has it.
 */
export function capabilityGroups(e: OrgExtension): PermissionGroup[] {
  const rest = e.permissions.filter((g) => g.category !== "provides");
  const points = e.provides;
  if (points.length === 0) return rest;
  return [
    {
      category: "provides",
      sensitive: false,
      items: points,
      entries: points.map((value) => ({ value, sensitive: false })),
    },
    ...rest,
  ];
}

export interface PutOrgExtensionInput {
  enabled?: boolean;
  force?: boolean;
}

/** The kernel's management list rule for Extensions and Model services. */
export const listedInOrg = (e: Pick<OrgExtension, "pluginUsable" | "enabled">): boolean =>
  e.pluginUsable !== false || e.enabled;

const base = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}/extensions`;

/** Fields excluded from the member projection (kernel `OrgExtensionMemberItem`). */
type AdminOnlyField =
  | "permissions"
  | "toolDefaults"
  | "suggestedAppearance"
  | "client"
  | "reason"
  | "overrideState";

export const listOrgExtensions = (orgId: string) =>
  apiFetch<{
    extensions: (Omit<OrgExtension, AdminOnlyField> &
      Partial<Pick<OrgExtension, AdminOnlyField>>)[];
  }>(base(orgId)).then((r) => ({
    // A member's list omits permissions: fill the admin shape's empty
    extensions: r.extensions.map((e) => ({
      ...e,
      permissions: e.permissions ?? [],
    })),
  }));

export const putOrgExtension = (orgId: string, plugin: string, input: PutOrgExtensionInput) =>
  apiFetch<{ extension: OrgExtension }>(`${base(orgId)}/${encodeURIComponent(plugin)}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });

const overridesPath = (orgId: string, plugin: string) =>
  `${base(orgId)}/${encodeURIComponent(plugin)}/overrides`;

/** The org's two-level config of an extension (org admins). */
export const getOrgOverrides = (orgId: string, plugin: string) =>
  apiFetch<OrgOverrideView>(overridesPath(orgId, plugin));

/** Saves overridable fields (`null` clears; secrets are plain values); the first save makes the copy. */
export const putOrgOverrides = (orgId: string, plugin: string, values: Record<string, unknown>) =>
  apiFetch<OrgOverrideView>(overridesPath(orgId, plugin), {
    method: "PUT",
    body: JSON.stringify({ values }),
  });

/** Drops the copy (its secrets too): the org follows the platform again. */
export const resetOrgOverrides = (orgId: string, plugin: string) =>
  apiFetch<OrgOverrideView>(overridesPath(orgId, plugin), { method: "DELETE" });

/** Takes the platform's current values of these non-secret fields into the copy. */
export const takeOrgOverrides = (orgId: string, plugin: string, paths: string[]) =>
  apiFetch<OrgOverrideView>(`${overridesPath(orgId, plugin)}/take`, {
    method: "POST",
    body: JSON.stringify({ paths }),
  });

/** 立即同步通讯录（202，后台任务）。 */
export const syncDirectory = (orgId: string, plugin: string) =>
  apiFetch<{ jobId: string }>(`${base(orgId)}/${encodeURIComponent(plugin)}/directory/sync`, {
    method: "POST",
  });

/** Whether the extension provides an extension point (by the manifest's `provides` name, ignoring the major version). */
export function provides(p: OrgExtension, extensionPoint: string): boolean {
  return p.provides.some((i) => i.split("@")[0] === extensionPoint);
}

/**
 * One extension point whose provider the org chooses (kernel `OrgPointDefaultView`, web tools
 * spec §6): the extensions that could serve the org now, the stored default (also when it is not
 * a candidate now) and the provider a call would use now (null: none, or several and no default).
 */
export interface ExtensionPointDefault {
  point: string;
  candidates: string[];
  default: string | null;
  effective: string | null;
  effectiveSource: "org_default" | "platform_default" | "sole_candidate" | null;
}

const pointsBase = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}/extension-points`;

/** The org's `org-default` extension points (`org.extensions.manage`). */
export const listExtensionPointDefaults = (orgId: string) =>
  apiFetch<{ points: ExtensionPointDefault[] }>(pointsBase(orgId));

/** Stores the org's default provider of a point (204). */
export const putExtensionPointDefault = (orgId: string, point: string, extension: string) =>
  apiFetch<void>(`${pointsBase(orgId)}/${encodeURIComponent(point)}/default`, {
    method: "PUT",
    body: JSON.stringify({ extension }),
  });

/** One tool of an extension enabled in the org (kernel `ExtensionToolOffer`). Display only. */
export interface ExtensionToolOffer {
  /** The registered name: the `name` of a `{kind:"plugin"}` reference. */
  name: string;
  /** The model-visible key `plugin__<plugin>__<name>`, also the `toolPolicies` key. */
  key: string;
  title: string | null;
  /** The first line of the tool's (English) description. */
  description: string;
  annotations: Record<string, boolean>;
  /** The org turned this tool off: still listed, shown as off. */
  switchedOff: boolean;
}

/** An extension enabled in the org with the tools it registered (kernel `ExtensionToolsOffer`). */
export interface ExtensionToolsOffer {
  plugin: string;
  displayName: LocalizedName;
  tools: ExtensionToolOffer[];
}

/** The tools of the extensions enabled in the org (`agents.use`), grouped by extension. */
export async function listExtensionTools(
  orgId: string,
): Promise<{ extensions: ExtensionToolsOffer[] }> {
  const { extensions } = await apiFetch<{ extensions: ExtensionToolsOffer[] }>(
    `/api/v1/orgs/${encodeURIComponent(orgId)}/tools/extensions`,
  );
  return {
    extensions: extensions.map(({ plugin, displayName, tools }) => ({
      plugin,
      displayName,
      // The picker does not use the replica-local default, which can change after lease confirmation.
      tools: tools.map(({ name, key, title, description, annotations, switchedOff }) => ({
        name,
        key,
        title,
        description,
        annotations,
        switchedOff,
      })),
    })),
  };
}

/** Whether each `org-default` point has a provider for the org now (`agents.use`; no names). */
export const listAvailableExtensionPoints = (orgId: string) =>
  apiFetch<{ points: { point: string; available: boolean }[] }>(`${pointsBase(orgId)}/available`);
