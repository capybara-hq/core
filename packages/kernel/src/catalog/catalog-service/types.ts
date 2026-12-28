import type { LocalizedName, PluginManifest } from "@capybara-hq/plugin-sdk";
import type { TranslationReport } from "../../claude-code/report.js";
import type { SourceFormat } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { OfficialPublisherProof } from "../../packages/official-publisher.js";
import type { Owner } from "../ownership.js";
import type { PluginReview } from "../plugin-import.js";
import type { PluginScope } from "../scope.js";

/** Item policy (C22): allow (default for new imports) / needs_approval / disabled (no new installs; existing ones stay). */
export type CatalogPolicy = "allow" | "needs_approval" | "disabled";

/** A catalog item (list entry). Every item is a plugin. */
export interface CatalogItemView {
  id: string;
  name: string;
  publisher: string;
  displayName: LocalizedName | null;
  /** The English description (the plugin.json description's `en`, or the plain string). */
  description: string;
  /**
   * The Chinese description of the latest version (its plugin.json `description.zh`, read from the
   * stored manifest); null without one. The UI shows it in Chinese, else `description`.
   */
  descriptionZh: string | null;
  /** The old item policy, kept for reading only (scope and `disabled` replaced it). */
  policy: CatalogPolicy;
  /** Who the plugin is offered to (`all` for a builtin plugin). */
  scope: PluginScope;
  /** The orgs of a `named` scope (empty otherwise). */
  scopeOrgs: string[];
  /** Shipped with the deployment (a required bootstrap plugin): scope `all`, never changed. */
  builtin: boolean;
  /** Stopped on the whole deployment by the super admin (its scope is kept). */
  disabled: boolean;
  /**
   * Orgs outside a `named` item's list see it as requestable (`not_offered`); false hides it from
   * them (spec §5.1 rule 1). Irrelevant for other scopes.
   */
  shownToOthers: boolean;
  /** The platform, or the org that owns it (ruling P3-1; deleted orgs by their name). */
  owner: Owner;
  /**
   * An org-owned item's owner shares it with other orgs (the share gate `owner = platform OR
   * shareable`, P3-1); false for platform items, which pass the gate anyway.
   */
  shareable: boolean;
  /** Organizations where the plugin is usable. */
  enabledOrgs: number;
  /**
   * Orgs whose admin switched it off while its scope is `all` (layering spec §4: on in every org
   * unless an org turned it off); 0 for other scopes and for builtin items.
   */
  offCount: number;
  /**
   * Its extension waits for a person's confirmation: not installed on the deployment, its
   * revision lacks a covering grant. Confirm with `POST items/:id/confirm`.
   */
  pending: boolean;
  latestVersion: string;
  /** Every version, newest first (semver; equal but for build metadata: the later import first). */
  versions: string[];
  /**
   * Orgs that installed it: orgs with an installed plugin install of the item, plus, when its latest
   * version has an extension, orgs that enabled that extension.
   */
  installs: number;
  /** The latest version's source (file / npm / marketplace). */
  source: string;
  /**
   * The marketplace an item was imported from (`official` or a custom marketplace id); null
   * when imported by hand or when that marketplace was deleted.
   */
  marketplaceId: string | null;
  /**
   * The item's highest compatible version in its marketplace (when enabled); null when the item was
   * not imported from a marketplace, the marketplace is disabled or the entry is gone.
   */
  latestMarketplaceVersion: string | null;
  /**
   * `latestMarketplaceVersion` is newer than the newest imported version (the UI shows "newer
   * version"; never imported automatically).
   */
  newerInMarketplace: boolean;
  /**
   * An entry of its marketplace has a version already imported, but its source now differs from
   * what was recorded (another commit or integrity): "content changed at the same version" (spec
   * §5.3). Importing it again records `<version>+git.<sha12>` / `+sha256.<12>`.
   */
  contentChanged: boolean;
  /** What the latest version's plugin.json brings (read-only; dependencies are not components). */
  componentCounts: ComponentCounts;
  /** The format the latest version was read from (`claude-code`: translated from Claude Code). */
  sourceFormat: SourceFormat;
  updatedAt: string;
}

