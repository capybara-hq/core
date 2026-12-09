import { randomUUID } from "node:crypto";
import {
  type BootstrapExtraMarketplace,
  CATALOG_ITEM_NAME_RE,
  GIT_USERNAME_RE,
  type MarketplaceEntry,
  type MarketplaceManifest,
  type MarketplaceSource,
  marketplaceEntryDeprecation,
  marketplaceEntryVersion,
  PLUGIN_MANIFEST_FILE,
  parseMarketplaceManifest,
  parsePluginManifest,
  pluginDescription,
  SDK_VERSION,
  SEMVER_VERSION_RE,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import { sql } from "kysely";
import semver from "semver";
import { CLAUDE_PLUGIN_FILE, type ClaudeEntryOverlay } from "../claude-code/manifest.js";
import {
  CLAUDE_MARKETPLACE_FILE,
  type MarketplaceSkipReason,
  parseClaudeMarketplace,
} from "../claude-code/marketplace.js";
import { type KernelConfig, MARKETPLACE_MAX_MIRRORS } from "../config/schema.js";
import { ConfigError } from "../config/types.js";
import { createSecrets, type Keyring } from "../ctx/secrets.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { DEPLOYMENT_SECRETS_ORG } from "../extensions/deployment-config-store.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER, KEYRING } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { FetchOwners, type KernelFetch } from "../net/kernel-fetch-owner.js";
import { KERNEL_VERSION } from "../version.js";
import {
  expandGitUrl,
  type GitOptions,
  GitSourceError,
  gitErrorDetails,
  gitLocationIdentity,
  gitUrlIdentity,
  normalGitPath,
  readGitTreeAndOids,
  resolveGitCommit,
} from "./git-source.js";
import { CatalogSourceLock } from "./locks.js";
import {
  fetchMarketplaceManifest,
  MarketplaceFetchError,
  MarketplaceInvalidError,
  type MarketplaceNetCode,
  marketplaceNetPolicy,
  marketplaceUrlProblem,
} from "./marketplace-fetch.js";
import {
  type CheckedIcon,
  checkMarketplaceIcon,
  fetchMarketplaceIcon,
  gitIconPaths,
  MARKETPLACE_ICON_CONCURRENCY,
  MARKETPLACE_ICON_FETCHES_MAX,
  MARKETPLACE_ICON_MAX_BYTES,
  MARKETPLACE_ICON_RETRY_MS,
  marketplaceIconUrl,
  wantedIcons,
} from "./marketplace-icons.js";
import { withoutRemovedManifestFields } from "./plugin-package.js";
import { OFFICIAL_MARKETPLACE_ID } from "./publisher-policy.js";
import { compareVersions, newestFirst, sameRelease } from "./versions.js";

/** The built-in official marketplace ID. */
export { OFFICIAL_MARKETPLACE_ID };

/**
 * The official marketplace lists the upstream project's plugins, so it carries the project's name
 * under any platform name.
 */
const OFFICIAL_MARKETPLACE_NAME = "Capybara";
/** 企业清单的可选令牌：secrets 的 namespace `kernel`、org `_deployment`、键 `catalog-token:<id>`（preflight #65）。 */
const SECRETS_NAMESPACE = "kernel";
const tokenKey = (id: string) => `catalog-token:${id}`;
/** The id prefix of a marketplace the deployment config owns (`config:<name>`). */
export const CONFIG_MARKETPLACE_PREFIX = "config:";

/** 拉取一份清单的超时。 */
export const MARKETPLACE_FETCH_TIMEOUT_MS = 30_000;
/**
 * Overall deadline of the periodic refresh of every marketplace (each URL also has its own
 * {@link MARKETPLACE_FETCH_TIMEOUT_MS}).
 */
export const MARKETPLACES_REFRESH_DEADLINE_MS = 600_000;
/** The longest entry summary (SDK `MARKETPLACE_LIMITS.summaryChars`). */
const SUMMARY_MAX = 280;
/** `entries()` 一次最多返回的条目数。 */
export const MARKETPLACE_ENTRIES_MAX = 5000;
const INSERT_BATCH = 500;
const MAX_ERROR_CHARS = 1000;
const MAX_TOKEN_CHARS = 4096;
/**
 * At most this many branch heads are resolved per refresh (entries that follow a git branch and
 * are already imported; spec §5.3 "content changed at the same version").
 */
export const MARKETPLACE_HEADS_MAX = 50;
const HEADS_CONCURRENCY = 4;

/**
 * The label a marketplace shows wherever it is named (its list row, the source of its entries). A
 * config-managed row's `name` is the manifest's key (the token's env name): it shows the owner its
 * marketplace.json names once a refresh read one.
 */
const marketplaceLabel = (r: {
  name: string;
  managed: string | null;
  owner_name: string | null;
}): string => (r.managed === "config" ? (r.owner_name ?? r.name) : r.name);

/** A marketplace's form: `http` (a marketplace.json URL) or `git` (a repository, spec §5.1). */
export type MarketplaceForm = "http" | "git";

/** 一个清单来源（后台列表）。令牌不回显，只给 `hasToken`。 */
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
  /** 生效的启用状态（official 还要配置 `marketplaces.official.enabled` 为 true）。 */
  enabled: boolean;
  /** official 被配置关闭（离线模式）；企业清单恒为 false。 */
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

