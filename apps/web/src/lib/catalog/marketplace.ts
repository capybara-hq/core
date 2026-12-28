import type { LocalizedName } from "./types";

/** `http`: a marketplace.json URL; `git`: a repository with `.capybara-plugin/marketplace.json`. */
export type MarketplaceForm = "http" | "git";

/** Why a marketplace refresh skipped an entry (kernel `MarketplaceSkipReason`). */
export const MARKETPLACE_SKIP_REASONS = [
  "claude_npm_unpinned",
  "claude_source_unsupported",
  "invalid_name",
  "invalid_entry",
] as const;
export type MarketplaceSkipReason = (typeof MARKETPLACE_SKIP_REASONS)[number];

/** A marketplace (kernel `MarketplaceView`). */
export interface Marketplace {
  id: string;
  name: string;
  url: string;
  form: MarketplaceForm;
  /** The ref a git marketplace follows (null: the remote HEAD; always null for http). */
  ref: string | null;
  /** The commit of a git marketplace's last successful refresh. */
  lastCommit: string | null;
  mirrors: string[];
  builtin: boolean;
  enabled: boolean;
  disabledByConfig: boolean;
  hasToken: boolean;
  /** The Basic auth username of a git marketplace's token (null: the default `x-access-token`). */
  username: string | null;
  /** `config`: set by the deployment config (read-only here except `enabled`). */
  managed: "config" | null;
  lastRefreshedAt: string | null;
  lastStatus: "ok" | "error" | "never";
  lastError: string | null;
  entryCount: number;
  /** Entries the last refresh could not store, with the reason (absent before phase B). */
  skipped?: { name: string; reason: MarketplaceSkipReason }[];
}

/**
 * What a marketplace's last refresh error was about, read from the kernel's English text
 * (`Marketplace.lastError` carries no code): each kind has its own sentence on the sources page,
 * `unknown` the generic one; the raw text stays behind the ErrorDetail toggle.
 */
export const MARKETPLACE_ERROR_KINDS = [
  "private_address",
  "dns",
  "timeout",
  "http_status",
  "invalid",
  "unknown",
] as const;
export type MarketplaceErrorKind = (typeof MARKETPLACE_ERROR_KINDS)[number];

const MARKETPLACE_ERROR_PATTERNS: [Exclude<MarketplaceErrorKind, "unknown">, RegExp][] = [
  // net.private_address (the network rules), also inside a git "cannot list the refs" line
  ["private_address", /private or reserved address|link-local address/],
  ["dns", /Cannot resolve /],
  ["timeout", /timed out/i],
  ["http_status", /\bHTTP \d{3}\b/],
  ["invalid", /not valid JSON|is not valid|does not match/],
];

export function marketplaceErrorKind(raw: string): MarketplaceErrorKind {
  return MARKETPLACE_ERROR_PATTERNS.find(([, re]) => re.test(raw))?.[0] ?? "unknown";
}

/** Where a marketplace entry's package comes from (SDK `MarketplaceSource`). */
export type MarketplaceSource =
  | { path: string }
  | { git: { url: string; ref?: string; commit?: string; path?: string } }
  | { npm: { package: string; version: string; integrity: string } }
  | { archive: { url: string; integrity: string } };

/** A marketplace entry: one version of a plugin (kernel `MarketplaceEntryView`). */
export interface MarketplaceEntry {
  sourceId: string;
  sourceName: string;
  name: string;
  version: string | null;
  summary: { en: string; zh?: string };
  /** The entry's display name (from the plugin's plugin.json); null without one: show the name. */
  displayName: LocalizedName | null;
  minKernel: string | null;
  homepage: string | null;
  permissions: { keys: string[]; sensitive: string[] } | null;
  source: MarketplaceSource;
  /**
   * The marketplace deprecates this version (its reason, null without one): shown under Other
   * versions as deprecated, never imported (the kernel refuses with `marketplace.entry_deprecated`).
   */
  deprecated?: { reason: string | null } | null;
  compatible: boolean;
  /** The kernel can import this entry (see `reason` when it cannot). */
  importable: boolean;
  /** host_not_allowed: outside `marketplaces.allowedHosts`; a path entry of an http marketplace. */
  reason?: "host_not_allowed" | "path_needs_git_marketplace";
  adopted: { itemId: string; versions: string[] } | null;
  /**
   * The icon's kernel URL (super admins): an imported plugin's catalog icon (the one Installed
   * shows), else the icon the marketplace gives for the entry; null without one: the row draws the
   * initial.
   */
  icon?: string | null;
  newerAvailable: boolean;
  /**
   * A version of this release is imported, but the entry now points at other content (a moved
   * branch, a new marketplace commit, another integrity); importing again records a build version.
   */
  contentChanged: boolean;
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function comparePrereleaseIdentifier(u: string, v: string): number {
  const nu = /^\d+$/.test(u);
  const nv = /^\d+$/.test(v);
  if (nu && nv) return Math.sign(Number(u) - Number(v));
  if (nu !== nv) return nu ? -1 : 1;
  return u < v ? -1 : 1;
}

function comparePrerelease(pa: string | undefined, pb: string | undefined): number {
  if (pa === pb) return 0;
  if (pa === undefined) return 1;
  if (pb === undefined) return -1;
  const ia = pa.split(".");
  const ib = pb.split(".");
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    const u = ia[i];
    const v = ib[i];
    if (u === undefined) return -1;
    if (v === undefined) return 1;
    if (u !== v) return comparePrereleaseIdentifier(u, v);
  }
  return 0;
}