/** The components of a plugin version, by kind (spec §3). */
export interface ComponentCounts {
  extension: 0 | 1;
  skills: number;
  connectorTemplates: number;
  agentTemplates: number;
  themes: number;
}

/**
 * A git source as recorded (spec §5.1: the actual host, repo and commit, and whether it follows a
 * branch, i.e. no commit was pinned). `path` is `.` for the repo root.
 */
export interface GitSourceDetail {
  host: string;
  repo: string;
  path: string;
  ref?: string;
  commit: string;
  followsBranch: boolean;
  /**
   * The git tree oid of the plugin's directory at `commit` (equal oids, equal files: a monorepo
   * commit that leaves the directory alone keeps it). Absent before phase A1 task 4's fix round.
   */
  tree?: string;
}

/** Where a catalog version came from: a git location, an archive URL (origin + path), an npm registry. */
export type SourceDetail =
  | GitSourceDetail
  | { url: string }
  | { registry: string; publisherProof?: OfficialPublisherProof };

/** The source kinds of a catalog version. */
export type CatalogVersionSource = "file" | "npm" | "marketplace" | "git" | "bootstrap";

/** One version of an item. */
export interface CatalogItemVersionView {
  version: string;
  source: CatalogVersionSource;
  sourceRef: string;
  integrity: string | null;
  /** The content digest of the imported files (null for a version imported before phase A1). */
  contentDigest: string | null;
  /** Where it came from (null for an upload, or a version imported before phase A1). */
  sourceDetail: SourceDetail | null;
  /** The normalized plugin.json (skills and connector templates listed). */
  manifest: PluginManifest;
  /** Files stored under the version's object prefix (skills, connector templates, icons). */
  files: { path: string; size: number; sha256: string }[];
  size: number;
  /** The extension's package in the package store (null without an extension). */
  extensionSha256: string | null;
  /** `claude-code`: translated from a Claude Code plugin. */
  sourceFormat: SourceFormat;
  /** The translation report of a Claude Code plugin (null for a native plugin). */
  translation: TranslationReport | null;
  /** The root LICENSE text (null without one, or before phase B). */
  licenseText: string | null;
  /** The root LICENSE was longer than 64 KiB (or not UTF-8), so `licenseText` is null. */
  licenseTruncated: boolean;
  importedBy: string | null;
  importedAt: string;
}

/** Item detail (deleted items included: `deletedAt` set). */
export interface CatalogItemDetail {
  /** `packageName` is null for a git plugin without package.json. */
  item: CatalogItemView & {
    packageName: string | null;
    deletedAt: string | null;
    /**
     * The version the platform's components come from (spec §7.1): set by the import that created
     * the item and by each platform update; importing a newer version does not move it.
     */
    platformVersion: string;
  };
  versions: CatalogItemVersionView[];
}

/** Audits carry the PAT when a personal token made the call. */
export interface ActorOpts {
  actorTokenId?: string;
  /** Merged into the audit detail (a write made through the Platform tool: `via`, …). */
  auditDetail?: Record<string, unknown>;
}

/**
 * The marketplace's permission summary differs from the keys computed from the package (a warning,
 * never a refusal; C26): `missing` = asked by the package, not listed; `extra` = listed, not asked.
 * null when they agree, the marketplace gave no summary or the plugin has no extension.
 */
export type PermissionsMismatch = { missing: string[]; extra: string[] } | null;

/**
 * The result of {@link CatalogService.importFromMarketplace}: a staging id and the review (HTTP
 * 200), confirmed with `POST /api/v1/admin/catalog/imports/:stagingId/confirm`.
 */
export interface MarketplaceImportResult {
  stagingId: string;
  review: PluginReview;
  permissionsMismatch: PermissionsMismatch;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const notFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");

/** Default / largest page size of the list. */
export const CATALOG_LIST_DEFAULT_LIMIT = 200;
export const CATALOG_LIST_MAX_LIMIT = 1000;
