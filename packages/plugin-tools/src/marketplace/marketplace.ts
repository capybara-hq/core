import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  isSensitivePermissionKey,
  PACKAGES_MAX_BYTES_DEFAULT,
  permissionKeys,
  permissionSetOfPackage,
  readExtensionPackage,
  WARNINGS_KEY_PREFIX,
} from "@capybara-hq/kernel";
import {
  MARKETPLACE_LIMITS,
  type MarketplaceEntry,
  PLUGIN_MANIFEST_FILE,
  type PluginDescription,
  parseMarketplaceManifest,
  parsePluginManifest,
  pluginDescription,
  SDK_VERSION,
  SEMVER_VERSION_RE,
} from "@capybara-hq/plugin-sdk";
import type { Finding } from "../check/source.js";
import { discoverPlugins } from "../discover.js";
import { integrityOf } from "../integrity.js";
import { packPlugin } from "../pack/pack.js";
import { compareSemver, parseSemver } from "../release/semver.js";

export { MARKETPLACE_FILE } from "./file.js";

/** Options of {@link syncMarketplace}. */
export interface SyncMarketplaceOptions {
  /** The repository root (its plugins: `plugins/*`, or the root when it is a plugin). */
  root: string;
  /** The marketplace manifest (absolute). It must exist: its name and owner are the maintainers'. */
  file: string;
  /** Plugin directories relative to `root` (`*` within one segment); default as `discoverPlugins`. */
  plugins?: string;
  /** Write the plugins' entries into `file` (`--write`); otherwise only report them (`--check`). */
  write: boolean;
  /**
   * A git revision (`--check --base <rev>`, pull requests): the entries the file had there are
   * published. An entry of a version the base lists must keep its source and integrity
   * (`marketplace-integrity`); an entry of a version the base does not list must be newer than
   * every version the base lists for that plugin (`marketplace-version-decrease`) and, when it is
   * the tree's version, match the tree's pack (`marketplace-integrity`; `--write --base` rewrites
   * such an entry's source to the tree's pack instead). A file the base does not
   * have constrains nothing.
   */
  base?: string;
}