/** What a refresh fetched: a manifest (with a git marketplace's trees and overlays) or 304. */
type RefreshOutcome =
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
interface SourceRow {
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

const notFound = () => new ApiError("marketplace.not_found", "Marketplace not found");

/** A plugin name from a repo URL or path segment (lower case, invalid characters as `-`). */
export function pluginNameFrom(segment: string): string {
  const name = segment
    .replace(/\.git$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return name === "" ? "plugin" : name;
}
const builtinErr = (what: string) =>
  new ApiError(
    "marketplace.builtin",
    `The official marketplace is configured in marketplaces.official.*; it cannot be ${what} here (only enabled or disabled)`,
  );

const configManagedErr = (what: string) =>
  new ApiError(
    "marketplace.config_managed",
    `This marketplace is configured by the deployment (bootstrap.extraManifest); it cannot be ${what} here (only enabled or disabled)`,
  );

/** Entry versions newest first; `''` (no version) last. */
const bySemverDescOrNone = (a: string, b: string): number =>
  a === b ? 0 : a === "" ? 1 : b === "" ? -1 : compareVersions(b, a);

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

type GitDetail = { host: string; repo: string; path: string; commit: string; tree?: string };
const gitDetailOf = (v: ImportedAs): GitDetail | null => {
  const d = v.source_detail as Partial<Record<keyof GitDetail, unknown>> | null;
  return typeof d?.host === "string" &&
    typeof d.repo === "string" &&
    typeof d.path === "string" &&
    typeof d.commit === "string"
    ? {
        host: d.host,
        repo: d.repo,
        path: d.path,
        commit: d.commit,
        ...(typeof d.tree === "string" && { tree: d.tree }),
      }
    : null;
};

const gitCommitOf = (detail: unknown): string | null => {
  const c = (detail as { commit?: unknown } | null)?.commit;
  return typeof c === "string" ? c : null;
};

/**
 * Whether the content of an entry changed at a version already imported from the same source (see
 * {@link MarketplaceEntryView.contentChanged}). Only versions imported from what the entry points
 * at count: a git / path entry -> the same git location (host, repo, path); an archive -> an
 * archive from the same URL or listed by this marketplace; npm -> the same package version, from this marketplace or straight from npm, with an
 * integrity. Of those, the entry's release (all of them for an entry without a version). Changed
 * when none of them matches what the entry points at now: npm / archive by integrity; git / path
 * by tree oid when both sides know it (a monorepo commit elsewhere changes nothing), else by
 * commit. Unknown (no head or last commit) -> false.
 */
export function entryContentChanged(
  e: MarketplaceEntry,
  at: EntryAt,
  versions: readonly ImportedAs[],
): boolean {
  const src = e.source;
  const version = marketplaceEntryVersion(e);
  let fromSource: (v: ImportedAs) => boolean;
  let same: (v: ImportedAs) => boolean;
  if ("npm" in src) {
    const ref = `${src.npm.package}@${src.npm.version}`;
    fromSource = (v) =>
      v.integrity !== null &&
      ((v.source === "marketplace" && v.source_ref === `${at.marketplaceId}:${ref}`) ||
        (v.source === "npm" && v.source_ref === ref));
    same = (v) => v.integrity === src.npm.integrity;
  } else if ("archive" in src) {
    const u = new URL(src.archive.url);
    const url = `${u.origin}${u.pathname}`;
    // the same URL, or an archive this marketplace listed before (archive URLs often carry the
    // version, so a re-hosted archive of the same release is still this entry's)
    fromSource = (v) =>
      v.integrity !== null &&
      v.source === "marketplace" &&
      ((v.source_detail as { url?: unknown } | null)?.url === url ||
        (v.source_ref.startsWith(`${at.marketplaceId}:`) &&
          typeof (v.source_detail as { url?: unknown } | null)?.url === "string"));
    same = (v) => v.integrity === src.archive.integrity;
  } else {
    const where =
      "git" in src ? gitUrlIdentity(src.git.url, src.git.path) : gitUrlIdentity(at.url, src.path);
    const commit = "git" in src ? (src.git.commit?.toLowerCase() ?? at.headCommit) : at.lastCommit;
    if (commit === null) return false;
    fromSource = (v) => {
      const d = gitDetailOf(v);
      return d !== null && gitLocationIdentity(d) === where;
    };
    same = (v) => {
      const d = gitDetailOf(v) as GitDetail;
      return (
        d.commit === commit ||
        (at.treeOid !== null && d.tree !== undefined && d.tree === at.treeOid)
      );
    };
  }
  const candidates = versions.filter(
    (v) => fromSource(v) && (version === null || sameRelease(v.version, version)),
  );
  return candidates.length > 0 && !candidates.some(same);
}

/**
 * The directories of the path entries of a git marketplace's manifest (read leniently: the
 * manifest is validated afterwards), or the root when there is none (a single-plugin repo).
 */
function pathEntryDirs(raw: Uint8Array | undefined, maxBytes: number): string[] {
  if (raw === undefined) return ["."];
  if (raw.byteLength > maxBytes) return [];
  try {
    const plugins = (JSON.parse(new TextDecoder().decode(raw)) as { plugins?: unknown }).plugins;
    if (!Array.isArray(plugins)) return [];
    const dirs = new Set<string>();
    for (const p of plugins) {
      const path = (p as { source?: { path?: unknown } } | null)?.source?.path;
      if (typeof path === "string") dirs.add(normalGitPath(path));
    }
    return [...dirs];
  } catch {
    return [];
  }
}

/** {@link pathEntryDirs} of a Claude Code marketplace (read leniently, like the native one). */
function claudePathEntryDirs(
  raw: Uint8Array,
  maxBytes: number,
  allowInsecureLoopback: boolean,
): string[] {
  if (raw.byteLength > maxBytes) return [];
  try {
    const parsed = parseClaudeMarketplace(JSON.parse(new TextDecoder().decode(raw)), {
      allowInsecureLoopback,
    });
    if ("errors" in parsed) return [];
    const dirs = new Set<string>();
    for (const e of parsed.manifest.plugins) {
      if ("path" in e.source) dirs.add(normalGitPath(e.source.path));
    }
    return [...dirs];
  } catch {
    return [];
  }
}

/**
 * The one entry of a repository that is a single Claude Code plugin (`.claude-plugin/plugin.json`
 * at the root): named by its `name`, with its description and semver version when it has them.
 */
function claudeSinglePluginEntry(text: string): MarketplaceEntry {
  let m: unknown;
  try {
    m = JSON.parse(text.startsWith("\uFEFF") ? text.slice(1) : text);
  } catch {
    throw new MarketplaceInvalidError(
      `the repository is a single plugin, but its ${CLAUDE_PLUGIN_FILE} is not valid JSON`,
      [],
    );
  }
  const o = (typeof m === "object" && m !== null ? m : {}) as Record<string, unknown>;
  if (typeof o.name !== "string" || !CATALOG_ITEM_NAME_RE.test(o.name)) {
    throw new MarketplaceInvalidError(
      `the repository is a single plugin, but its ${CLAUDE_PLUGIN_FILE} name must match ^[a-z0-9][a-z0-9-]{0,63}$`,
      [],
    );
  }
  const desc = typeof o.description === "string" ? o.description.trim().slice(0, SUMMARY_MAX) : "";
  return {
    name: o.name,
    summary: { en: desc !== "" ? desc : `Claude Code plugin ${o.name}` },
    ...(typeof o.version === "string" &&
      SEMVER_VERSION_RE.test(o.version) && { version: o.version }),
    source: { path: "." },
  };
}

/** A branch-following git entry whose head a refresh resolves. */
type FollowingEntry = MarketplaceEntry & {
  source: { git: { url: string; ref?: string; path?: string } };
};

/**
 * Which entries a refresh resolves the branch head of: git entries without a pinned commit, on a
 * host `marketplaces.allowedHosts` lets through, with a version imported from the same git
 * location (of the entry's release; any, for an entry without a version), at most `max`, by name.
 */
export function headsToResolve(
  entries: readonly MarketplaceEntry[],
  imported: readonly (ImportedAs & { name: string })[],
  config: KernelConfig,
  max: number,
): FollowingEntry[] {
  return entries
    .filter((e): e is FollowingEntry => "git" in e.source && e.source.git.commit === undefined)
    .filter((e) => {
      const host = entrySourceHost(e);
      if (host === undefined || !hostAllowed(host, config)) return false;
      const where = gitUrlIdentity(e.source.git.url, e.source.git.path);
      const version = marketplaceEntryVersion(e);
      return imported.some((v) => {
        const d = gitDetailOf(v);
        return (
          v.name === e.name &&
          d !== null &&
          gitLocationIdentity(d) === where &&
          (version === null || sameRelease(v.version, version))
        );
      });
    })
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, max);
}

/** The host versions (an entry's `minKernel` is judged against them). */
export const HOST_VERSIONS = { kernel: KERNEL_VERSION, sdk: SDK_VERSION } as const;

/** Whether this deployment satisfies the entry's `minKernel`. */
export const entryCompatible = (e: Pick<MarketplaceEntry, "minKernel">): boolean =>
  e.minKernel === undefined || semver.gte(HOST_VERSIONS.kernel, e.minKernel);

/** Whether the marketplace marks the entry deprecated (`deprecated: true` or with a reason). */
export const entryDeprecated = (e: MarketplaceEntry): boolean =>
  marketplaceEntryDeprecation(e) !== null;

/**
 * Refuses importing (or requesting) a deprecated marketplace entry: 409
 * `marketplace.entry_deprecated`, its reason in the message and details.
 */
export function assertEntryNotDeprecated(e: MarketplaceEntry): void {
  const d = marketplaceEntryDeprecation(e);
  if (d === null) return;
  const version = marketplaceEntryVersion(e);
  throw new ApiError(
    "marketplace.entry_deprecated",
    `${e.name}${version !== null ? `@${version}` : ""} is deprecated by its marketplace` +
      `${d.reason !== null ? `: ${d.reason}` : ""}; import another version`,
    [{ entry: e.name, version, reason: d.reason }],
  );
}

/**
 * The form of a marketplace address (spec §5.1): `owner/repo` (expanded to GitHub), an https URL
 * whose path ends in `.git`, or any URL with `form: "git"` is a git repository; anything else
 * (a `.json` URL included) is an http marketplace.json URL. `form` given wins.
 */
export function marketplaceForm(
  url: string,
  form?: MarketplaceForm,
): { form: MarketplaceForm; url: string } {
  if (form === "http") return { form, url };
  const expanded = expandGitUrl(url);
  if (form === "git" || expanded !== url) return { form: "git", url: expanded };
  try {
    if (/\.git\/?$/.test(new URL(url).pathname)) return { form: "git", url };
  } catch {
    // not a URL: checked (and refused) by the caller
  }
  return { form: "http", url };
}

/** The host a git / archive entry downloads from (lower case), undefined for npm / path. */
export function entrySourceHost(e: Pick<MarketplaceEntry, "source">): string | undefined {
  const url =
    "git" in e.source ? e.source.git.url : "archive" in e.source ? e.source.archive.url : undefined;
  if (url === undefined) return undefined;
  try {
    // IPv6 hostnames come bracketed from URL; allowedHosts entries are written without brackets
    return new URL(url).hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  } catch {
    return undefined;
  }
}

/** Whether `marketplaces.allowedHosts` lets an entry download from `host` (empty: any host). */
export function hostAllowed(host: string, config: KernelConfig): boolean {
  const allowed = config.marketplaces.allowedHosts;
  return allowed.length === 0 || allowed.includes(host.toLowerCase());
}

/** Why an entry is not importable from a marketplace of `form`, or undefined when it is. */
export function unimportable(
  e: MarketplaceEntry,
  form: MarketplaceForm,
  config: KernelConfig,
): MarketplaceEntryUnimportable | undefined {
  if ("path" in e.source && form !== "git") return "path_needs_git_marketplace";
  const host = entrySourceHost(e);
  if (host !== undefined && !hostAllowed(host, config)) return "host_not_allowed";
  return undefined;
}

/** What an import needs to know about the marketplace of an entry. */
export interface MarketplaceOfEntry {
  url: string;
  form: MarketplaceForm;
  ref: string | null;
  lastCommit: string | null;
  ownerName: string | null;
  builtin: boolean;
}

/** 来源是否生效：本身启用，official 还要配置没关。 */
export const sourceEffective = (
  row: { builtin: boolean; enabled: boolean },
  config: KernelConfig,
): boolean => row.enabled && (!row.builtin || config.marketplaces.official.enabled);

/**
 * The default entry of a marketplace plugin (`version` `""`: the entry without a version), the
 * same order as the web's market row (`groupMarketplaceEntries`, apps/web/src/lib/catalog.ts):
 * the newest `usable` versioned entry, a stable version before a prerelease; else the entry
 * without a version that is not deprecated; else the newest versioned one that is not deprecated;
 * else the entry without a version; else the newest.
 */
export function pickDefaultEntry<T extends { version: string }>(
  entries: readonly T[],
  o: { usable: (e: T) => boolean; deprecated: (e: T) => boolean },
): T | undefined {
  const versioned = entries
    .filter((e) => e.version !== "")
    .sort((a, b) => newestFirst(a.version, b.version));
  const bare = entries.filter((e) => e.version === "");
  return (
    versioned.find((e) => o.usable(e) && semver.prerelease(e.version) === null) ??
    versioned.find(o.usable) ??
    bare.find((e) => !o.deprecated(e)) ??
    versioned.find((e) => !o.deprecated(e)) ??
    bare[0] ??
    versioned[0]
  );
}

/**
 * Reads a marketplace entry for import: `version` given -> the entry listing that version; omitted
 * -> {@link pickDefaultEntry} over the compatible, importable entries that are not deprecated
 * (a fallback is refused later as incompatible or deprecated). Marketplace missing ->
 * `marketplace.not_found`;
 * marketplace disabled (official offline included), entry or version missing ->
 * `marketplace.entry_not_found`.
 */
export async function loadMarketplaceEntry(
  db: KernelSchemaDb,
  config: KernelConfig,
  sourceId: string,
  name: string,
  version?: string,
): Promise<{
  entry: MarketplaceEntry;
  marketplace: MarketplaceOfEntry;
  /** The overlay of an entry of a Claude Code marketplace. */
  claude?: ClaudeEntryOverlay;
}> {
  const src = await db
    .selectFrom("marketplaces")
    .select(["name", "builtin", "enabled", "url", "form", "ref", "last_commit", "owner_name"])
    .where("id", "=", sourceId)
    .executeTakeFirst();
  if (!src) throw notFound();
  const rows = sourceEffective(src, config)
    ? await db
        .selectFrom("marketplace_entries")
        .select(["version", "entry", "claude"])
        .where("source_id", "=", sourceId)
        .where("name", "=", name)
        .execute()
    : [];
  const entries = rows.map((r) => ({
    version: r.version,
    entry: r.entry as MarketplaceEntry,
    claude: (r.claude as ClaudeEntryOverlay | null) ?? undefined,
  }));
  let pickedRow: (typeof entries)[number] | undefined;
  if (version !== undefined) {
    pickedRow = entries.find((e) => e.version === version);
  } else {
    pickedRow = pickDefaultEntry(entries, {
      // compatible, importable, not deprecated
      usable: (e) =>
        entryCompatible(e.entry) &&
        unimportable(e.entry, src.form, config) === undefined &&
        !entryDeprecated(e.entry),
      deprecated: (e) => entryDeprecated(e.entry),
    });
  }
  const picked = pickedRow?.entry;
  if (!picked) {
    throw new ApiError(
      "marketplace.entry_not_found",
      version !== undefined
        ? `Version ${version} of marketplace entry ${name} not found`
        : `Marketplace entry ${name} not found`,
    );
  }
  return {
    entry: picked,
    ...(pickedRow?.claude !== undefined && { claude: pickedRow.claude }),
    marketplace: {
      url: src.url,
      form: src.form,
      ref: src.ref,
      lastCommit: src.last_commit,
      ownerName: src.owner_name,
      builtin: src.builtin,
    },
  };
}

/**
 * Marketplaces (D16 / C25 / C26, `/api/v1/admin/marketplaces/*`, super admins only): the official
 * marketplace (config `marketplaces.official.*`, synced at startup into the marketplace with id
 * `official`) and custom marketplaces (PG, optional token in secrets). A refresh (maintenance
 * job `catalogs-refresh` every `marketplaces.refreshIntervalMinutes` minutes, or manual) tries the main
 * URL and then the mirrors with If-None-Match; on success it replaces that marketplace's cached
 * entries as a whole, when all fail (an invalid manifest included) it keeps the previous ones with
 * status `error`. A status change audits `marketplace.refreshed` and logs once. Stateless, shared
 * by every replica.
 */
@Injectable()
export class MarketplacesService implements OnModuleDestroy {
  /** Operation owners of the running refreshes, closed when the service stops. */
  private readonly transport = new FetchOwners();

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    /** The super admin lock (identity/super-admin.ts): joins the caller's transaction. */
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(CatalogSourceLock) private readonly sourceLock: CatalogSourceLock,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  onModuleDestroy(): void {
    this.transport.close();
  }

