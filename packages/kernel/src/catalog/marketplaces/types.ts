import {
  type MarketplaceEntry,
  type MarketplaceManifest,
  type MarketplaceSource,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import type { ClaudeEntryOverlay } from "../../claude-code/manifest.js";
import type { MarketplaceSkipReason } from "../../claude-code/marketplace.js";
import { KERNEL_VERSION } from "../../version.js";
import type { CheckedIcon } from "../marketplace-icons.js";
import { OFFICIAL_MARKETPLACE_ID } from "../publisher-policy.js";

/** The built-in official marketplace ID. */
export { OFFICIAL_MARKETPLACE_ID };

/**
 * The official marketplace lists the upstream project's plugins, so it carries the project's name
 * under any platform name.
 */
export const OFFICIAL_MARKETPLACE_NAME = "Capybara";

/** Optional token for custom marketplaces: secrets namespace `kernel`, org `_deployment`, key `catalog-token:<id>` (preflight #65). */
export const SECRETS_NAMESPACE = "kernel";
export const tokenKey = (id: string) => `catalog-token:${id}`;

/** The id prefix of a marketplace the deployment config owns (`config:<name>`). */
export const CONFIG_MARKETPLACE_PREFIX = "config:";

/** Timeout for fetching a single marketplace manifest. */
export const MARKETPLACE_FETCH_TIMEOUT_MS = 30_000;

/**
 * Overall deadline of the periodic refresh of every marketplace (each URL also has its own
 * {@link MARKETPLACE_FETCH_TIMEOUT_MS}).
 */
export const MARKETPLACES_REFRESH_DEADLINE_MS = 600_000;

/** The longest entry summary (SDK `MARKETPLACE_LIMITS.summaryChars`). */
export const SUMMARY_MAX = 280;

/** Maximum number of entries returned by `entries()`. */
export const MARKETPLACE_ENTRIES_MAX = 5000;
export const INSERT_BATCH = 500;
export const MAX_ERROR_CHARS = 1000;
export const MAX_TOKEN_CHARS = 4096;

/**
 * At most this many branch heads are resolved per refresh (entries that follow a git branch and
 * are already imported; spec §5.3 "content changed at the same version").
 */
export const MARKETPLACE_HEADS_MAX = 50;
export const HEADS_CONCURRENCY = 4;

/** The host versions (an entry's `minKernel` is judged against them). */
export const HOST_VERSIONS = { kernel: KERNEL_VERSION, sdk: SDK_VERSION } as const;

/** A marketplace's form: `http` (a marketplace.json URL) or `git` (a repository, spec §5.1). */
export type MarketplaceForm = "http" | "git";

/** A marketplace source (admin list). The token is never returned, only `hasToken`. */
export interface MarketplaceView {
  id: string;
  /**
   * The label: the official marketplace's is "Capybara"; a config-managed one shows its
   * marketplace.json `owner.name` (its config name before a refresh read one); a custom one, the
   * name the admin gave it.
   */
  name: string;
  url: string;
  form: MarketplaceForm;
  /** The ref a git marketplace follows (null: the remote HEAD; always null for http). */
  ref: string | null;
  /** The commit of a git marketplace's last successful refresh (null for http or before one). */
  lastCommit: string | null;
  mirrors: string[];
  builtin: boolean;
  /** Effective enabled state (official also requires `marketplaces.official.enabled` to be true). */
  enabled: boolean;
  /** Official marketplace disabled by config (offline mode); always false for custom marketplaces. */
  disabledByConfig: boolean;
  /**
   * `config`: owned by the deployment config (bootstrap.extraManifest; only `enabled` can change
   * here, its token comes from `marketplaces.tokens`); null for official and custom marketplaces.
   */
  managed: "config" | null;
  /** The Basic auth username sent with the git token (null: `x-access-token`). */
  username: string | null;
  hasToken: boolean;
  etag: string | null;
  lastRefreshedAt: string | null;
  lastStatus: "ok" | "error" | "never";
  lastError: string | null;
  entryCount: number;
  /** Entries the last successful refresh could not store (a Claude marketplace's npm sources, …). */
  skipped: { name: string; reason: MarketplaceSkipReason }[];
  createdAt: string;
}

/**
 * Why a marketplace entry cannot be imported: `host_not_allowed` when its git / archive source is
 * on a host outside `marketplaces.allowedHosts`; `path_needs_git_marketplace` for a `path` source
 * of a marketplace fetched over http (a path is read from the marketplace's own repository).
 */
export type MarketplaceEntryUnimportable = "host_not_allowed" | "path_needs_git_marketplace";

/** A marketplace entry (admin browsing). One entry is one version of a plugin. */
export interface MarketplaceEntryView {
  sourceId: string;
  sourceName: string;
  name: string;
  /** The entry's version (`version`, else the npm source's); null when it has none (the plugin's own). */
  version: string | null;
  summary: { en: string; zh?: string };
  /** The entry's display name (copied from the plugin's `plugin.json`); null without one. */
  displayName: { zh: string; en: string } | null;
  minKernel: string | null;
  homepage: string | null;
  permissions: { keys: string[]; sensitive: string[] } | null;
  source: MarketplaceSource;
  /** `claude-code` for an entry of a Claude Code marketplace (`.claude-plugin/marketplace.json`). */
  format: "capybara" | "claude-code";
  /**
   * The marketplace deprecates this version (`deprecated`, spec ruling Task 13): its reason, `null`
   * without one; `null` when not deprecated. Importing it is refused (`marketplace.entry_deprecated`).
   */
  deprecated: { reason: string | null } | null;
  /** `minKernel` is satisfied by this deployment. */
  compatible: boolean;
  /** The kernel can import this entry's source now. */
  importable: boolean;
  reason?: MarketplaceEntryUnimportable;
  /** Imported as a catalog item (a non-deleted item with the same name) and its versions. */
  adopted: { itemId: string; versions: string[] } | null;
  /**
   * The icon to show (a kernel URL behind the super admin gate), null without one: the entry's
   * marketplace icon as stored by the last refresh (`GET /api/v1/admin/marketplaces/:id/icons/:sha256`);
   * the entries routes replace it with the catalog item's own icon when the plugin is imported
   * and the reader may see it. The org browse route gives the org routes of both.
   */
  icon: string | null;
  /**
   * Adopted, and this compatible entry, not deprecated, is newer than the newest imported version
   * (never automatic).
   */
  newerAvailable: boolean;
  /**
   * "Content changed at the same version" (spec §5.3): a version of this entry's release is
   * imported (for an entry without a version: a version from the same git location), but none of
   * them has the commit or integrity the entry points at now (a branch-following git entry: the
   * branch head of the last refresh; a path entry: the marketplace's last commit). Importing it
   * again records `<version>+git.<sha12>` / `+sha256.<12>`.
   */
  contentChanged: boolean;
}

/** Result of reading a git marketplace repository. */
export interface GitFetchResult {
  manifest: MarketplaceManifest;
  etag: null;
  commit: string;
  trees: Map<string, string>;
  overlays?: Map<string, ClaudeEntryOverlay>;
  skipped?: { name: string; reason: MarketplaceSkipReason }[];
  /** A git marketplace's icon files at `commit` (repository path without `./` -> bytes). */
  icons?: Map<string, Uint8Array>;
}

/** What a refresh fetched: a manifest (with a git marketplace's trees and overlays) or 304. */
export type RefreshOutcome =
  | {
      manifest: MarketplaceManifest;
      etag: string | null;
      commit?: string;
      trees?: Map<string, string>;
      overlays?: Map<string, ClaudeEntryOverlay>;
      skipped?: { name: string; reason: MarketplaceSkipReason }[];
      /** A git marketplace's icon files at `commit` (repository path without `./` -> bytes). */
      icons?: Map<string, Uint8Array>;
    }
  | "not_modified"
  | undefined;

/** A marketplace's credential: a token (Bearer over http, Basic `username:token` over git). */
export interface MarketplaceCredentials {
  token?: string;
  /** The Basic auth username (absent: `x-access-token`). */
  username?: string;
}

export interface ActorOpts {
  actorTokenId?: string;
  /** Merged into the audit detail (a write made through the Platform tool: `via`, …). */
  auditDetail?: Record<string, unknown>;
}

/** A row of `marketplaces` (the result of selectAll). */
export interface SourceRow {
  id: string;
  name: string;
  url: string;
  form: MarketplaceForm;
  ref: string | null;
  last_commit: string | null;
  /** The commit whose repository-path icons were last stored completely (0101). */
  icons_commit: string | null;
  owner_name: string | null;
  mirrors: string[];
  builtin: boolean;
  /** 0169: `config` when the deployment config owns the row. */
  managed: "config" | null;
  /** 0169: the Basic auth username of the git token (null: the default). */
  username: string | null;
  enabled: boolean;
  etag: string | null;
  last_refreshed_at: Date | null;
  last_status: "ok" | "error" | "never";
  last_error: string | null;
  skipped: { name: string; reason: MarketplaceSkipReason }[];
  created_at: Date;
}

/** Where an entry's plugin is now (columns of the entry row and its marketplace). */
export interface EntryAt {
  /** The marketplace listing the entry. */
  marketplaceId: string;
  /** The branch head of a branch-following git entry (the last refresh's; null: unknown). */
  headCommit: string | null;
  /**
   * The git tree oid of the entry's plugin directory (a path entry: at the marketplace's last
   * commit; a git entry with a path: at its head); null: unknown.
   */
  treeOid: string | null;
  /** The marketplace URL and last commit (path entries read the marketplace's repository). */
  url: string;
  lastCommit: string | null;
}

/** A catalog version as an entry is compared with (columns of `catalog_item_versions`). */
export interface ImportedAs {
  version: string;
  source: string;
  source_ref: string;
  integrity: string | null;
  source_detail: unknown;
}

/** A branch-following git entry whose head a refresh resolves. */
export type FollowingEntry = MarketplaceEntry & {
  source: { git: { url: string; ref?: string; path?: string } };
};

/** What an import needs to know about the marketplace of an entry. */
export interface MarketplaceOfEntry {
  url: string;
  form: MarketplaceForm;
  ref: string | null;
  lastCommit: string | null;
  ownerName: string | null;
  builtin: boolean;
}

/** A resolved git branch head and optional directory tree oid. */
export interface ResolvedHead {
  commit: string;
  tree: string | null;
}

export interface AddMarketplaceInput {
  name: string;
  url: string;
  form?: MarketplaceForm;
  ref?: string;
  mirrors?: string[];
  token?: string;
  /** The Basic auth username of the git token (empty: the default `x-access-token`). */
  username?: string;
}

export interface WriteAddInput {
  name: string;
  url: string;
  form: MarketplaceForm;
  ref?: string;
  mirrors?: string[];
  token?: string;
  username: string | null;
}

export interface UpdateMarketplacePatch {
  name?: string;
  url?: string;
  form?: MarketplaceForm;
  ref?: string | null;
  mirrors?: string[];
  enabled?: boolean;
  token?: string | null;
  username?: string | null;
}

export interface WriteUpdatePatch {
  url?: string;
  form?: MarketplaceForm;
  ref?: string | null;
  mirrors?: string[];
  enabled?: boolean;
  token?: string | null;
  username?: string | null;
}

export interface WriteIconsInput {
  put: { ref: string; icon: CheckedIcon }[];
  gone: string[];
  failed: string[];
  cleared: string[];
}

export interface RecordRefreshInput {
  outcome: RefreshOutcome;
  heads: Map<string, ResolvedHead>;
  status: "ok" | "error";
  lastError: string | null;
}