/**
 * Semver precedence of two versions (build metadata ignored, as the kernel's `compareVersions`):
 * negative when `a` is older, positive when newer, 0 for the same release; null when either is not
 * semver.
 */
export function compareSemver(a: string, b: string): number | null {
  const x = SEMVER.exec(a);
  const y = SEMVER.exec(b);
  if (x === null || y === null) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return Math.sign(d);
  }
  return comparePrerelease(x[4], y[4]);
}

/** Whether the marketplace deprecates the entry. */
export const entryDeprecated = (e: MarketplaceEntry): boolean =>
  e.deprecated !== undefined && e.deprecated !== null;

/** A semver prerelease (`1.0.0-rc.0`); an entry without a version is not one. */
const isPrerelease = (version: string | null): boolean =>
  version !== null && SEMVER.exec(version)?.[4] !== undefined;

/** One plugin of one marketplace: its entries, newest first; `latest` is the row's version. */
export interface MarketplacePlugin {
  key: string;
  latest: MarketplaceEntry;
  /** The other versions, newest first. */
  others: MarketplaceEntry[];
}

/**
 * Groups marketplace entries (one per version) into one row per (marketplace, plugin), in the order
 * the plugins first appear. Versions are ordered by semver, newest first; a version that is not
 * semver keeps its place in the kernel's order (newest first). The latest is the kernel's default
 * import (`pickDefaultEntry` of marketplaces.service.ts): the newest stable versioned entry that
 * can be imported (compatible, importable, not deprecated), else the newest prerelease that can be
 * (prereleases fold into Other versions while a stable one can be imported), else the entry without
 * a version that is not deprecated, else the newest versioned one that is not deprecated, else the
 * entry without a version, else the newest.
 */
export function groupMarketplaceEntries(entries: readonly MarketplaceEntry[]): MarketplacePlugin[] {
  const groups = new Map<string, MarketplaceEntry[]>();
  for (const e of entries) {
    const key = `${e.sourceId}/${e.name}`;
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [e]);
    else list.push(e);
  }
  return [...groups].map(([key, list]) => {
    const sorted = [...list].sort((a, b) =>
      a.version === null || b.version === null ? 0 : (compareSemver(b.version, a.version) ?? 0),
    );
    const usable = (e: MarketplaceEntry) => e.compatible && e.importable && !entryDeprecated(e);
    const versioned = sorted.filter((e) => e.version !== null);
    const bare = sorted.filter((e) => e.version === null);
    const latest =
      versioned.find((e) => usable(e) && !isPrerelease(e.version)) ??
      versioned.find(usable) ??
      bare.find((e) => !entryDeprecated(e)) ??
      versioned.find((e) => !entryDeprecated(e)) ??
      bare[0] ??
      (versioned[0] as MarketplaceEntry);
    return { key, latest, others: sorted.filter((e) => e !== latest) };
  });
}

/** The host of a marketplace entry's git or archive source (what `marketplaces.allowedHosts` checks). */
export function entryHost(s: MarketplaceSource): string | null {
  let url: string | null = null;
  if ("git" in s) url = s.git.url;
  else if ("archive" in s) url = s.archive.url;
  if (url === null) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** A marketplace entry's source in one line (npm package, archive URL, git URL, repository path). */
export function marketplaceSourceText(s: MarketplaceSource): string {
  if ("npm" in s) return s.npm.package;
  if ("archive" in s) return s.archive.url;
  if ("git" in s) return s.git.path === undefined ? s.git.url : `${s.git.url} (${s.git.path})`;
  return s.path;
}