  /** The kernel-schema handle of the current context (the transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * Creates / updates the official marketplace from config (name, URL, its form per
   * {@link marketplaceForm}, mirrors; the admin's enable switch is left alone). Called by every
   * replica at start; idempotent. A changed URL or form drops the ETag and the last git commit, so
   * the next refresh reads everything (the entries stay until then). A git URL with mirrors is a
   * config error (the config schema refuses it first; checked again here for configs built
   * without the schema).
   */
  async syncOfficialFromConfig(): Promise<void> {
    const o = this.config.get().marketplaces.official;
    const { form, url } = marketplaceForm(o.url);
    if (form === "git" && o.mirrors.length > 0) {
      throw new ConfigError(
        "invalid configuration:\n  - marketplaces.official.mirrors: a git marketplace has no mirrors (point marketplaces.official.url at a mirror repository instead)",
      );
    }
    const mirrors = JSON.stringify(o.mirrors);
    const same = sql<boolean>`marketplaces.url = excluded.url AND marketplaces.form = excluded.form`;
    await this.db
      .insertInto("marketplaces")
      .values({
        id: OFFICIAL_MARKETPLACE_ID,
        name: OFFICIAL_MARKETPLACE_NAME,
        url,
        form,
        mirrors,
        builtin: true,
        enabled: true,
      })
      .onConflict((oc) =>
        oc.column("id").doUpdateSet({
          name: OFFICIAL_MARKETPLACE_NAME,
          url,
          form,
          // the official marketplace follows the remote HEAD
          ref: null,
          mirrors,
          builtin: true,
          etag: sql<string | null>`CASE WHEN ${same} THEN marketplaces.etag ELSE NULL END`,
          last_commit: sql<
            string | null
          >`CASE WHEN ${same} THEN marketplaces.last_commit ELSE NULL END`,
        }),
      )
      .execute();
  }

  /**
   * Upserts the marketplaces of the extra bootstrap manifest (spec 2026-11-20 §5): one row
   * `config:<name>` each with `managed = 'config'`; name, URL (its form per
   * {@link marketplaceForm}), ref and username follow the file, the admin's enable switch is left
   * alone, and a changed URL, form or ref drops the ETag and the last commit. The token stays in
   * `marketplaces.tokens[name]`, never in the secrets table (a token an admin set while the row
   * was demoted is deleted when it becomes managed again). A managed row whose name left the
   * file is kept as an ordinary custom marketplace (`managed = NULL`, so no token). Called by
   * every replica at start; idempotent. An invalid entry -> {@link ConfigError}, nothing written.
   * `undefined` (this process has no extra manifest) writes nothing and demotes nothing: such a
   * process may have read no managed row before another replica's sync committed (ruling R16), so
   * only a configured extra manifest (an empty one included) removes a marketplace. Returns the
   * names of the rows it demoted.
   */
  @Transactional()
  async syncExtraFromConfig(
    marketplaces: readonly BootstrapExtraMarketplace[] | undefined,
  ): Promise<string[]> {
    if (marketplaces === undefined) return [];
    const rows = marketplaces
      .map((m) => this.extraMarketplaceRow(m))
      // one lock order for every replica
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const ids = rows.map((r) => r.id);
    if (new Set(ids).size !== ids.length) {
      throw new ConfigError(
        "invalid configuration:\n  - bootstrap.extraManifest: marketplace names must be unique",
      );
    }
    const t = this.db;
    const same = sql<boolean>`marketplaces.url = excluded.url AND marketplaces.form = excluded.form AND marketplaces.ref IS NOT DISTINCT FROM excluded.ref`;
    for (const r of rows) {
      await t
        .insertInto("marketplaces")
        .values({ ...r, mirrors: "[]", builtin: false, enabled: true, managed: "config" })
        .onConflict((oc) =>
          oc.column("id").doUpdateSet({
            name: r.name,
            url: r.url,
            form: r.form,
            ref: r.ref,
            username: r.username,
            mirrors: "[]",
            builtin: false,
            managed: "config",
            etag: sql<string | null>`CASE WHEN ${same} THEN marketplaces.etag ELSE NULL END`,
            last_commit: sql<
              string | null
            >`CASE WHEN ${same} THEN marketplaces.last_commit ELSE NULL END`,
          }),
        )
        .execute();
      // A managed row's token lives only in the config: drop one an admin set while the row was
      // demoted, so it never follows the file's URL to another origin
      await this.secrets().delete(DEPLOYMENT_SECRETS_ORG, tokenKey(r.id));
    }
    let gone = t.updateTable("marketplaces").set({ managed: null }).where("managed", "=", "config");
    if (ids.length > 0) gone = gone.where("id", "not in", ids);
    const demoted = await gone.returning("name").execute();
    for (const r of rows) await this.backfillBootstrapItems(r.id);
    return demoted.map((d) => d.name).sort();
  }

