import type { SuggestedAppearance } from "../appearance";
import type { Owner } from "../components";
import type { RevisionPermissionReview } from "../permission-review";
import type { TranslationReport } from "./translation";

/** Who a plugin is offered to (kernel `PluginScope`); a builtin plugin is always `all`. */
export const PLUGIN_SCOPES = ["all", "optional", "named"] as const;
export type PluginScope = (typeof PLUGIN_SCOPES)[number];

/** The effective state of a plugin in one org (kernel `OrgPluginState`). */
export type OrgPluginState = "on" | "off" | "needs_config" | "unavailable" | "not_offered";

export interface LocalizedName {
  zh: string;
  en: string;
}

/** The components of a plugin version, by kind (kernel `ComponentCounts`). */
export interface ComponentCounts {
  extension: 0 | 1;
  skills: number;
  connectorTemplates: number;
  agentTemplates: number;
  themes: number;
}

/** The format a catalog version was read from. */
export type PluginSourceFormat = "capybara" | "claude-code";

/** A catalog item, admin view (kernel `CatalogItemView`). */
export interface CatalogItem {
  id: string;
  name: string;
  publisher: string;
  displayName: LocalizedName | null;
  /**
   * The URL of its icon on this viewer's catalog icon route (the lists only); null or absent when
   * the latest version has none: draw the initial.
   */
  icon?: string | null;
  /** The English description. */
  description: string;
  /** The latest version's Chinese description; null without one (see `descriptionOf`). */
  descriptionZh: string | null;
  /** Who the plugin is offered to (`all` for a builtin plugin). */
  scope: PluginScope;
  /** The orgs of a `named` scope (empty otherwise). */
  scopeOrgs: string[];
  /** Orgs that switched an `all` item off (admin lists only; 0 for other scopes). */
  offCount?: number;
  /** Shipped with the deployment (a required bootstrap plugin): scope `all`, never changed. */
  builtin: boolean;
  /** Stopped on the whole deployment (its scope is kept). */
  disabled: boolean;
  /** Orgs outside a `named` item's list see it as requestable (`not_offered`). */
  shownToOthers: boolean;
  /** The platform, or the org that uploaded it (ruling P3-1). */
  owner: Owner;
  /** An org-owned item's owner shares it with other orgs (false for platform items). */
  shareable: boolean;
  /** Orgs it is on in. */
  enabledOrgs: number;
  /** Its extension waits for a person's confirmation (`POST items/:id/confirm`). */
  pending: boolean;
  latestVersion: string;
  versions: string[];
  installs: number;
  /**
   * The latest version's source: file / npm / marketplace / git / bootstrap (installed by the
   * deployment's bootstrap manifests).
   */
  source: string;
  /** The marketplace it was imported from (`official` or a custom marketplace id), else null. */
  marketplaceId: string | null;
  /** The highest compatible version in its marketplace (null when not from one or it is off). */
  latestMarketplaceVersion: string | null;
  /** The marketplace has a newer compatible version than the newest imported one. */
  newerInMarketplace: boolean;
  /**
   * An entry of its marketplace now points at other content for a version already imported
   * (another commit or integrity): "content changed at the same version".
   */
  contentChanged: boolean;
  /** What the latest version brings, by kind (read-only). */
  componentCounts: ComponentCounts;
  /** The format the latest version was read from. */
  sourceFormat: PluginSourceFormat;
  updatedAt: string;
}

/** One declared config field (SDK `StaticConfigField`). */
export interface StaticConfigField {
  path: string;
  secret: boolean;
  hot: boolean;
}

/** The static manifest of a plugin's extension (SDK `StaticExtensionManifest`, the parts shown). */
export interface StaticExtensionManifest {
  name: string;
  version: string;
  sdk: string;
  provides: string[];
  requires: string[];
  optional: string[];
  permissions: {
    secrets?: boolean;
    /** `access`: `public` / `embed` / `member` / `admin` (SDK `HttpAccess`). */
    http?: { method: string; path: string; access: string }[];
    tools?: string[];
    silentTools?: string[];
    hooks?: string[];
    policyHooks?: string[];
    models?: { purpose: string }[];
    storage?: boolean;
    network?: string[];
    /** Client code: a browser bundle that runs in members' browsers. */
    client?: boolean;
    ui?: { views?: string[]; embeds?: string[]; components?: string[] };
    /** Long-lived services the extension runs in conversations' devices (SDK `deviceAccess`). */
    deviceAccess?: { services: string[] };
    /** The event types the extension emits for event automations (SDK `triggers`). */
    triggers?: { emit: string[] };
    /** Personal inbox items for the orgs' members (SDK `inbox`). */
    inbox?: boolean;
    /** Read-only org facts (SDK `agents`, `conversations`, `people`). */
    agents?: { read: true };
    conversations?: { subjects: true };
    people?: { read: true };
    fullAccess?: { rawEgress?: { purpose: { zh: string; en: string } } };
    /** The private endpoint aliases it may be granted (SDK `net.privateEndpoints`). */
    net?: {
      privateEndpoints?: { alias: string; purpose: { zh: string; en: string } }[];
    };
  };
  /** The config fields the extension declares (SDK `StaticConfigField`). */
  config?: { deployment: StaticConfigField[] };
}