/** The result of {@link syncMarketplace}. */
export interface SyncMarketplaceResult {
  /** New entries: plugins not listed at their current version (written with `write`). */
  added: MarketplaceEntry[];
  /** `name@version` of the other entries of the tree's plugins (dropped with `write`). */
  removed: string[];
  /**
   * `name@version` of listed entries whose `summary` / `displayName` / `icon` differ from plugin.json
   * (rewritten with `write`; source and integrity never change).
   */
  refreshed: string[];
  /**
   * `marketplace-invalid` (the file does not parse, or would not after writing),
   * `marketplace-integrity` and `marketplace-version-decrease` (with a base, see
   * {@link SyncMarketplaceOptions.base}) and, without `write`, `marketplace-missing` (one per
   * plugin whose current version is not listed, or not as its only entry) and
   * `marketplace-display-stale` (a listed entry's summary / displayName / icon differ from plugin.json).
   */
  findings: Finding[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The marketplace summary text: a description cut to the summary limit. */
function cut(text: string): string {
  const max = MARKETPLACE_LIMITS.summaryChars;
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The marketplace summary of a plugin: its plugin.json description (`{ en, zh? }`), each cut. */
function summaryOf(description: PluginDescription): { en: string; zh?: string } {
  const d = pluginDescription(description);
  return { en: cut(d.en), ...(d.zh !== undefined && { zh: cut(d.zh) }) };
}

/** The permission summary of a packed plugin, as the kernel computes it at import (display only). */
async function permissionsOf(
  bytes: Uint8Array,
  hasExtension: boolean,
): Promise<{ keys: string[]; sensitive: string[] }> {
  if (!hasExtension) return { keys: [], sensitive: [] };
  const ext = await readExtensionPackage(bytes, {
    maxBytes: PACKAGES_MAX_BYTES_DEFAULT,
    hostSdkVersion: SDK_VERSION,
  });
  const keys = permissionKeys(permissionSetOfPackage(ext))
    .filter((k) => !k.startsWith(WARNINGS_KEY_PREFIX))
    .sort();
  return { keys, sensitive: keys.filter(isSensitivePermissionKey) };
}

/** An entry's version: `version`, else its npm source's. */
const versionOf = (e: MarketplaceEntry): string | undefined =>
  e.version ?? ("npm" in e.source ? e.source.npm.version : undefined);

/** What `write` does to one plugin's entries: the entry it keeps or adds, and the versions it drops. */
interface PluginUpdate {
  name: string;
  version: string;
  /** The entry the plugin ends up with (an existing raw entry, or a new one). */
  entry: unknown;
  isNew: boolean;
  dropped: string[];
  /** The listed entry's summary / displayName / icon differed from plugin.json and were rewritten. */
  refreshed: boolean;
}

/** The display fields an entry copies from plugin.json. */
interface Display {
  summary: { en: string; zh?: string };
  displayName?: { zh: string; en: string };
  /** The plugin.json `icon` as a path in the repository (`./<plugin dir>/<icon>`). */
  icon?: string;
}

/**
 * The repository path of a plugin's icon: the plugin.json `icon` (relative to the plugin's
 * directory `dir`) as `./<path from the root>` (an entry's `icon`, read at the marketplace's
 * commit, so it follows every release without naming a tag).
 */
export function repoIconPath(root: string, dir: string, icon: string): string {
  const rel = relative(root, dir).split("\\").join("/");
  const file = icon.replace(/^\.\//, "");
  return `./${rel === "" ? file : `${rel}/${file}`}`;
}

/**
 * The display fields of a plugin's source plugin.json (`dir` its directory under `root`); undefined
 * when it does not parse.
 */
function displayOf(json: unknown, root: string, dir: string): Display | undefined {
  const m = parsePluginManifest(json);
  if ("errors" in m) return undefined;
  return {
    summary: summaryOf(m.description),
    ...(m.displayName !== undefined && { displayName: m.displayName }),
    ...(m.icon !== undefined && { icon: repoIconPath(root, dir, m.icon) }),
  };
}

/** The display fields after `summary`, in this order. */
const AFTER_SUMMARY = ["displayName", "icon"] as const;

/**
 * `raw` with its `summary`, `displayName` and `icon` set to `d` (in place; a new `displayName` /
 * `icon` right after `summary`, removed when plugin.json has none); undefined when they already
 * equal.
 */
function refreshDisplay(raw: unknown, d: Display): Record<string, unknown> | undefined {
  if (!isObj(raw)) return undefined;
  if (
    canonical(raw.summary) === canonical(d.summary) &&
    AFTER_SUMMARY.every((k) => canonical(raw[k]) === canonical(d[k]))
  ) {
    return undefined;
  }
  const after = (out: Record<string, unknown>) => {
    for (const k of AFTER_SUMMARY) if (d[k] !== undefined) out[k] = d[k];
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if ((AFTER_SUMMARY as readonly string[]).includes(k)) continue;
    out[k] = k === "summary" ? d.summary : v;
    if (k === "summary") after(out);
  }
  if (!("summary" in raw)) {
    out.summary = d.summary;
    after(out);
  }
  return out;
}

/**
 * `capybara-plugin marketplace`: keeps a plugin repository's `marketplace.json` listing one entry
 * per public plugin, its current version (plugin component management spec §13.2, replacing the
 * one-entry-per-version rule of the package ecosystem spec §5.2). Each public plugin (not
 * `"private": true`) not listed at its version is packed reproducibly with {@link packPlugin} and
 * gets an entry `{ name, version, summary, displayName?, icon?, homepage?, permissions, source: {
 * npm: { package, version, integrity } } }` (`summary` from the plugin.json `description`, a string
 * being `en`; `displayName` copied from plugin.json; `icon` the plugin.json `icon` as a path in the
 * repository, `./<plugin dir>/<icon>`, which a git marketplace reads at its refreshed commit;
 * `integrity` the pack's sha512, which the release
 * then publishes byte for byte; `permissions` display only). The new entry takes the place of the
 * plugin's first entry (a version that moved), the plugin's other entries are dropped (also those
 * of a file written in the older one-entry-per-version form), and a plugin not listed yet is
 * appended. Entries of plugins not in the tree are kept. A version already listed is not packed or
 * compared: once published, its bytes are the release gate's business (`release --marketplace`),
 * so a later source or toolchain change at the same version is not a finding; only its display
 * fields (`summary`, `displayName`, `icon`) are refreshed from the source plugin.json. Every other field
 * of a kept entry stays as written, among them `deprecated`, which the maintainer sets by hand on
 * a published version's entry (not in plugin.json: that would change the packed bytes); a new
 * version's entry has none, and no rule compares it with the base. With `base`, see
 * {@link SyncMarketplaceOptions.base}. The file is written formatted as Biome formats it
 * ({@link formatMarketplaceJson}); nothing is written when there is any other finding.
 */
type AddMarketplaceFinding = (rule: string, message: string) => void;

function readMarketplaceInput(
  file: string,
  at: AddMarketplaceFinding,
):
  | {
      raw: unknown;
      parsed: Exclude<ReturnType<typeof parseMarketplaceManifest>, { errors: string[] }>;
    }
  | undefined {
  if (!existsSync(file)) {
    at(
      "marketplace-invalid",
      `${file} does not exist: create it with schemaVersion, name, owner and "plugins": []`,
    );
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    at("marketplace-invalid", `not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
  const parsed = parseMarketplaceManifest(raw);
  if ("errors" in parsed) {
    at("marketplace-invalid", parsed.errors.join("; "));
    return undefined;
  }
  return { raw, parsed };
}

function parseMinKernel(
  pkg: Record<string, unknown>,
  pkgFile: string,
  findings: Finding[],
): { ok: true; minKernel: string | undefined } | { ok: false } {
  const config = pkg.capybara;
  const minKernel = isObj(config) ? config.minKernel : undefined;
  const invalidConfig = config !== undefined && !isObj(config);
  const invalidMinKernel =
    minKernel !== undefined &&
    (typeof minKernel !== "string" || minKernel.length > 256 || !SEMVER_VERSION_RE.test(minKernel));
  if (invalidConfig || invalidMinKernel) {
    findings.push({
      file: pkgFile,
      line: 1,
      rule: "marketplace-invalid",
      message: "capybara.minKernel must be an exact semver version of at most 256 characters",
    });
    return { ok: false };
  }
  return { ok: true, minKernel };
}

function compareAddedEntries(
  toCompare: { e: MarketplaceEntry; i: number }[],
  name: string,
  version: string,
  dir: string,
  minKernel: string | undefined,
  npm: { package: string; version: string; integrity: string },
  write: boolean,
  at: AddMarketplaceFinding,
): boolean {
  let resourced = false;
  for (const { e } of toCompare) {
    if (e.minKernel !== minKernel) {
      if (write) resourced = true;
      else {
        at(
          "marketplace-integrity",
          `${name}@${version} must match package.json capybara.minKernel`,
        );
      }
    }
    const src = "npm" in e.source ? e.source.npm : undefined;
    if (src?.package !== npm.package || src.integrity !== npm.integrity) {
      if (write) {
        // --write fixes what --check --base would flag: the entry takes the tree's pack.
        resourced = true;
        continue;
      }
      const was =
        src === undefined
          ? `a ${Object.keys(e.source)[0]} source`
          : `npm ${src.package} with integrity ${src.integrity}`;
      at(
        "marketplace-integrity",
        `${name}@${npm.version} is added as ${was}, but ${dir} packs npm ${npm.package} ` +
          `with integrity ${npm.integrity}: run capybara-plugin marketplace --write`,
      );
    }
  }
  return resourced;
}

interface SyncPluginContext {
  opts: SyncMarketplaceOptions;
  parsedPlugins: MarketplaceEntry[];
  rawEntries: unknown[];
  baseKeys: Set<string> | undefined;
  out: string;
  findings: Finding[];
  updates: PluginUpdate[];
  at: AddMarketplaceFinding;
}

async function syncPluginDir(dir: string, ctx: SyncPluginContext): Promise<void> {
  const pkgFile = join(dir, "package.json");
  const manifestFile = join(dir, PLUGIN_MANIFEST_FILE);
  if (!existsSync(pkgFile) || !existsSync(manifestFile)) return;
  const pkg = JSON.parse(await readFile(pkgFile, "utf8")) as Record<string, unknown>;
  if (pkg.private === true) return;
  const source = JSON.parse(await readFile(manifestFile, "utf8")) as { name?: unknown };
  // (the display fields of a listed entry are refreshed from this source plugin.json)
  const name = String(source.name);
  const version = String(pkg.version);
  const minKernelResult = parseMinKernel(pkg, pkgFile, ctx.findings);
  if (!minKernelResult.ok) return;
  const { minKernel } = minKernelResult;
  const minimum = minKernel === undefined ? {} : { minKernel };
  const mine = ctx.parsedPlugins.flatMap((e, i) => (e.name === name ? [{ e, i }] : []));
  const listed = mine.filter(({ e }) => versionOf(e) === version);
  const dropped = mine
    .filter(({ e }) => versionOf(e) !== version)
    .map(({ e }) => `${name}@${versionOf(e) ?? "(no version)"}`);
  // A version already listed is published (or about to be): its bytes are the release gate's
  // business, so a later source or toolchain change at the same version is not a finding here.
  // Only an entry added since the base is compared with the tree's pack.
  const toCompare = listed.filter(
    ({ e }) => ctx.baseKeys !== undefined && !ctx.baseKeys.has(keyOf(e)),
  );
  const kept = listed[0];
  /** Keeps the listed entry: drops the other versions, refreshes its display fields. */
  const keep = (raw: unknown, resourced = false) => {
    const display = displayOf(source, ctx.opts.root, dir);
    const fresh = display === undefined ? undefined : refreshDisplay(raw, display);
    if (dropped.length > 0 || fresh !== undefined || resourced) {
      ctx.updates.push({
        name,
        version,
        entry: fresh ?? raw,
        isNew: false,
        dropped,
        refreshed: !!fresh || resourced,
      });
    }
  };
  if (kept !== undefined && toCompare.length === 0) {
    keep(ctx.rawEntries[kept.i]);
    return;
  }
  // Packed: the plugin is not listed at its version, or its entry is new since the base.
  const r = await packPlugin(dir, ctx.out);
  const bytes = new Uint8Array(await readFile(r.file));
  const npm = {
    package: String(pkg.name),
    version: r.manifest.version,
    integrity: integrityOf(bytes),
  };
  const resourced = compareAddedEntries(
    toCompare,
    name,
    version,
    dir,
    minKernel,
    npm,
    ctx.opts.write,
    ctx.at,
  );
  if (kept !== undefined) {
    const was = ctx.rawEntries[kept.i];
    if (resourced && isObj(was)) {
      const { minKernel: _old, ...rest } = was;
      keep({ ...rest, ...minimum, source: { npm } }, true);
    } else keep(was);
    return;
  }
  const entry: MarketplaceEntry = {
    name: r.manifest.name,
    version: npm.version,
    ...minimum,
    summary: summaryOf(r.manifest.description),
    ...(r.manifest.displayName !== undefined && { displayName: r.manifest.displayName }),
    ...(r.manifest.icon !== undefined && {
      icon: repoIconPath(ctx.opts.root, dir, r.manifest.icon),
    }),
    ...(r.manifest.homepage !== undefined && { homepage: r.manifest.homepage }),
    permissions: await permissionsOf(bytes, r.manifest.extension !== undefined),
    source: { npm },
  };
  ctx.updates.push({ name, version, entry, isNew: true, dropped, refreshed: false });
}

function reportCheckFindings(updates: PluginUpdate[], at: AddMarketplaceFinding): void {
  for (const u of updates) {
    if (u.refreshed) {
      at(
        "marketplace-display-stale",
        `${u.name}@${u.version} has a summary or displayName other than its plugin.json's: ` +
          "run capybara-plugin marketplace --write",
      );
    }
    if (!u.isNew && u.dropped.length === 0) continue;
    const also = u.dropped.map((d) => d.slice(u.name.length + 1)).join(", ");
    const detail = u.isNew
      ? `${u.name}@${u.version} is not listed${also === "" ? "" : ` (the marketplace lists ${also})`}`
      : `${u.name}@${u.version} is not the plugin's only entry (also ${also})`;
    at(
      "marketplace-missing",
      `${detail}: one entry per plugin, its current version; run capybara-plugin marketplace --write`,
    );
  }
}

function mergeUpdatedPlugins(rawEntries: unknown[], updates: PluginUpdate[]): unknown[] {
  const byName = new Map(updates.map((u) => [u.name, u]));
  const placed = new Set<string>();
  const plugins: unknown[] = [];
  for (const e of rawEntries) {
    const name = isObj(e) ? String(e.name) : "";
    const u = byName.get(name);
    if (u === undefined) {
      plugins.push(e);
    } else if (!placed.has(name)) {
      placed.add(name);
      plugins.push(u.entry);
    }
  }
  for (const u of updates) if (!placed.has(u.name)) plugins.push(u.entry);
  return plugins;
}

export async function syncMarketplace(
  opts: SyncMarketplaceOptions,
): Promise<SyncMarketplaceResult> {
  const findings: Finding[] = [];
  const at: AddMarketplaceFinding = (rule, message) =>
    findings.push({ file: opts.file, line: 1, rule, message });
  const loaded = readMarketplaceInput(opts.file, at);
  if (loaded === undefined) return { added: [], removed: [], refreshed: [], findings };
  const { raw, parsed } = loaded;

  // The parser keeps the order, so parsed.plugins[i] is rawEntries[i].
  const rawEntries = isObj(raw) && Array.isArray(raw.plugins) ? (raw.plugins as unknown[]) : [];
  /** `name@version` of the entries the base lists (undefined without a base). */
  let baseKeys: Set<string> | undefined;
  if (opts.base !== undefined) {
    const baseEntries = entriesAt(opts.root, opts.file, opts.base);
    findings.push(...publishedRules(baseEntries, rawEntries, opts.file));
    baseKeys = new Set(baseEntries.map(keyOfRaw));
  }

  const updates: PluginUpdate[] = [];
  const out = await mkdtemp(join(tmpdir(), "capybara-marketplace-"));
  try {
    const ctx: SyncPluginContext = {
      opts,
      parsedPlugins: parsed.plugins,
      rawEntries,
      baseKeys,
      out,
      findings,
      updates,
      at,
    };
    for (const dir of discoverPlugins(opts.root, opts.plugins)) {
      await syncPluginDir(dir, ctx);
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }

  const added = updates.filter((u) => u.isNew).map((u) => u.entry as MarketplaceEntry);
  const removed = updates.flatMap((u) => u.dropped);
  const refreshed = updates.filter((u) => u.refreshed).map((u) => `${u.name}@${u.version}`);
  if (!opts.write) {
    reportCheckFindings(updates, at);
    return { added, removed, refreshed, findings };
  }
  if (findings.length > 0 || updates.length === 0) return { added, removed, refreshed, findings };
  const next = isObj(raw) ? { ...raw } : {};
  next.plugins = mergeUpdatedPlugins(rawEntries, updates);
  const check = parseMarketplaceManifest(next);
  if ("errors" in check) {
    at("marketplace-invalid", `the new entries do not parse: ${check.errors.join("; ")}`);
    return { added, removed, refreshed, findings };
  }
  await writeFile(opts.file, formatMarketplaceJson(next));
  return { added, removed, refreshed, findings };
}

/** `name@version` of a parsed entry (`?` without a version). */
const keyOf = (e: MarketplaceEntry) => `${e.name}@${versionOf(e) ?? "?"}`;

/** `name@version` of a raw entry (`?` for what is missing). */
function keyOfRaw(e: unknown): string {
  if (!isObj(e)) return "?@?";
  const npm = isObj(e.source) && isObj(e.source.npm) ? e.source.npm : {};
  return `${String(e.name ?? "?")}@${String(e.version ?? npm.version ?? "?")}`;
}

/** JSON with object keys sorted (deep equality regardless of key order). */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObj(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** The raw `plugins` of the marketplace file at git revision `base` (`[]` when it has no file). */
function entriesAt(root: string, file: string, base: string): unknown[] {
  let text: string;
  try {
    text = execFileSync(
      "git",
      ["show", `${base}:./${relative(root, file).split("\\").join("/")}`],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (e) {
    const stderr = String((e as { stderr?: unknown }).stderr ?? "");
    if (/does not exist|exists on disk, but not in/.test(stderr)) return [];
    throw new Error(`cannot read ${file} at ${base}: ${stderr.trim() || String(e)}`);
  }
  const raw = JSON.parse(text) as unknown;
  return isObj(raw) && Array.isArray(raw.plugins) ? raw.plugins : [];
}

/** A raw entry's version when it is a plain semver (else undefined: not ordered). */
function semverOfRaw(e: unknown): string | undefined {
  const v = keyOfRaw(e).split("@").pop();
  return v !== undefined && parseSemver(v) !== undefined ? v : undefined;
}

/**
 * The rules on the entries published at the base: `marketplace-integrity`, a version the base
 * lists keeps its source (package and integrity); `marketplace-version-decrease`, a version the
 * base does not list must be newer than every version the base lists for that plugin, and a
 * plugin's newest listed version may not be older than the newest the base lists. Display
 * fields (summary, displayName, permissions, homepage) may change, entries may move, and a
 * plugin's older versions may go (one entry per plugin).
 */
function newestVersionsByPlugin(entries: unknown[]): Map<string, string> {
  const newest = new Map<string, string>();
  for (const entry of entries) {
    const v = semverOfRaw(entry);
    const name = isObj(entry) ? String(entry.name) : "?";
    const top = newest.get(name);
    if (v !== undefined && (top === undefined || compareSemver(v, top) > 0)) newest.set(name, v);
  }
  return newest;
}

function checkPublishedBaseEntry(
  c: unknown,
  b: unknown,
  key: string,
  finding: AddMarketplaceFinding,
): void {
  const src = (e: unknown) => (isObj(e) ? e.source : undefined);
  if (isObj(c) && isObj(b) && c.minKernel !== b.minKernel) {
    finding("marketplace-integrity", `${key} must keep its published minKernel`);
  }
  if (canonical(src(c)) !== canonical(src(b))) {
    finding(
      "marketplace-integrity",
      `${key} is published at the base with the source ${canonical(src(b))}, now ` +
        `${canonical(src(c))}: a published version keeps its integrity (bump the version instead)`,
    );
  }
}

function publishedRules(base: unknown[], current: unknown[], file: string): Finding[] {
  const out: Finding[] = [];
  const finding: AddMarketplaceFinding = (rule, message) =>
    out.push({ file, line: 1, rule, message });
  const baseByKey = new Map(base.map((b) => [keyOfRaw(b), b] as const));
  const newest = newestVersionsByPlugin(base);
  /** `name@version` of the entries reported as `marketplace-version-decrease`. */
  const decreased = new Set<string>();
  for (const c of current) {
    const key = keyOfRaw(c);
    const b = baseByKey.get(key);
    if (b !== undefined) {
      checkPublishedBaseEntry(c, b, key, finding);
      continue;
    }
    const v = semverOfRaw(c);
    const top = newest.get(isObj(c) ? String(c.name) : "?");
    if (v !== undefined && top !== undefined && compareSemver(v, top) < 0) decreased.add(key);
  }
  // A plugin's newest listed version may not fall below the newest the base lists, also when it
  // moves back to an older version the base lists too (a base in the older form).
  for (const [name, v] of newestVersionsByPlugin(current)) {
    const top = newest.get(name);
    if (top !== undefined && compareSemver(v, top) < 0) decreased.add(`${name}@${v}`);
  }
  for (const key of decreased) {
    const name = key.slice(0, key.lastIndexOf("@"));
    finding(
      "marketplace-version-decrease",
      `${key} is older than ${newest.get(name)}, which the base lists: an entry's version may only increase`,
    );
  }
  return out;
}

const INDENT = "  ";
/** The formatter's line width (Biome, as the Capybara repositories configure it). */
const LINE_WIDTH = 100;

const isScalar = (v: unknown) => v === null || typeof v !== "object";

/**
 * `marketplace.json` as Biome formats it with a 2-space indent and a 100-column line width: a
 * non-empty object puts each member on its own line; an array of scalars stays on one line when
 * it fits (the trailing comma counted), otherwise one item per line; empty ones are `[]` / `{}`.
 */
export function formatMarketplaceJson(value: unknown): string {
  const render = (v: unknown, depth: number, lead: number, tail: number): string => {
    const pad = INDENT.repeat(depth + 1);
    const close = INDENT.repeat(depth);
    if (Array.isArray(v)) {
      if (v.length === 0) return "[]";
      if (v.every(isScalar)) {
        const flat = `[${v.map((x) => JSON.stringify(x)).join(", ")}]`;
        if (lead + flat.length + tail <= LINE_WIDTH) return flat;
      }
      const items = v.map(
        (x, i) => `${pad}${render(x, depth + 1, pad.length, i < v.length - 1 ? 1 : 0)}`,
      );
      return `[\n${items.join(",\n")}\n${close}]`;
    }
    if (isObj(v)) {
      const keys = Object.keys(v);
      if (keys.length === 0) return "{}";
      const items = keys.map((k, i) => {
        const head = `${pad}${JSON.stringify(k)}: `;
        return `${head}${render(v[k], depth + 1, head.length, i < keys.length - 1 ? 1 : 0)}`;
      });
      return `{\n${items.join(",\n")}\n${close}}`;
    }
    return JSON.stringify(v);
  };
  return `${render(value, 0, 0, 0)}\n`;
}
