import type { Owner } from "../components";
import type { ExtensionUnavailableReason } from "../extensions";
import type {
  CatalogItem,
  LocalizedName,
  OrgPluginState,
  PluginScope,
  ThemePreview,
} from "./types";

/** A catalog item from the org's view (kernel `OrgCatalogItem`). */
export interface OrgCatalogItem
  extends Omit<
    CatalogItem,
    | "installs"
    | "marketplaceId"
    | "latestMarketplaceVersion"
    | "newerInMarketplace"
    | "scopeOrgs"
    | "offCount"
    | "enabledOrgs"
    | "pending"
    | "shownToOthers"
  > {
  /** Who the plugin is offered to (`all` for a builtin plugin). */
  scope: PluginScope;
  /** Shipped with the deployment: on in every org, never switchable. */
  builtin: boolean;
  /** The effective state in this org. */
  state: OrgPluginState;
  /**
   * Only when `unavailable`: why (kernel `OrgCatalogItem.reason`): `plugin_disabled` (the super
   * admin disabled it), or its extension's reason.
   */
  reason?: "plugin_disabled" | ExtensionUnavailableReason;
  /** The org admin may switch it (never for builtin items; `all` items are on unless switched off). */
  switchable: boolean;
  /** The plugin's extension (or a template's connector extension) is not on the deployment. */
  notDeployed: boolean;
  /** This org's live plugin install of the item; `upgradeAvailable` the version it can move to now. */
  setup?: "pending" | "install_failed";
  installed: { pluginInstallId: string; version: string; upgradeAvailable: string | null } | null;
  request: { id: string; kind: "access" | "enable"; createdAt: string } | null;
}

/** A connector template in an item's detail (kernel `OrgCatalogTemplate`). */
export interface OrgCatalogTemplate {
  id: string;
  displayName: LocalizedName | null;
  /** The English or only text ("" without one); show it with `descriptionOf`. */
  description: string;
  /** The Chinese text of a `{ zh, en }` description; null: `description` serves both languages. */
  descriptionZh?: string | null;
  plugin: string;
  connector: string;
  endpoint: Record<string, unknown>;
  editableEndpoint: string[];
  editableEndpointTitles?: Record<string, string>;
  auth: Record<string, unknown>;
  ownership: "org" | "personal" | null;
  /** The template starts switched off in every org: enabling the plugin creates no connector. */
  defaultOff: boolean;
  /**
   * The template is on in this org now (a default-off one an admin switched on): enabling the
   * plugin creates its connector too.
   */
  on?: boolean;
  /**
   * The org already has a live connector made from this template (a switch-off kept it because an
   * agent uses it): enabling the plugin takes it back.
   */
  connected: boolean;
  /**
   * The template's setup guide in the item's latest version (setup guides v2 spec §9.3): shown
   * above a template's input. Null without one (absent for other kinds).
   */
  guide?: { itemId: string; guideId: string } | null;
  /**
   * The template's icon (its own, else its plugin's; a kernel icon route), null without one
   * (absent for other kinds).
   */
  icon?: string | null;
}

/**
 * Whether enabling the plugin switches the template on (and creates or keeps its connector): on by
 * default, or a default-off one an admin already switched on in this org.
 */
export const chosenByDefault = (c: OrgCatalogTemplate): boolean => !c.defaultOff || c.on === true;

/** A connector reference or described need for the org's plugin review. */
export type OrgCatalogAgentConnectorNeed = { template: string } | { label: string; host?: string };

/** Org admin projection of the active grant, from the draft shared permission schemas. */
export interface FullAccessDisclosure {
  approvedRevision: { version: string };
  realms: ("server" | "browser" | "device")[];
  reasons: (
    | "host_no_isolation"
    | "provider_contract"
    | "client_code"
    | "device_host"
    | "declared"
  )[];
  approverAuthority: "super_admin" | "operator" | "auto";
  approvedAt: string;
}

/** `GET /orgs/:orgId/catalog/:itemId` (kernel `OrgCatalogDetail`, latest version). */
export interface OrgCatalogDetail {
  item: OrgCatalogItem;
  /** Null for members and other orgs. Older responses omit the projection. */
  fullAccessDisclosure?: FullAccessDisclosure | null;
  hasIcon: boolean;
  /** The plugin's extension (its name), null without one. */
  extension: string | null;
  templates: OrgCatalogTemplate[];
  dependencies: { name: string; range: string }[];
  /** The skill directories. */
  skills: string[];
  /** The agent template files (`agents/<name>.md`). */
  agents: string[];
  /** Display details for agent templates with connector references, keyed by their paths in `agents`. */
  agentConnectorNeeds?: Record<string, OrgCatalogAgentConnectorNeed[]>;
}