  /**
   * Names the managed marketplace on the platform items the bootstrap step imported from it before
   * its row existed (`capybara bootstrap` runs before the first start, and `marketplace_id` is a
   * foreign key): a live item without a marketplace whose latest version came from the bootstrap
   * with a `source_ref` of `<id>:…` (a git entry of that marketplace). Then the catalog tracks its
   * updates like an import from the marketplace. Idempotent.
   */
  private async backfillBootstrapItems(id: string): Promise<void> {
    const prefix = `${id.replace(/[\\%_]/g, (c) => `\\${c}`)}:%`;
    await this.db
      .updateTable("catalog_items as i")
      .set({ marketplace_id: id })
      .where("i.owner_org_id", "is", null)
      .where("i.marketplace_id", "is", null)
      .where("i.deleted_at", "is", null)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("catalog_item_versions as v")
            .select("v.item_id")
            .whereRef("v.item_id", "=", "i.id")
            .whereRef("v.version", "=", "i.latest_version")
            .where("v.source", "=", "bootstrap")
            .where("v.source_ref", "like", prefix),
        ),
      )
      .execute();
  }

  /** The row of one extra-manifest marketplace, checked as an admin add is (else ConfigError). */
  private extraMarketplaceRow(m: BootstrapExtraMarketplace): {
    id: string;
    name: string;
    url: string;
    form: MarketplaceForm;
    ref: string | null;
    username: string | null;
  } {
    const bad = (what: string) =>
      new ConfigError(`invalid configuration:\n  - bootstrap.extraManifest marketplaces: ${what}`);
    if (!CATALOG_ITEM_NAME_RE.test(m.name)) {
      throw bad(`name ${JSON.stringify(m.name)} must match ^[a-z0-9][a-z0-9-]{0,63}$`);
    }
    if (m.username !== undefined && m.username !== "" && !GIT_USERNAME_RE.test(m.username)) {
      throw bad(`${m.name}: username must match ^[A-Za-z0-9._-]{1,64}$`);
    }
    const { form, url } = marketplaceForm(m.url);
    const ref = m.ref ?? null;
    try {
      this.checkUrls(url, []);
      this.checkGitFields(form, ref, []);
    } catch (e) {
      if (e instanceof ApiError) throw bad(`${m.name}: ${e.message}`);
      throw e;
    }
    return {
      id: `${CONFIG_MARKETPLACE_PREFIX}${m.name}`,
      name: m.name,
      url,
      form,
      ref,
      username: m.username === undefined || m.username === "" ? null : m.username,
    };
  }

  /** 全部来源（official 在前，其余按创建时间）。 */
  async list(): Promise<MarketplaceView[]> {
    const rows = (await this.db
      .selectFrom("marketplaces")
      .selectAll()
      .orderBy("builtin", "desc")
      .orderBy("created_at")
      .orderBy("id")
      .execute()) as unknown as SourceRow[];
    return this.views(rows);
  }

  async get(id: string): Promise<MarketplaceView> {
    const row = (await this.db
      .selectFrom("marketplaces")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst()) as unknown as SourceRow | undefined;
    if (!row) throw notFound();
    return (await this.views([row]))[0] as MarketplaceView;
  }

  /**
   * Adds a custom marketplace (audit `marketplace.added`). URL and mirrors must be https,
   * without user info. The form follows {@link marketplaceForm}; a git marketplace may name a `ref`
   * (branch or tag, default the remote HEAD) and has no mirrors.
   */
  async add(
    actor: string,
    input: {
      name: string;
      url: string;
      form?: MarketplaceForm;
      ref?: string;
      mirrors?: string[];
      token?: string;
      /** The Basic auth username of the git token (empty: the default `x-access-token`). */
      username?: string;
    },
    opts: ActorOpts = {},
  ): Promise<MarketplaceView> {
    const name = this.checkName(input.name);
    const { form, url } = marketplaceForm(input.url, input.form);
    this.checkUrls(url, input.mirrors ?? []);
    this.checkGitFields(form, input.ref ?? null, input.mirrors ?? []);
    if (input.token !== undefined) this.checkToken(input.token);
    const username = this.checkUsername(input.username);
    const id = randomUUID();
    await this.writeAdd(actor, id, { ...input, name, form, url, username }, opts);
    return this.get(id);
  }

  /**
   * The read-only checks of {@link add}, for the `Platform` tool's precheck (before the card): the
   * name, URL and git fields as `add` checks them (throws `validation_failed`), then the source
   * that has the same URL and ref already, if any (adding a duplicate is allowed; the tool points
   * the agent at the existing source instead).
   */
  async checkAdd(input: {
    name: string;
    url: string;
    ref?: string;
  }): Promise<{ id: string; name: string } | null> {
    this.checkName(input.name);
    const { form, url } = marketplaceForm(input.url);
    this.checkUrls(url, []);
    this.checkGitFields(form, input.ref ?? null, []);
    const same = await this.db
      .selectFrom("marketplaces")
      .select(["id", "name"])
      .where("url", "=", url)
      .where("ref", input.ref === undefined ? "is" : "=", input.ref ?? null)
      .executeTakeFirst();
    return same ?? null;
  }

  @Transactional()
  private async writeAdd(
    actor: string,
    id: string,
    input: {
      name: string;
      url: string;
      form: MarketplaceForm;
      ref?: string;
      mirrors?: string[];
      token?: string;
      username: string | null;
    },
    opts: ActorOpts,
  ): Promise<void> {
    const { name, url, form } = input;
    const t = this.db;
    await this.adminLock.lockAndAuthorize(actor);
    await t
      .insertInto("marketplaces")
      .values({
        id,
        name,
        url,
        form,
        ref: input.ref ?? null,
        mirrors: JSON.stringify(input.mirrors ?? []),
        builtin: false,
        enabled: true,
        username: input.username,
        created_by: actor,
      })
      .execute();
    if (input.token !== undefined) {
      await this.secrets().set(DEPLOYMENT_SECRETS_ORG, tokenKey(id), input.token);
    }
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      action: "marketplace.added",
      target: id,
      detail: {
        name,
        url,
        form,
        ...(input.ref !== undefined && { ref: input.ref }),
        mirrors: input.mirrors ?? [],
        ...(input.username !== null && { username: input.username }),
        hasToken: input.token !== undefined,
        ...opts.auditDetail,
      },
    });
  }

  /**
   * Updates a custom marketplace (audit `marketplace.updated`, listing the changed fields, the
   * token's value never recorded; not written when unchanged). `token: null` clears the token,
   * `username: null` or `""` the username. Official only takes `enabled`, any other field ->
   * `marketplace.builtin`; a config-managed marketplace likewise -> `marketplace.config_managed`.
   * Changing the URL, form or ref clears the ETag and the last commit (the next refresh reads
   * everything again); a new URL gets its form from {@link marketplaceForm} unless `form` is
   * given. `ref: null` follows the remote HEAD. Switching the form clears the other form's field
   * (the ref when becoming http, the mirrors when becoming git) unless the patch sets it.
   */
  async update(
    actor: string,
    id: string,
    patch: {
      name?: string;
      url?: string;
      form?: MarketplaceForm;
      ref?: string | null;
      mirrors?: string[];
      enabled?: boolean;
      token?: string | null;
      username?: string | null;
    },
    opts: ActorOpts = {},
  ): Promise<MarketplaceView> {
    const name = patch.name !== undefined ? this.checkName(patch.name) : undefined;
    await this.writeUpdate(actor, id, name, patch, opts);
    return this.get(id);
  }

  @Transactional()
  private async writeUpdate(
    actor: string,
    id: string,
    name: string | undefined,
    patch: {
      url?: string;
      form?: MarketplaceForm;
      ref?: string | null;
      mirrors?: string[];
      enabled?: boolean;
      token?: string | null;
      username?: string | null;
    },
    opts: ActorOpts,
  ): Promise<void> {
    const t = this.db;
    await this.adminLock.lockAndAuthorize(actor);
    const row = (await t
      .selectFrom("marketplaces")
      .selectAll()
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst()) as unknown as SourceRow | undefined;
    if (!row) throw notFound();
    const editsMore =
      name !== undefined ||
      patch.url !== undefined ||
      patch.form !== undefined ||
      patch.ref !== undefined ||
      patch.mirrors !== undefined ||
      patch.token !== undefined ||
      patch.username !== undefined;
    if (row.builtin && editsMore) throw builtinErr("changed");
    if (row.managed === "config" && editsMore) throw configManagedErr("changed");
    const target =
      patch.url !== undefined || patch.form !== undefined
        ? marketplaceForm(patch.url ?? row.url, patch.form)
        : { form: row.form, url: row.url };
    // Switching form clears the other form's fields unless the patch sets them: the ref when
    // becoming http, the mirrors when becoming git
    const switched = target.form !== row.form;
    const ref =
      patch.ref !== undefined ? patch.ref : switched && target.form === "http" ? null : row.ref;
    const mirrors = patch.mirrors ?? (switched && target.form === "git" ? [] : row.mirrors);
    this.checkUrls(target.url, mirrors);
    this.checkGitFields(target.form, ref, mirrors);
    if (typeof patch.token === "string") this.checkToken(patch.token);
    const username =
      patch.username === undefined ? row.username : this.checkUsername(patch.username ?? undefined);
    const changed: string[] = [];
    const set: Record<string, unknown> = {};
    if (name !== undefined && name !== row.name) {
      set.name = name;
      changed.push("name");
    }
    if (target.url !== row.url) {
      set.url = target.url;
      changed.push("url");
    }
    if (target.form !== row.form) {
      set.form = target.form;
      changed.push("form");
    }
    if (ref !== row.ref) {
      set.ref = ref;
      changed.push("ref");
    }
    if (set.url !== undefined || set.form !== undefined || set.ref !== undefined) {
      set.etag = null;
      set.last_commit = null;
    }
    if (JSON.stringify(mirrors) !== JSON.stringify(row.mirrors)) {
      set.mirrors = JSON.stringify(mirrors);
      changed.push("mirrors");
    }
    if (username !== row.username) {
      set.username = username;
      changed.push("username");
    }
    if (patch.enabled !== undefined && patch.enabled !== row.enabled) {
      set.enabled = patch.enabled;
      changed.push("enabled");
    }
    if (Object.keys(set).length > 0) {
      await t.updateTable("marketplaces").set(set).where("id", "=", id).execute();
    }
    if (patch.token !== undefined) {
      const secrets = this.secrets();
      const had = (await secrets.get(DEPLOYMENT_SECRETS_ORG, tokenKey(id))) !== null;
      if (patch.token === null) {
        if (had) {
          await secrets.delete(DEPLOYMENT_SECRETS_ORG, tokenKey(id));
          changed.push("token");
        }
      } else {
        await secrets.set(DEPLOYMENT_SECRETS_ORG, tokenKey(id), patch.token);
        changed.push("token");
      }
    }
    if (changed.length === 0) return;
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      action: "marketplace.updated",
      target: id,
      detail: {
        changed,
        ...(set.enabled !== undefined && { enabled: set.enabled }),
        ...(set.url !== undefined && { url: set.url }),
        ...(set.form !== undefined && { form: set.form }),
        ...(set.ref !== undefined && { ref: set.ref }),
        ...(set.username !== undefined && { username: set.username }),
        ...opts.auditDetail,
      },
    });
  }

  /**
   * Deletes a custom marketplace (audit `marketplace.removed`): its cached entries and token
   * are deleted; imported catalog items are kept (their marketplace becomes null). Official can
   * only be disabled -> `marketplace.builtin`; a config-managed one ->
   * `marketplace.config_managed`.
   */
  @Transactional()
  async remove(actor: string, id: string, opts: ActorOpts = {}): Promise<void> {
    const t = this.db;
    await this.adminLock.lockAndAuthorize(actor);
    const row = await t
      .selectFrom("marketplaces")
      .select(["builtin", "managed", "name", "url"])
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound();
    if (row.builtin) throw builtinErr("deleted");
    if (row.managed === "config") throw configManagedErr("deleted");
    await t.deleteFrom("marketplaces").where("id", "=", id).execute();
    await this.secrets().delete(DEPLOYMENT_SECRETS_ORG, tokenKey(id));
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      action: "marketplace.removed",
      target: id,
      detail: { name: row.name, url: row.url, ...opts.auditDetail },
    });
  }

  /**
   * Refreshes one marketplace: the main URL, then the mirrors (with If-None-Match, at most
   * `marketplaces.maxIndexBytes`); 304 keeps the entries, a valid 200 replaces them as a whole; when all
   * fail the old entries are kept with status `error`. A disabled marketplace -> 409 `conflict`.
   * A status change audits `marketplace.refreshed {from, to}` (a periodic refresh has no actor) and
   * logs once. If the URL / mirrors changed during the fetch: the result is discarded and nothing is
   * written (M-1).
   * `throwOnError` (manual refresh): after recording the status, a failure throws 502 —
   * `marketplace.invalid` when some URL returned an invalid manifest, else `marketplace.fetch_failed`
   * (the message gives each URL's failure).
   */
  refresh(
    id: string,
    signal: AbortSignal,
    actor?: string,
    opts: ActorOpts & { throwOnError?: boolean } = {},
  ): Promise<MarketplaceView> {
    // one owner per refresh: the manifest, Git, heads and icons share it under this
    // marketplace's credential, and it closes when the refresh settles
    return this.transport.run((fetch) => this.refreshWith(fetch, id, signal, actor, opts));
  }

  private async refreshWith(
    fetch: KernelFetch,
    id: string,
    signal: AbortSignal,
    actor: string | undefined,
    opts: ActorOpts & { throwOnError?: boolean },
  ): Promise<MarketplaceView> {
    const config = this.config.get();
    const row = (await this.db
      .selectFrom("marketplaces")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst()) as unknown as SourceRow | undefined;
    if (!row) throw notFound();
    if (!sourceEffective(row, config)) {
      throw new ApiError(
        "conflict",
        row.builtin && !config.marketplaces.official.enabled
          ? "The official marketplace is disabled by marketplaces.official.enabled (offline mode)"
          : "This marketplace is disabled; enable it before refreshing",
      );
    }
    const creds = await this.credentialsOf(row);
    const token = creds.token;
    const tokenOrigin = new URL(row.url).origin;
    const errors: string[] = [];
    // the API code of each failed URL (undefined: an ordinary fetch failure)
    const netCodes = new Set<MarketplaceNetCode | GitSourceError["code"] | undefined>();
    let sawInvalid = false;
    // what the last refused URL names (host, repo, ref), for the error's details
    let lastDetail: Record<string, string> | undefined;
    let outcome: RefreshOutcome;
    if (row.form === "git") {
      try {
        outcome = await this.fetchGit(row, creds, signal, fetch);
      } catch (e) {
        if (!(e instanceof GitSourceError || e instanceof MarketplaceInvalidError)) throw e;
        if (e instanceof MarketplaceInvalidError) sawInvalid = true;
        else {
          netCodes.add(e.netCode ?? e.code);
          lastDetail = gitErrorDetails(e, {
            url: row.url,
            ...(row.ref !== null && { ref: row.ref }),
          });
        }
        errors.push(`${row.url}: ${e.message}`);
      }
    }
    for (const url of row.form === "git" ? [] : [row.url, ...row.mirrors]) {
      if (signal.aborted) break;
      try {
        const r = await fetchMarketplaceManifest(url, {
          etag: row.etag,
          ...(token !== undefined && { token, tokenOrigin }),
          maxBytes: config.marketplaces.maxIndexBytes,
          timeoutMs: MARKETPLACE_FETCH_TIMEOUT_MS,
          net: marketplaceNetPolicy(config),
          signal,
          fetch,
        });
        outcome = r.status === "not_modified" ? "not_modified" : r;
        break;
      } catch (e) {
        if (!(e instanceof MarketplaceFetchError || e instanceof MarketplaceInvalidError)) throw e;
        if (e instanceof MarketplaceInvalidError) sawInvalid = true;
        else {
          netCodes.add(e.code);
          if (e.host !== undefined) lastDetail = { host: e.host };
        }
        errors.push(`${url}: ${e.message}`);
      }
    }
    if (outcome === undefined && errors.length === 0) errors.push("refresh aborted");
    const status: "ok" | "error" = outcome === undefined ? "error" : "ok";
    // the branch heads of imported branch-following git entries (outside the transaction)
    const heads =
      outcome === undefined
        ? new Map<string, { commit: string; tree: string | null }>()
        : await this.resolveHeads(
            id,
            outcome === "not_modified" ? undefined : outcome.manifest.plugins,
            { url: row.url, ...creds },
            signal,
            fetch,
          );
    const lastError = status === "error" ? errors.join("\n").slice(0, MAX_ERROR_CHARS) : null;

    const from = await this.recordRefresh(row, { outcome, heads, status, lastError }, actor, opts);
    if (from === "stale") {
      this.log.info("marketplace changed during refresh; result discarded", { marketplace: id });
      return this.get(id);
    }
    if (outcome !== undefined) {
      // a failed icon never fails the refresh: the entry shows its initial
      try {
        await this.syncIcons(
          row,
          outcome === "not_modified" ? undefined : outcome.icons,
          signal,
          fetch,
        );
        // only now is the commit fully synced: a refresh at it may be not_modified from here on
        if (outcome !== "not_modified" && outcome.commit !== undefined) {
          await this.db
            .updateTable("marketplaces")
            .set({ icons_commit: outcome.commit })
            .where("id", "=", id)
            .where("last_commit", "=", outcome.commit)
            .execute();
        }
      } catch (err) {
        this.log.warn("marketplace icons not updated", { marketplace: id, err });
      }
    }
    if (from !== status) {
      if (status === "error") {
        this.log.warn("marketplace refresh failed", { marketplace: id, error: lastError });
      } else {
        this.log.info("marketplace refreshed", { marketplace: id });
      }
    }
    if (status === "error" && opts.throwOnError) {
      // every URL refused by the same network rule (or the git reader's own code) -> that code,
      // else 502
      const [only] = netCodes;
      const netCode = !sawInvalid && netCodes.size === 1 ? only : undefined;
      throw new ApiError(
        sawInvalid ? "marketplace.invalid" : (netCode ?? "marketplace.fetch_failed"),
        `Marketplace refresh failed; the previous entries are kept. ${lastError ?? ""}`.trim(),
        netCode !== undefined && lastDetail !== undefined ? [lastDetail] : undefined,
      );
    }
    return this.get(id);
  }

  /**
   * Reads a git marketplace (spec §5.1): resolves `ref` (default the remote HEAD); the same commit
   * as the last refresh, whose path icons were stored too (`icons_commit`) -> `not_modified`
   * (nothing else is fetched; a commit whose icons were not stored is read again). Otherwise only
   * what the root needs is read, in this order: `.capybara-plugin/marketplace.json` (at most
   * `marketplaces.maxIndexBytes`, validated like an http manifest); `.claude-plugin/marketplace.json`
   * (a Claude Code marketplace: each entry's component fields and `strict` become its overlay, and
   * entries Capybara cannot store are `skipped`); else a single-plugin repo (the root has
   * `.capybara-plugin/plugin.json`, `.claude-plugin/plugin.json` or `skills/`) becomes one entry
   * with source path `.`, named by plugin.json or, for a skills-only repo, by the repo name
   * (Decision 3). Throws {@link GitSourceError} or {@link MarketplaceInvalidError}.
   */
  private async fetchGit(
    row: SourceRow,
    creds: MarketplaceCredentials,
    signal: AbortSignal,
    fetch: KernelFetch,
  ): Promise<
    | {
        manifest: MarketplaceManifest;
        etag: null;
        commit: string;
        trees: Map<string, string>;
        overlays?: Map<string, ClaudeEntryOverlay>;
        skipped?: { name: string; reason: MarketplaceSkipReason }[];
        icons?: Map<string, Uint8Array>;
      }
    | "not_modified"
  > {
    const config = this.config.get();
    const options: GitOptions = {
      net: marketplaceNetPolicy(config),
      maxBytes: config.packages.maxBytes,
      signal,
      fetch,
      ...(creds.token !== undefined && {
        token: creds.token,
        tokenOrigin: new URL(row.url).origin,
        ...(creds.username !== undefined && { username: creds.username }),
      }),
    };
    const loc = { url: row.url, ...(row.ref !== null && { ref: row.ref }) };
    const commit = await resolveGitCommit(loc, options);
    if (commit === row.last_commit && commit === row.icons_commit) return "not_modified";
    const MANIFEST = ".capybara-plugin/marketplace.json";
    let hasSkills = false;
    const dec = (b: Uint8Array) => new TextDecoder().decode(b);
    const {
      files,
      trees,
      blobs: icons,
    } = await readGitTreeAndOids(
      { url: row.url, commit },
      {
        ...options,
        include: (path, type) => {
          if (path === "skills" && type === "tree") hasSkills = true;
          return (
            path === ".capybara-plugin" ||
            path === MANIFEST ||
            path === PLUGIN_MANIFEST_FILE ||
            path === ".claude-plugin" ||
            path === CLAUDE_MARKETPLACE_FILE ||
            path === CLAUDE_PLUGIN_FILE
          );
        },
        // the directory of every path entry (the root for a single-plugin repo)
        trees: (read) =>
          read.has(MANIFEST) || !read.has(CLAUDE_MARKETPLACE_FILE)
            ? pathEntryDirs(read.get(MANIFEST), config.marketplaces.maxIndexBytes)
            : claudePathEntryDirs(
                read.get(CLAUDE_MARKETPLACE_FILE) as Uint8Array,
                config.marketplaces.maxIndexBytes,
                config.marketplaces.allowInsecureLoopback,
              ),
        // the icon files the entries name (a Claude Code marketplace names none)
        blobs: {
          paths: (read) =>
            read.has(MANIFEST) || !read.has(CLAUDE_MARKETPLACE_FILE)
              ? gitIconPaths(
                  read,
                  MANIFEST,
                  config.marketplaces.maxIndexBytes,
                  MARKETPLACE_ICON_FETCHES_MAX,
                )
              : [],
          maxBytes: MARKETPLACE_ICON_MAX_BYTES,
        },
      },
    );
    const raw = files.get(MANIFEST);
    const claudeRaw = files.get(CLAUDE_MARKETPLACE_FILE);
    let manifest: MarketplaceManifest;
    if (raw === undefined && claudeRaw !== undefined) {
      if (claudeRaw.byteLength > config.marketplaces.maxIndexBytes) {
        throw new MarketplaceInvalidError(
          `${CLAUDE_MARKETPLACE_FILE} is larger than ${config.marketplaces.maxIndexBytes} bytes`,
          [],
        );
      }
      let json: unknown;
      try {
        json = JSON.parse(dec(claudeRaw));
      } catch {
        throw new MarketplaceInvalidError(`${CLAUDE_MARKETPLACE_FILE} is not valid JSON`, []);
      }
      const parsed = parseClaudeMarketplace(json, {
        allowInsecureLoopback: config.marketplaces.allowInsecureLoopback,
      });
      if ("errors" in parsed) {
        throw new MarketplaceInvalidError(
          `${CLAUDE_MARKETPLACE_FILE} is not a valid Claude Code marketplace: ${parsed.errors.join("; ")}`,
          parsed.errors,
        );
      }
      return {
        manifest: parsed.manifest,
        etag: null,
        commit,
        trees,
        overlays: parsed.overlays,
        skipped: parsed.skipped,
      };
    }
    if (raw !== undefined) {
      if (raw.byteLength > config.marketplaces.maxIndexBytes) {
        throw new MarketplaceInvalidError(
          `${MANIFEST} is larger than ${config.marketplaces.maxIndexBytes} bytes`,
          [],
        );
      }
      let json: unknown;
      try {
        json = JSON.parse(dec(raw));
      } catch {
        throw new MarketplaceInvalidError(`${MANIFEST} is not valid JSON`, []);
      }
      const parsed = parseMarketplaceManifest(json, {
        allowInsecureLoopback: config.marketplaces.allowInsecureLoopback,
      });
      if ("errors" in parsed) {
        throw new MarketplaceInvalidError(
          `${MANIFEST} is not a valid marketplace.json: ${parsed.errors.slice(0, 5).join("; ")}`,
          parsed.errors,
        );
      }
      manifest = parsed;
    } else {
      const pj = files.get(PLUGIN_MANIFEST_FILE);
      let entry: MarketplaceEntry;
      if (pj !== undefined) {
        const m = parsePluginManifest(withoutRemovedManifestFields(dec(pj)));
        if ("errors" in m) {
          throw new MarketplaceInvalidError(
            `the repository is a single plugin, but its ${PLUGIN_MANIFEST_FILE} is invalid: ${m.errors.slice(0, 5).join("; ")}`,
            m.errors,
          );
        }
        const d = pluginDescription(m.description);
        entry = {
          name: m.name,
          summary: {
            en: d.en.slice(0, SUMMARY_MAX),
            ...(d.zh !== undefined && { zh: d.zh.slice(0, SUMMARY_MAX) }),
          },
          ...(m.displayName !== undefined && { displayName: m.displayName }),
          // the plugin's own icon, read from the same commit
          ...(m.icon !== undefined && { icon: `./${normalGitPath(m.icon)}` }),
          version: m.version,
          source: { path: "." },
        };
      } else if (files.has(CLAUDE_PLUGIN_FILE)) {
        entry = claudeSinglePluginEntry(dec(files.get(CLAUDE_PLUGIN_FILE) as Uint8Array));
      } else if (hasSkills) {
        const name = pluginNameFrom(
          new URL(row.url).pathname
            .split("/")
            .filter((p) => p !== "")
            .pop() ?? "plugin",
        );
        entry = { name, summary: { en: `Skills of ${name}` }, source: { path: "." } };
      } else {
        throw new MarketplaceInvalidError(
          `the repository has no ${MANIFEST} or ${CLAUDE_MARKETPLACE_FILE} and is not a plugin (no ${PLUGIN_MANIFEST_FILE}, ${CLAUDE_PLUGIN_FILE} or skills/ at the root)`,
          [],
        );
      }
      manifest = { schemaVersion: 1, name: row.name, plugins: [entry] };
    }
    return { manifest, etag: null, commit, trees, icons };
  }

  /**
   * Resolves the branch heads of the entries {@link headsToResolve} picks (at most
   * {@link MARKETPLACE_HEADS_MAX} per refresh), each through the network rules with the fetch
   * timeout; the token goes only to the marketplace URL's origin. For an entry with a path whose
   * head is not a commit already imported from it, the head is fetched too, for the tree oid of
   * that directory (equal oids: unchanged although the repo moved). A failed lookup leaves the
   * entry unknown (never fails the refresh). Returns `name\0version` -> head.
   */
  private async resolveHeads(
    id: string,
    fresh: MarketplaceEntry[] | undefined,
    m: { url: string } & MarketplaceCredentials,
    signal: AbortSignal,
    fetch: KernelFetch,
  ): Promise<Map<string, { commit: string; tree: string | null }>> {
    const config = this.config.get();
    const listed =
      fresh ??
      (
        await this.db
          .selectFrom("marketplace_entries")
          .select("entry")
          .where("source_id", "=", id)
          .execute()
      ).map((r) => r.entry as MarketplaceEntry);
    const out = new Map<string, { commit: string; tree: string | null }>();
    const names = [...new Set(listed.filter((e) => "git" in e.source).map((e) => e.name))];
    if (names.length === 0) return out;
    const imported = await this.db
      .selectFrom("catalog_items as i")
      .innerJoin("catalog_item_versions as v", "v.item_id", "i.id")
      .select(["i.name", "v.version", "v.source", "v.source_ref", "v.integrity", "v.source_detail"])
      .where("i.deleted_at", "is", null)
      .where("i.name", "in", names)
      .execute();
    const todo = headsToResolve(listed, imported, config, MARKETPLACE_HEADS_MAX);
    const timeoutMs = MARKETPLACE_FETCH_TIMEOUT_MS;
    const queue = [...todo];
    await Promise.all(
      Array.from({ length: Math.min(HEADS_CONCURRENCY, queue.length) }, async () => {
        for (let e = queue.shift(); e !== undefined; e = queue.shift()) {
          if (signal.aborted) return;
          const git = e.source.git;
          // abort-any(rare): once per git head resolve on a marketplace refresh
          const options: GitOptions = {
            net: marketplaceNetPolicy(config),
            maxBytes: config.packages.maxBytes,
            signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
            fetch,
            ...(m.token !== undefined && {
              token: m.token,
              tokenOrigin: new URL(m.url).origin,
              ...(m.username !== undefined && { username: m.username }),
            }),
          };
          try {
            const commit = await resolveGitCommit(
              { url: git.url, ...(git.ref !== undefined && { ref: git.ref }) },
              options,
            );
            const dir = normalGitPath(git.path);
            const known = imported.some(
              (v) => v.name === e.name && gitCommitOf(v.source_detail) === commit,
            );
            let tree: string | null = null;
            if (dir !== "." && !known) {
              const read = await readGitTreeAndOids(
                { url: git.url, commit },
                { ...options, include: () => false, trees: () => [dir] },
              );
              tree = read.trees.get(dir) ?? null;
            }
            out.set(`${e.name}\0${marketplaceEntryVersion(e) ?? ""}`, { commit, tree });
          } catch (err) {
            // a head lookup never fails the refresh: that entry stays unknown
            this.log.warn("cannot resolve the branch head of a marketplace entry", {
              marketplace: id,
              entry: e.name,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }),
    );
    return out;
  }

  /**
   * Brings the marketplace's stored icons (`marketplace_icons`) in line with its stored entries
   * after a refresh (outside any transaction: downloads first, then one short write). A repository
   * path (git marketplaces) is taken from `fresh`, the files of the commit just read, and kept as
   * stored when the commit did not change (`fresh` undefined). A URL is downloaded only when it is
   * not stored yet (its content is treated as fixed), at most {@link MARKETPLACE_ICON_FETCHES_MAX}
   * per refresh, under the marketplace network rules and `marketplaces.allowedHosts`, never with
   * the token. A failed download is remembered (`marketplace_icon_failures`) and retried only after
   * {@link MARKETPLACE_ICON_RETRY_MS}, URLs never tried first, so broken URLs never starve the
   * cap. An icon that is missing, too large or not a real svg / png is skipped and logged; icons
   * (and failures) no entry names any more are deleted.
   */
  private async syncIcons(
    row: SourceRow,
    fresh: Map<string, Uint8Array> | undefined,
    signal: AbortSignal,
    fetch: KernelFetch,
  ): Promise<void> {
    const config = this.config.get();
    const entries = await this.db
      .selectFrom("marketplace_entries")
      .select("entry")
      .where("source_id", "=", row.id)
      .execute();
    const { paths, urls } = wantedIcons(
      entries.map((r) => r.entry as MarketplaceEntry),
      row.form,
    );
    const have = new Set(
      (
        await this.db
          .selectFrom("marketplace_icons")
          .select("ref")
          .where("source_id", "=", row.id)
          .execute()
      ).map((r) => r.ref),
    );
    // the URLs that failed before, oldest failure first, and whether their backoff is over
    const failures = await this.db
      .selectFrom("marketplace_icon_failures")
      .select([
        "ref",
        sql<boolean>`failed_at <= now() - make_interval(secs => ${MARKETPLACE_ICON_RETRY_MS / 1000})`.as(
          "due",
        ),
      ])
      .where("source_id", "=", row.id)
      .orderBy("failed_at")
      .orderBy("ref")
      .execute();
    const failedBefore = new Map(failures.map((f) => [f.ref, f.due]));
    const put: { ref: string; icon: CheckedIcon }[] = [];
    const keep = new Set<string>();
    const problems: { icon: string; problem: string }[] = [];
    for (const ref of paths) {
      if (fresh === undefined) {
        if (have.has(ref)) keep.add(ref);
        continue;
      }
      const data = fresh.get(ref.slice(2));
      const r =
        data === undefined
          ? `${ref} is not a file of at most ${MARKETPLACE_ICON_MAX_BYTES} bytes in the repository`
          : checkMarketplaceIcon(ref, data);
      if (typeof r === "string") problems.push({ icon: ref, problem: r });
      else put.push({ ref, icon: r });
    }
    // IPv6 hostnames come bracketed from URL; allowedHosts entries are written without brackets
    const hostOf = (url: string) => new URL(url).hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
    const neverTried: string[] = [];
    for (const url of urls) {
      if (have.has(url)) {
        keep.add(url);
        continue;
      }
      const host = hostOf(url);
      if (!hostAllowed(host, config)) {
        problems.push({ icon: url, problem: `${host} is not in marketplaces.allowedHosts` });
      } else if (!failedBefore.has(url)) {
        neverTried.push(url);
      }
    }
    // retries after the never-tried URLs, oldest failure first, within the cap
    const retries = failures
      .filter((f) => f.due && urls.has(f.ref) && !have.has(f.ref))
      .map((f) => f.ref)
      .filter((url) => hostAllowed(hostOf(url), config));
    const toFetch = [...neverTried, ...retries].slice(0, MARKETPLACE_ICON_FETCHES_MAX);
    const net = marketplaceNetPolicy(config);
    const queue = [...toFetch];
    const failed: string[] = [];
    await Promise.all(
      Array.from({ length: Math.min(MARKETPLACE_ICON_CONCURRENCY, queue.length) }, async () => {
        for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
          if (signal.aborted) return;
          const r = await fetchMarketplaceIcon(url, { net, signal, fetch });
          if (typeof r === "string") {
            problems.push({ icon: url, problem: r });
            // an aborted refresh says nothing about the URL
            if (!signal.aborted) failed.push(url);
          } else put.push({ ref: url, icon: r });
        }
      }),
    );
    if (problems.length > 0) {
      this.log.warn("marketplace icons skipped", {
        marketplace: row.id,
        count: problems.length,
        problems: problems.slice(0, 5),
      });
    }
    const gone = [...have].filter((ref) => !keep.has(ref) && !put.some((p) => p.ref === ref));
    // failures of URLs now stored or named by no entry
    const cleared = [...failedBefore.keys()].filter(
      (ref) => !urls.has(ref) || put.some((p) => p.ref === ref),
    );
    if (put.length > 0 || gone.length > 0 || failed.length > 0 || cleared.length > 0) {
      await this.writeIcons(row.id, { put, gone, failed, cleared });
    }
  }

  /**
   * Writes a refresh's icons: upserts `put`, deletes `gone`, records the `failed` downloads and
   * forgets the `cleared` failures (see {@link syncIcons}).
   */
  @Transactional()
  private async writeIcons(
    id: string,
    w: {
      put: { ref: string; icon: CheckedIcon }[];
      gone: string[];
      failed: string[];
      cleared: string[];
    },
  ): Promise<void> {
    const t = this.db;
    if (w.gone.length > 0) {
      await t
        .deleteFrom("marketplace_icons")
        .where("source_id", "=", id)
        .where("ref", "in", w.gone)
        .execute();
    }
    for (const { ref, icon } of w.put) {
      const values = {
        sha256: icon.sha256,
        content_type: icon.contentType,
        data: Buffer.from(icon.data),
        fetched_at: sql<Date>`now()` as unknown as Date,
      };
      await t
        .insertInto("marketplace_icons")
        .values({ source_id: id, ref, ...values })
        .onConflict((oc) => oc.columns(["source_id", "ref"]).doUpdateSet(values))
        .execute();
    }
    if (w.cleared.length > 0) {
      await t
        .deleteFrom("marketplace_icon_failures")
        .where("source_id", "=", id)
        .where("ref", "in", w.cleared)
        .execute();
    }
    // sorted: two replicas refreshing at once lock the rows in the same order
    for (const ref of [...w.failed].sort()) {
      await t
        .insertInto("marketplace_icon_failures")
        .values({ source_id: id, ref })
        .onConflict((oc) =>
          oc.columns(["source_id", "ref"]).doUpdateSet({
            failed_at: sql<Date>`now()` as unknown as Date,
            attempts: sql<number>`marketplace_icon_failures.attempts + 1`,
          }),
        )
        .execute();
    }
  }

  /**
   * A stored marketplace icon by its sha256 (the address the entries carry); not stored ->
   * `catalog.icon_not_found`. Read from PG, never from the network. `browsable` (the org route):
   * the marketplace must also be one the org browse lists (effective), else not found.
   */
  async icon(
    id: string,
    sha256: string,
    opts: { browsable?: boolean } = {},
  ): Promise<{ contentType: "image/svg+xml" | "image/png"; data: Uint8Array }> {
    if (opts.browsable) {
      // the org browse lists enabled marketplaces only (official also needs the config on)
      const m = await this.db
        .selectFrom("marketplaces")
        .select(["builtin", "enabled"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!m || !sourceEffective(m, this.config.get())) {
        throw new ApiError("catalog.icon_not_found", "This marketplace has no such icon");
      }
    }
    const row = /^[0-9a-f]{64}$/.test(sha256)
      ? await this.db
          .selectFrom("marketplace_icons")
          .select(["content_type", "data"])
          .where("source_id", "=", id)
          .where("sha256", "=", sha256)
          .limit(1)
          .executeTakeFirst()
      : undefined;
    if (!row) throw new ApiError("catalog.icon_not_found", "This marketplace has no such icon");
    // checked again on read, like a catalog icon (`readCatalogIcon`): PG may have been changed
    const data = new Uint8Array(row.data);
    const checked = checkMarketplaceIcon(
      row.content_type === "image/svg+xml" ? "icon.svg" : "icon.png",
      data,
    );
    if (typeof checked === "string") {
      throw new ApiError("internal", `Stored marketplace icon is invalid: ${checked}`);
    }
    if (checked.sha256 !== sha256) {
      throw new ApiError("internal", "Stored marketplace icon does not match its recorded hash");
    }
    return { contentType: checked.contentType, data };
  }

  /**
   * The git / http credential of a marketplace: none for official; a config-managed one's token
   * from `marketplaces.tokens[name]` (never the secrets table); a custom one's from secrets. The
   * username is the stored one (absent: the default `x-access-token`). Missing -> `{}`.
   */
  async credentials(id: string): Promise<MarketplaceCredentials> {
    const row = await this.db
      .selectFrom("marketplaces")
      .select(["id", "builtin", "managed", "username"])
      .where("id", "=", id)
      .executeTakeFirst();
    return row === undefined ? {} : this.credentialsOf(row);
  }

  private async credentialsOf(
    row: Pick<SourceRow, "id" | "builtin" | "managed" | "username">,
  ): Promise<MarketplaceCredentials> {
    if (row.builtin) return {};
    const token =
      row.managed === "config"
        ? this.configToken(row.id)
        : ((await this.secrets().get(DEPLOYMENT_SECRETS_ORG, tokenKey(row.id))) ?? undefined);
    return {
      ...(token !== undefined && { token }),
      ...(row.username !== null && { username: row.username }),
    };
  }

  /** The `marketplaces.tokens` entry of a config-managed marketplace (`config:<name>`). */
  private configToken(id: string): string | undefined {
    if (!id.startsWith(CONFIG_MARKETPLACE_PREFIX)) return undefined;
    const tokens = this.config.get().marketplaces.tokens;
    const name = id.slice(CONFIG_MARKETPLACE_PREFIX.length);
    return Object.hasOwn(tokens, name) ? tokens[name] : undefined;
  }

  /** Refreshes every effective marketplace (maintenance job `catalogs-refresh`), one failing not stopping the rest. */
  async refreshAll(signal: AbortSignal): Promise<void> {
    const config = this.config.get();
    const rows = await this.db
      .selectFrom("marketplaces")
      .select(["id", "builtin", "enabled"])
      .orderBy("id")
      .execute();
    for (const r of rows) {
      if (signal.aborted) return;
      if (!sourceEffective(r, config)) continue;
      try {
        await this.refresh(r.id, signal);
      } catch (err) {
        this.log.error("marketplace refresh crashed", { marketplace: r.id, err });
      }
    }
  }

  /**
   * Browses entries (enabled marketplaces only): filtered by marketplace, `q` matches a substring of
   * the name / npm package name / summary (case-insensitive). Ordered by name, version (newest
   * first), marketplace, at most {@link MARKETPLACE_ENTRIES_MAX}; `truncated` means there are more
   * (the UI suggests narrowing the filter).
   */
  async entries(
    q: { marketplaceId?: string; q?: string } = {},
    /** The URL of a stored marketplace icon (default: the admin route). */
    iconUrl: (sourceId: string, sha256: string) => string = marketplaceIconUrl,
  ): Promise<{ items: MarketplaceEntryView[]; truncated: boolean }> {
    const config = this.config.get();
    let query = this.db
      .selectFrom("marketplace_entries as e")
      .innerJoin("marketplaces as s", "s.id", "e.source_id")
      .select([
        "e.source_id",
        "e.name",
        "e.version",
        "e.entry",
        "e.head_commit",
        "e.tree_oid",
        "e.claude",
        "s.name as source_name",
        "s.managed as source_managed",
        "s.owner_name as source_owner_name",
        "s.form",
        "s.url",
        "s.last_commit",
      ])
      .where("s.enabled", "=", true)
      .orderBy("e.name")
      .orderBy("e.version", "desc")
      .orderBy("e.source_id")
      .limit(MARKETPLACE_ENTRIES_MAX + 1);
    if (!config.marketplaces.official.enabled) query = query.where("s.builtin", "=", false);
    if (q.marketplaceId !== undefined) query = query.where("e.source_id", "=", q.marketplaceId);
    if (q.q !== undefined && q.q !== "") {
      const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      query = query.where((eb) =>
        eb.or([
          eb("e.name", "ilike", like),
          eb(sql<string>`coalesce(e.npm, '')`, "ilike", like),
          eb(sql<string>`e.entry->'summary'->>'en'`, "ilike", like),
          eb(sql<string>`coalesce(e.entry->'summary'->>'zh', '')`, "ilike", like),
          eb(sql<string>`coalesce(e.entry->'displayName'->>'en', '')`, "ilike", like),
          eb(sql<string>`coalesce(e.entry->'displayName'->>'zh', '')`, "ilike", like),
        ]),
      );
    }
    const fetched = await query.execute();
    const truncated = fetched.length > MARKETPLACE_ENTRIES_MAX;
    const rows = (truncated ? fetched.slice(0, MARKETPLACE_ENTRIES_MAX) : fetched).sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        bySemverDescOrNone(a.version, b.version) ||
        a.source_id.localeCompare(b.source_id),
    );
    if (rows.length === 0) return { items: [], truncated: false };
    const items = await this.db
      .selectFrom("catalog_items as i")
      .leftJoin("catalog_item_versions as v", "v.item_id", "i.id")
      .select([
        "i.id",
        "i.name",
        "v.version",
        "v.source",
        "v.source_ref",
        "v.integrity",
        "v.source_detail",
        "v.imported_at",
      ])
      .where("i.deleted_at", "is", null)
      .where("i.name", "in", [...new Set(rows.map((r) => r.name))])
      .execute();
    const adoptedBy = new Map<
      string,
      { itemId: string; imported: (ImportedAs & { importedAt: Date })[]; versions: string[] }
    >();
    for (const i of items) {
      const a = adoptedBy.get(i.name) ?? { itemId: i.id, imported: [], versions: [] };
      if (i.version !== null) {
        a.imported.push({
          version: i.version,
          source: i.source as string,
          source_ref: i.source_ref as string,
          integrity: i.integrity,
          source_detail: i.source_detail,
          importedAt: i.imported_at as Date,
        });
      }
      adoptedBy.set(i.name, a);
    }
    for (const a of adoptedBy.values()) {
      a.imported.sort(newestFirst);
      a.versions = a.imported.map((v) => v.version);
    }
    const iconRows = await this.db
      .selectFrom("marketplace_icons")
      .select(["source_id", "ref", "sha256"])
      .where("source_id", "in", [...new Set(rows.map((r) => r.source_id))])
      .execute();
    const iconOf = new Map(iconRows.map((i) => [`${i.source_id}\0${i.ref}`, i.sha256]));
    const iconUrlOf = (sourceId: string, ref: string | undefined): string | null => {
      const sha = ref === undefined ? undefined : iconOf.get(`${sourceId}\0${ref}`);
      return sha === undefined ? null : iconUrl(sourceId, sha);
    };
    const views = rows.map((r): MarketplaceEntryView => {
      const e = r.entry as MarketplaceEntry;
      const version = marketplaceEntryVersion(e);
      const compatible = entryCompatible(e);
      const reason = unimportable(e, r.form, config);
      const importable = reason === undefined;
      const adopted = adoptedBy.get(r.name) ?? null;
      const top = adopted?.versions[0];
      return {
        sourceId: r.source_id,
        sourceName: marketplaceLabel({
          name: r.source_name,
          managed: r.source_managed,
          owner_name: r.source_owner_name,
        }),
        name: r.name,
        version,
        summary: e.summary,
        displayName: e.displayName ?? null,
        minKernel: e.minKernel ?? null,
        homepage: e.homepage ?? null,
        permissions: e.permissions ?? null,
        source: e.source,
        deprecated: marketplaceEntryDeprecation(e),
        format: r.claude === null ? "capybara" : "claude-code",
        compatible,
        importable,
        ...(reason !== undefined && { reason }),
        adopted: adopted ? { itemId: adopted.itemId, versions: [...adopted.versions] } : null,
        icon: iconUrlOf(r.source_id, e.icon),
        newerAvailable:
          compatible &&
          !entryDeprecated(e) &&
          version !== null &&
          top !== undefined &&
          compareVersions(version, top) > 0,
        contentChanged:
          adopted !== null &&
          !entryDeprecated(e) &&
          entryContentChanged(
            e,
            {
              marketplaceId: r.source_id,
              headCommit: r.head_commit,
              treeOid: r.tree_oid,
              url: r.url,
              lastCommit: r.last_commit,
            },
            adopted.imported,
          ),
      };
    });
    return { items: views, truncated };
  }

  /**
   * Writes a refresh's result under the marketplace's lock (entries, heads, status, the status
   * change audit); `stale` when the marketplace changed during the fetch (nothing is written).
   */
  @Transactional()
  private async recordRefresh(
    row: SourceRow,
    r: {
      outcome: RefreshOutcome;
      heads: Map<string, { commit: string; tree: string | null }>;
      status: "ok" | "error";
      lastError: string | null;
    },
    actor: string | undefined,
    opts: ActorOpts,
  ): Promise<"stale" | SourceRow["last_status"]> {
    const { id } = row;
    const { outcome, heads, status, lastError } = r;
    await this.sourceLock.lock(id);
    const t = this.db;
    const cur = await t
      .selectFrom("marketplaces")
      .select(["last_status", "url", "mirrors", "form", "ref", "last_commit"])
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!cur) throw notFound();
    // The admin changed the URL / mirrors during the fetch: what we fetched is the old address's
    // content, so write no entries, ETag or status (the next refresh uses the new address)
    if (
      cur.url !== row.url ||
      cur.form !== row.form ||
      cur.ref !== row.ref ||
      // another refresh wrote a commit meanwhile: ours may be older, never move it back
      cur.last_commit !== row.last_commit ||
      JSON.stringify(cur.mirrors) !== JSON.stringify(row.mirrors)
    ) {
      return "stale" as const;
    }
    if (outcome !== undefined && outcome !== "not_modified") {
      await this.replaceEntries(id, outcome.manifest.plugins, outcome.trees, outcome.overlays);
    }
    if (outcome !== undefined) {
      // heads not resolved this time are unknown again (never a stale head)
      await t
        .updateTable("marketplace_entries")
        .set({ head_commit: null, tree_oid: null })
        .where("source_id", "=", id)
        .where("head_commit", "is not", null)
        .execute();
    }
    for (const [key, head] of heads) {
      const [name, version] = key.split("\0") as [string, string];
      await t
        .updateTable("marketplace_entries")
        .set({ head_commit: head.commit, tree_oid: head.tree })
        .where("source_id", "=", id)
        .where("name", "=", name)
        .where("version", "=", version)
        .execute();
    }
    await t
      .updateTable("marketplaces")
      .set({
        last_status: status,
        last_error: lastError,
        last_refreshed_at: sql<Date>`now()` as unknown as Date,
        ...(outcome !== undefined &&
          outcome !== "not_modified" && {
            etag: outcome.etag,
            last_commit: outcome.commit ?? null,
            owner_name: outcome.manifest.owner?.name ?? null,
            skipped: JSON.stringify(outcome.skipped ?? []),
          }),
      })
      .where("id", "=", id)
      .execute();
    if (cur.last_status !== status) {
      await audit(t, {
        ...(actor !== undefined && { actorAccountId: actor }),
        ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
        action: "marketplace.refreshed",
        target: id,
        detail: {
          from: cur.last_status,
          to: status,
          ...(lastError !== null && { error: lastError }),
          ...opts.auditDetail,
        },
      });
    }
    return cur.last_status;
  }

  /**
   * Replaces the entries of a marketplace; `trees` (a git marketplace) gives each path entry the
   * tree oid of its directory.
   */
  @Transactional({ propagation: "mandatory" })
  private async replaceEntries(
    id: string,
    entries: MarketplaceEntry[],
    trees?: Map<string, string>,
    overlays?: Map<string, ClaudeEntryOverlay>,
  ): Promise<void> {
    const t = this.db;
    await t.deleteFrom("marketplace_entries").where("source_id", "=", id).execute();
    for (let i = 0; i < entries.length; i += INSERT_BATCH) {
      await t
        .insertInto("marketplace_entries")
        .values(
          entries.slice(i, i + INSERT_BATCH).map((e) => ({
            source_id: id,
            name: e.name,
            version: marketplaceEntryVersion(e) ?? "",
            npm: "npm" in e.source ? e.source.npm.package : null,
            entry: JSON.stringify(e),
            tree_oid:
              "path" in e.source ? (trees?.get(normalGitPath(e.source.path)) ?? null) : null,
            claude: overlays?.has(e.name) ? JSON.stringify(overlays.get(e.name)) : null,
          })),
        )
        .execute();
    }
  }

  private async views(rows: SourceRow[]): Promise<MarketplaceView[]> {
    if (rows.length === 0) return [];
    const config = this.config.get();
    const ids = rows.map((r) => r.id);
    const counts = await this.db
      .selectFrom("marketplace_entries")
      .select(["source_id", (eb) => eb.fn.countAll<string>().as("n")])
      .where("source_id", "in", ids)
      .groupBy("source_id")
      .execute();
    const tokens = await this.db
      .selectFrom("secrets")
      .select("key")
      .where("namespace", "=", SECRETS_NAMESPACE)
      .where("org_id", "=", DEPLOYMENT_SECRETS_ORG)
      .where(
        "key",
        "in",
        ids.map((id) => tokenKey(id)),
      )
      .execute();
    const hasToken = new Set(tokens.map((t) => t.key));
    const count = new Map(counts.map((c) => [c.source_id, Number(c.n)]));
    return rows.map((r) => ({
      id: r.id,
      name: marketplaceLabel(r),
      url: r.url,
      form: r.form,
      ref: r.ref,
      lastCommit: r.last_commit,
      mirrors: r.mirrors,
      builtin: r.builtin,
      enabled: sourceEffective(r, config),
      disabledByConfig: r.builtin && !config.marketplaces.official.enabled,
      managed: r.managed,
      username: r.username,
      hasToken:
        r.managed === "config"
          ? this.configToken(r.id) !== undefined
          : hasToken.has(tokenKey(r.id)),
      etag: r.etag,
      lastRefreshedAt: r.last_refreshed_at?.toISOString() ?? null,
      lastStatus: r.last_status,
      lastError: r.last_error,
      entryCount: count.get(r.id) ?? 0,
      skipped: r.skipped ?? [],
      createdAt: r.created_at.toISOString(),
    }));
  }

  /** The deployment secrets on the current context's handle (the transaction, else the pool). */
  private secrets() {
    return createSecrets(this.db, this.keyring, SECRETS_NAMESPACE);
  }

  private checkName(name: string): string {
    const n = name.trim();
    if (n.length < 1 || [...n].length > 100) {
      throw new ApiError("validation_failed", "name must be 1–100 characters");
    }
    return n;
  }

  private checkUrls(url: string, mirrors: string[]): void {
    const allow = this.config.get().marketplaces.allowInsecureLoopback;
    if (mirrors.length > MARKETPLACE_MAX_MIRRORS) {
      throw new ApiError("validation_failed", `at most ${MARKETPLACE_MAX_MIRRORS} mirrors`);
    }
    for (const [label, u] of [["url", url], ...mirrors.map((m, i) => [`mirrors.${i}`, m])] as [
      string,
      string,
    ][]) {
      const p = marketplaceUrlProblem(u, allow);
      if (p !== null) throw new ApiError("validation_failed", `${label}: ${p}`);
    }
  }

  /** A git marketplace has no mirrors; only a git marketplace has a ref. */
  private checkGitFields(form: MarketplaceForm, ref: string | null, mirrors: string[]): void {
    if (form === "git" && mirrors.length > 0) {
      throw new ApiError(
        "validation_failed",
        "mirrors: a git marketplace has no mirrors (point it at a mirror repository instead)",
      );
    }
    if (form === "http" && ref !== null) {
      throw new ApiError("validation_failed", "ref: only a git marketplace follows a ref");
    }
    if (ref !== null && (ref.length < 1 || ref.length > 256 || /[\s\0]/.test(ref))) {
      throw new ApiError("validation_failed", "ref must be 1–256 characters without spaces");
    }
  }

  /** A username outside `GIT_USERNAME_RE` -> `validation_failed`; empty or absent -> null. */
  private checkUsername(username: string | undefined): string | null {
    if (username === undefined || username === "") return null;
    if (!GIT_USERNAME_RE.test(username)) {
      throw new ApiError("validation_failed", "username must match ^[A-Za-z0-9._-]{1,64}$");
    }
    return username;
  }

  private checkToken(token: string): void {
    if (token.length < 1 || token.length > MAX_TOKEN_CHARS || /[\r\n]/.test(token)) {
      throw new ApiError(
        "validation_failed",
        `token must be 1–${MAX_TOKEN_CHARS} characters without line breaks`,
      );
    }
  }
}
