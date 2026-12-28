import {
  type BootstrapExtraMarketplace,
  CATALOG_ITEM_NAME_RE,
  GIT_USERNAME_RE,
  type MarketplaceEntry,
  marketplaceEntryDeprecation,
  marketplaceEntryVersion,
} from "@capybara-hq/plugin-sdk";
import semver from "semver";
import { type KernelConfig, MARKETPLACE_MAX_MIRRORS } from "../../config/schema.js";
import { ConfigError } from "../../config/types.js";
import { ApiError } from "../../errors.js";
import { expandGitUrl, gitLocationIdentity, gitUrlIdentity } from "../git-source.js";
import { marketplaceUrlProblem } from "../marketplace-fetch.js";
import { compareVersions, newestFirst, sameRelease } from "../versions.js";
import {
  CONFIG_MARKETPLACE_PREFIX,
  type EntryAt,
  type FollowingEntry,
  HOST_VERSIONS,
  type ImportedAs,
  MAX_TOKEN_CHARS,
  type MarketplaceEntryUnimportable,
  type MarketplaceForm,
} from "./types.js";

/**
 * The label a marketplace shows wherever it is named (its list row, the source of its entries). A
 * config-managed row's `name` is the manifest's key (the token's env name): it shows the owner its
 * marketplace.json names once a refresh read one.
 */
export const marketplaceLabel = (r: {
  name: string;
  managed: string | null;
  owner_name: string | null;
}): string => (r.managed === "config" ? (r.owner_name ?? r.name) : r.name);

export const notFound = () => new ApiError("marketplace.not_found", "Marketplace not found");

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

export const builtinErr = (what: string) =>
  new ApiError(
    "marketplace.builtin",
    `The official marketplace is configured in marketplaces.official.*; it cannot be ${what} here (only enabled or disabled)`,
  );

export const configManagedErr = (what: string) =>
  new ApiError(
    "marketplace.config_managed",
    `This marketplace is configured by the deployment (bootstrap.extraManifest); it cannot be ${what} here (only enabled or disabled)`,
  );

/** Entry versions newest first; `''` (no version) last. */
export function bySemverDescOrNone(a: string, b: string): number {
  if (a === b) return 0;
  if (a === "") return 1;
  if (b === "") return -1;
  return compareVersions(b, a);
}

type GitDetail = { host: string; repo: string; path: string; commit: string; tree?: string };

export const gitDetailOf = (v: ImportedAs): GitDetail | null => {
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

export const gitCommitOf = (detail: unknown): string | null => {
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
  let url: string | undefined;
  if ("git" in e.source) url = e.source.git.url;
  else if ("archive" in e.source) url = e.source.archive.url;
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

/** Whether a marketplace source is effective: enabled itself, and for official, also enabled in config. */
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

export function checkName(name: string): string {
  const n = name.trim();
  if (n.length < 1 || [...n].length > 100) {
    throw new ApiError("validation_failed", "name must be 1–100 characters");
  }
  return n;
}

export function checkUrls(url: string, mirrors: string[], allowInsecureLoopback: boolean): void {
  if (mirrors.length > MARKETPLACE_MAX_MIRRORS) {
    throw new ApiError("validation_failed", `at most ${MARKETPLACE_MAX_MIRRORS} mirrors`);
  }
  const pairs: [string, string][] = [
    ["url", url],
    ...mirrors.map((m, i): [string, string] => [`mirrors.${i}`, m]),
  ];
  for (const [label, u] of pairs) {
    const p = marketplaceUrlProblem(u, allowInsecureLoopback);
    if (p !== null) throw new ApiError("validation_failed", `${label}: ${p}`);
  }
}

/** A git marketplace has no mirrors; only a git marketplace has a ref. */
export function checkGitFields(form: MarketplaceForm, ref: string | null, mirrors: string[]): void {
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
export function checkUsername(username: string | undefined): string | null {
  if (username === undefined || username === "") return null;
  if (!GIT_USERNAME_RE.test(username)) {
    throw new ApiError("validation_failed", "username must match ^[A-Za-z0-9._-]{1,64}$");
  }
  return username;
}

export function checkToken(token: string): void {
  if (token.length < 1 || token.length > MAX_TOKEN_CHARS || /[\r\n]/.test(token)) {
    throw new ApiError(
      "validation_failed",
      `token must be 1–${MAX_TOKEN_CHARS} characters without line breaks`,
    );
  }
}

/** The row of one extra-manifest marketplace, checked as an admin add is (else ConfigError). */
export function extraMarketplaceRow(
  m: BootstrapExtraMarketplace,
  allowInsecureLoopback: boolean,
): {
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
    checkUrls(url, [], allowInsecureLoopback);
    checkGitFields(form, ref, []);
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