/** `plugin` is a dependency install (ref = its plugin install id); kernel `ComponentKind`. */
export type ComponentKind =
  | "extension"
  | "connector"
  | "skill"
  | "plugin"
  | "agent_template"
  | "theme";

export const KEPT_REASONS = [
  "pre_existing",
  "used_by_agents",
  "used_by_other_install",
  "used_by_connectors",
  "used_by_plugins",
  "wanted_by_scope",
  "disabled_with_plugin",
] as const;
export type KeptReason = (typeof KEPT_REASONS)[number];

/** What switching a plugin off in an org takes away (kernel `UninstallPreview`). */
export interface UninstallPreview {
  installId: string | null;
  name: string;
  version: string | null;
  components: { kind: ComponentKind; ref: string; created: boolean }[];
  kept: { kind: ComponentKind; ref: string; reason: KeptReason }[];
  agents: { id: string; name: string; uses: { kind: ComponentKind; ref: string }[] }[];
  /** The plugin's themes that go off in the org: its default? who picked them (themes spec §6). */
  themes?: ThemePreview[];
}

/** The switch-off preview and the hash that confirms it (`PUT …/switch`, org extension `PUT`). */
export interface SwitchPreview {
  preview: UninstallPreview;
  confirm: string;
}

/**
 * `PUT /orgs/:orgId/catalog/:itemId/switch` body: on (the templates on in the org make their
 * connectors, input is entered on the connectors page after), or off (with the hash).
 */
export type OrgSwitchBody = { enabled: true } | { enabled: false; confirm?: string };

/** An installed plugin (kernel `PluginInstallView`). */
export type PluginEffectOperation = "install" | "update" | "uninstall" | "dependencies";

export interface PluginInstall {
  id: string;
  itemId: string;
  name: string;
  version: string | null;
  status: "on" | "install_failed";
  installedBy: string | null;
  installedAt: string;
  error: {
    generation: string;
    operation: PluginEffectOperation;
    code: string;
    message: string;
    attemptedAt: string;
  } | null;
  /** `dropped`: an upgrade removed it from the plugin but kept it because something still uses it. */
  components: {
    kind: ComponentKind;
    ref: string;
    created: boolean;
    skillVersion?: number | null;
    dropped: boolean;
  }[];
  /** The highest version this install can be upgraded to now, null when none. */
  upgradeAvailable: string | null;
  /** The deployment runs another version of the plugin's extension: upgrade this org's plugin. */
  deploymentPending: boolean;
}

/** An uninstall report (kernel `UninstallReport`). */
export interface UninstallReport {
  removed: { kind: ComponentKind; ref: string }[];
  kept: { kind: ComponentKind; ref: string; reason: KeptReason }[];
}

/** Whether the org owns the item (it uploaded it). */
export const ownedBy = (item: { owner?: Owner }, orgId: string): boolean =>
  item.owner?.kind === "org" && item.owner.orgId === orgId;

/**
 * Whose an item or component is, seen from the viewing org (spec §14, ruling P3-1): its own
 * (`self`), another org's shared with it (`org`, by name), or the platform's (also for older
 * answers without an owner). The one rule every owner badge and meta line follows.
 */
export type OwnerSide = { kind: "self" } | { kind: "org"; name: string } | { kind: "platform" };

export function ownerSide(owner: Owner | undefined, orgId: string): OwnerSide {
  if (owner?.kind !== "org") return { kind: "platform" };
  if (owner.orgId === orgId) return { kind: "self" };
  return { kind: "org", name: owner.name };
}

/** The org that owns the item, null for the platform's (older answers carry no owner). */
export const ownerOrgOf = (item: { owner?: Owner }): { orgId: string; name: string } | null =>
  item.owner?.kind === "org" ? item.owner : null;

/**
 * The share gate of an org-owned item (ruling P3-1, P3-16): its owner does not share it, so it is
 * not shown to or associated with other orgs and its scope only narrows. False for the platform's.
 */
export const shareGated = (item: { owner?: Owner; shareable?: boolean }): boolean =>
  ownerOrgOf(item) !== null && item.shareable !== true;
