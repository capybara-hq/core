import {
  CATALOG_ITEM_NAME_RE,
  type MarketplaceEntry,
  type MarketplaceManifest,
  PLUGIN_MANIFEST_FILE,
  parseMarketplaceManifest,
  parsePluginManifest,
  pluginDescription,
  SEMVER_VERSION_RE,
} from "@capybara-hq/plugin-sdk";
import { CLAUDE_PLUGIN_FILE } from "../../claude-code/manifest.js";
import { CLAUDE_MARKETPLACE_FILE, parseClaudeMarketplace } from "../../claude-code/marketplace.js";
import type { KernelFetch } from "../../net/kernel-fetch-owner.js";
import {
  type GitOptions,
  normalGitPath,
  readGitTreeAndOids,
  resolveGitCommit,
} from "../git-source.js";
import { MarketplaceInvalidError, marketplaceNetPolicy } from "../marketplace-fetch.js";
import {
  gitIconPaths,
  MARKETPLACE_ICON_FETCHES_MAX,
  MARKETPLACE_ICON_MAX_BYTES,
} from "../marketplace-icons.js";
import { withoutRemovedManifestFields } from "../plugin-package.js";
import { pluginNameFrom } from "./helpers.js";
import type { MarketplacesHost } from "./host.js";
import {
  type GitFetchResult,
  type MarketplaceCredentials,
  type SourceRow,
  SUMMARY_MAX,
} from "./types.js";

const MANIFEST = ".capybara-plugin/marketplace.json";
const decodeUtf8 = (b: Uint8Array) => new TextDecoder().decode(b);

/**
 * The directories of the path entries of a git marketplace's manifest (read leniently: the
 * manifest is validated afterwards), or the root when there is none (a single-plugin repo).
 */
function pathEntryDirs(raw: Uint8Array | undefined, maxBytes: number): string[] {
  if (raw === undefined) return ["."];
  if (raw.byteLength > maxBytes) return [];
  try {
    const plugins = (JSON.parse(decodeUtf8(raw)) as { plugins?: unknown }).plugins;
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
    const parsed = parseClaudeMarketplace(JSON.parse(decodeUtf8(raw)), {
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

function parseJsonWithLimit(raw: Uint8Array, fileLabel: string, maxBytes: number): unknown {
  if (raw.byteLength > maxBytes) {
    throw new MarketplaceInvalidError(`${fileLabel} is larger than ${maxBytes} bytes`, []);
  }
  try {
    return JSON.parse(decodeUtf8(raw));
  } catch {
    throw new MarketplaceInvalidError(`${fileLabel} is not valid JSON`, []);
  }
}

function parseClaudeGitManifest(
  claudeRaw: Uint8Array,
  maxBytes: number,
  allowInsecureLoopback: boolean,
  commit: string,
  trees: Map<string, string>,
): GitFetchResult {
  const json = parseJsonWithLimit(claudeRaw, CLAUDE_MARKETPLACE_FILE, maxBytes);
  const parsed = parseClaudeMarketplace(json, { allowInsecureLoopback });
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

function parseCapybaraGitManifest(
  raw: Uint8Array,
  maxBytes: number,
  allowInsecureLoopback: boolean,
): MarketplaceManifest {
  const json = parseJsonWithLimit(raw, MANIFEST, maxBytes);
  const parsed = parseMarketplaceManifest(json, { allowInsecureLoopback });
  if ("errors" in parsed) {
    throw new MarketplaceInvalidError(
      `${MANIFEST} is not a valid marketplace.json: ${parsed.errors.slice(0, 5).join("; ")}`,
      parsed.errors,
    );
  }
  return parsed;
}

function buildCapybaraSinglePluginEntry(pj: Uint8Array): MarketplaceEntry {
  const m = parsePluginManifest(withoutRemovedManifestFields(decodeUtf8(pj)));
  if ("errors" in m) {
    throw new MarketplaceInvalidError(
      `the repository is a single plugin, but its ${PLUGIN_MANIFEST_FILE} is invalid: ${m.errors.slice(0, 5).join("; ")}`,
      m.errors,
    );
  }
  const d = pluginDescription(m.description);
  return {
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
}

function buildSinglePluginManifest(
  row: SourceRow,
  files: Map<string, Uint8Array>,
  hasSkills: boolean,
): MarketplaceManifest {
  const pj = files.get(PLUGIN_MANIFEST_FILE);
  let entry: MarketplaceEntry;
  if (pj !== undefined) {
    entry = buildCapybaraSinglePluginEntry(pj);
  } else if (files.has(CLAUDE_PLUGIN_FILE)) {
    entry = claudeSinglePluginEntry(decodeUtf8(files.get(CLAUDE_PLUGIN_FILE) as Uint8Array));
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
  return { schemaVersion: 1, name: row.name, plugins: [entry] };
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
export async function fetchGitMarketplace(
  host: MarketplacesHost,
  row: SourceRow,
  creds: MarketplaceCredentials,
  signal: AbortSignal,
  fetch: KernelFetch,
): Promise<GitFetchResult | "not_modified"> {
  const config = host.config.get();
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
  let hasSkills = false;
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
  if (raw === undefined && claudeRaw !== undefined) {
    return parseClaudeGitManifest(
      claudeRaw,
      config.marketplaces.maxIndexBytes,
      config.marketplaces.allowInsecureLoopback,
      commit,
      trees,
    );
  }
  const manifest =
    raw !== undefined
      ? parseCapybaraGitManifest(
          raw,
          config.marketplaces.maxIndexBytes,
          config.marketplaces.allowInsecureLoopback,
        )
      : buildSinglePluginManifest(row, files, hasSkills);
  return { manifest, etag: null, commit, trees, icons };
}