/** The files of a plugin.json `extension.client` section (SDK `PluginClientSection`). */
export interface PluginClientFiles {
  entry?: string;
  styles?: string[];
  assets?: string[];
}

/** A version's normalized plugin.json (SDK `PluginManifest`, the parts the web reads). */
export interface PluginManifest {
  name: string;
  version: string;
  publisher: string;
  /** A string (English) or `{ en, zh? }`. */
  description: string | { en: string; zh?: string };
  displayName?: LocalizedName;
  icon?: string;
  license?: string;
  homepage?: string;
  dependencies?: { name: string; version: string }[];
  skills?: { path: string }[];
  connectorTemplates?: { path: string }[];
  /** Agent templates (`agents/<name>.md`, phase C). */
  agents?: { path: string }[];
  /** Themes (`themes/<id>.json`). */
  themes?: { path: string }[];
  /**
   * Setup guides (setup guides v2 spec §4.1): `guides/<id>.md` rendered for a place; a
   * connector-template guide names its template.
   */
  setupGuides?: { id: string; place: string; templates?: string[] }[];
  extension?: {
    entry: string;
    manifest: StaticExtensionManifest;
    migrations?: string;
    ui?: string;
    /** Browser code, styles and assets (client extensions spec §4.1). */
    client?: PluginClientFiles;
  };
}

/**
 * A git source as recorded (kernel `GitSourceDetail`): the host, repo and commit actually read, and
 * whether it follows a branch (no commit was pinned). `path` is `.` for the repo root.
 */
export interface GitSourceDetail {
  host: string;
  repo: string;
  path: string;
  ref?: string;
  commit: string;
  followsBranch: boolean;
  tree?: string;
}

/** Where a catalog version came from: a git location, an archive URL, an npm registry. */
export type SourceDetail = GitSourceDetail | { url: string } | { registry: string };

/**
 * A stored client build as the reviews show it (kernel `ClientBuildSummary`): each file by its
 * manifest key with its size, in load order, the total and the client API version.
 */
export interface ClientBuildSummary {
  files: { path: string; bytes: number }[];
  totalBytes: number;
  apiVersion: number;
}

export interface CatalogItemVersion {
  version: string;
  source: "file" | "npm" | "marketplace" | "git" | "bootstrap";
  sourceRef: string;
  integrity: string | null;
  /** The content digest of the imported files (null for a version imported before phase A1). */
  contentDigest: string | null;
  /** Where it came from (null for an upload, or a version imported before phase A1). */
  sourceDetail: SourceDetail | null;
  manifest: PluginManifest;
  size: number;
  /** The extension's package (null without an extension). */
  extensionSha256: string | null;
  importedAt: string;
  /** Absent from a kernel before phase B (then `capybara`). */
  sourceFormat?: PluginSourceFormat;
  /** The translation report of a Claude Code plugin (null for a native one). */
  translation?: TranslationReport | null;
  /** The root LICENSE text (null when there is none or it was too long). */
  licenseText?: string | null;
  /** The root LICENSE was too long (or not UTF-8) to store. */
  licenseTruncated?: boolean;
  /**
   * The extension package's client build (admin item detail only; null without one): what the
   * confirmation of an org's upload shows in its client code group.
   */
  client?: ClientBuildSummary | null;
}

export interface CatalogItemDetail {
  /** `packageName` is null for a git plugin without package.json. */
  item: CatalogItem & {
    packageName: string | null;
    deletedAt: string | null;
    /** The version the platform's components come from (an import does not move it). */
    platformVersion?: string;
  };
  versions: CatalogItemVersion[];
  /** The latest version has an icon (shown as `<img>` through the kernel route). */
  hasIcon: boolean;
  /** The platform version's suggested appearance (client extensions spec §6.5); null without one. */
  suggestedAppearance?: SuggestedAppearance | null;
}

export interface CatalogPermissionReview {
  revision: { version: string; sha512: string };
  review: RevisionPermissionReview;
}

/**
 * One theme a change takes away (kernel `ThemePreview`, themes spec §6): the orgs losing it whose
 * default it is, and how many of their members picked it. `id` is the `platform_themes` id.
 */
export interface ThemePreview {
  id: string;
  orgDefaults: { orgId: string; orgName: string }[];
  pickedBy: number;
}
