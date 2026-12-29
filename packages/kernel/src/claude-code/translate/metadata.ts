import {
  CATALOG_ITEM_NAME_RE,
  PLUGIN_MANIFEST_LIMITS,
  SEMVER_VERSION_RE,
} from "@capybara-hq/plugin-sdk";
import semver from "semver";
import {
  CLAUDE_PLUGIN_FILE,
  CLAUDE_STRICT_COMPONENT_KEYS,
  type ClaudeEntryOverlay,
  cut,
  isObj,
  readJsonFile,
  showName,
} from "../manifest.js";
import { item, printable } from "../report.js";
import {
  invalidManifest,
  MAPPED_KEYS,
  NOT_APPLICABLE_KEYS,
  type TranslateContext,
} from "./context.js";

export interface ClaudeMetadata {
  pluginName: string;
  version: string;
  description: string | undefined;
  displayName: string | undefined;
  license: string | undefined;
  homepage: string | undefined;
  repository: string | undefined;
  publisher: string;
  dependencies: { name: string; version: string }[];
}

export function parseRawManifest(files: ReadonlyMap<string, Uint8Array>): {
  manifest: Record<string, unknown>;
  hasManifest: boolean;
} {
  const manifestBytes = files.get(CLAUDE_PLUGIN_FILE);
  if (manifestBytes === undefined) return { manifest: {}, hasManifest: false };
  const r = readJsonFile(manifestBytes);
  if ("problem" in r) invalidManifest(`${CLAUDE_PLUGIN_FILE} is ${r.problem}`);
  if (!isObj(r.value)) invalidManifest(`${CLAUDE_PLUGIN_FILE} must be a JSON object`);
  return { manifest: r.value, hasManifest: true };
}

export function resolvePluginName(
  manifest: Record<string, unknown>,
  hasManifest: boolean,
  fallbackName: string,
): string {
  let name: unknown;
  if (!hasManifest) {
    name = fallbackName;
  } else if (manifest.name !== undefined) {
    name = manifest.name;
  } else {
    invalidManifest(`${CLAUDE_PLUGIN_FILE}: name is required`);
  }
  if (typeof name !== "string" || !CATALOG_ITEM_NAME_RE.test(name)) {
    const label = hasManifest ? `${CLAUDE_PLUGIN_FILE} name` : "plugin name";
    const shown = typeof name === "string" ? showName(name) : String(name);
    invalidManifest(`${label} ${JSON.stringify(shown)} must match ^[a-z0-9][a-z0-9-]{0,63}$`);
  }
  return name;
}

function resolveVersion(
  ctx: TranslateContext,
  manifest: Record<string, unknown>,
  entryVersion: string | undefined,
  fallbackVersion: string,
): string {
  if (
    typeof manifest.version === "string" &&
    SEMVER_VERSION_RE.test(manifest.version) &&
    manifest.version.length <= 256
  ) {
    return manifest.version;
  }
  if (entryVersion !== undefined && SEMVER_VERSION_RE.test(entryVersion)) {
    ctx.field("version_from_entry", "version", { version: entryVersion });
    return entryVersion;
  }
  ctx.field("version_fallback", "version", { version: fallbackVersion });
  return fallbackVersion;
}

function parseSingleDependency(
  d: unknown,
  pluginName: string,
  dependencies: { name: string; version: string }[],
  ctx: TranslateContext,
): void {
  let dn: unknown;
  let range: unknown;
  let marketplace: unknown;
  if (typeof d === "string") {
    const at = d.indexOf("@");
    dn = at < 0 ? d : d.slice(0, at);
    marketplace = at < 0 ? undefined : d.slice(at + 1);
  } else if (isObj(d)) {
    dn = d.name;
    range = d.version;
    marketplace = d.marketplace;
  }
  const label = typeof dn === "string" ? showName(dn) : "?";
  const ignore = (problem: string) =>
    ctx.add(item("unknown_field", "plugin", label, { detail: { problem } }));
  if (typeof dn !== "string" || !CATALOG_ITEM_NAME_RE.test(dn)) {
    ignore("the dependency name must match ^[a-z0-9][a-z0-9-]{0,63}$");
    return;
  }
  if (dn === pluginName || dependencies.some((x) => x.name === dn)) {
    ignore("duplicate dependency or a dependency on itself");
    return;
  }
  if (range !== undefined && (typeof range !== "string" || semver.validRange(range) === null)) {
    ignore("the dependency version must be a semver range");
    return;
  }
  if (dependencies.length >= PLUGIN_MANIFEST_LIMITS.dependencies) {
    ignore("too many dependencies");
    return;
  }
  const v = (range as string | undefined) ?? "*";
  dependencies.push({ name: dn, version: v });
  ctx.add(
    item("dependency_mapped", "plugin", dn, {
      detail: {
        version: v,
        ...(typeof marketplace === "string" && { marketplace: showName(marketplace) }),
      },
    }),
  );
}

function parseDependencies(
  ctx: TranslateContext,
  manifest: Record<string, unknown>,
  pluginName: string,
): { name: string; version: string }[] {
  const dependencies: { name: string; version: string }[] = [];
  if (manifest.dependencies === undefined) return dependencies;
  if (!Array.isArray(manifest.dependencies)) {
    ctx.wrongType("dependencies", "dependencies must be an array");
    return dependencies;
  }
  for (const d of manifest.dependencies) {
    parseSingleDependency(d, pluginName, dependencies, ctx);
  }
  return dependencies;
}

function reportExtraManifestKeys(ctx: TranslateContext, manifest: Record<string, unknown>): void {
  for (const k of NOT_APPLICABLE_KEYS) {
    if (ctx.manifestMap.get(k) !== undefined) ctx.field("not_applicable", k);
  }
  if (manifest.experimental !== undefined) {
    if (isObj(manifest.experimental)) {
      for (const k of Object.keys(manifest.experimental)) {
        ctx.field("not_applicable", `experimental.${showName(k)}`);
      }
    } else ctx.field("not_applicable", "experimental");
  }
  for (const k of Object.keys(manifest)) {
    if (!MAPPED_KEYS.has(k) && !(NOT_APPLICABLE_KEYS as readonly string[]).includes(k)) {
      if (k !== "experimental") ctx.field("unknown_field", showName(k));
    }
  }
  if (manifest.types !== undefined) ctx.add(item("hooks_module", "hook", "types"));
}

function validateOverlay(
  ctx: TranslateContext,
  overlay: ClaudeEntryOverlay | undefined,
  fallbackName: string,
): void {
  if (overlay === undefined) return;
  const entryKeys = Object.keys(overlay.components);
  const entryStrict = entryKeys.filter((k) =>
    (CLAUDE_STRICT_COMPONENT_KEYS as readonly string[]).includes(k),
  );
  if (ctx.hasManifest && !overlay.strict && entryStrict.length > 0) {
    const both = CLAUDE_STRICT_COMPONENT_KEYS.some((k) => ctx.manifestMap.get(k) !== undefined);
    if (both) {
      invalidManifest(
        `marketplace entry ${showName(fallbackName)} sets strict: false and declares components that plugin.json declares too`,
      );
    }
  }
  if (ctx.hasManifest) {
    for (const k of entryKeys) {
      if (!(CLAUDE_STRICT_COMPONENT_KEYS as readonly string[]).includes(k)) {
        ctx.wrongType(
          `entry.${showName(k)}`,
          "this entry field applies only to plugins without plugin.json",
        );
      }
    }
  } else {
    for (const k of NOT_APPLICABLE_KEYS) {
      if (ctx.overlayMap?.get(k) !== undefined) ctx.field("not_applicable", k);
    }
  }
  const used = entryKeys.filter((k) => !ctx.hasManifest || entryStrict.includes(k));
  if (used.length > 0) {
    ctx.field("entry_components_merged", "components", { keys: used.join(", ") });
  }
}

export function extractMetadata(
  ctx: TranslateContext,
  manifest: Record<string, unknown>,
  pluginName: string,
  opts: {
    fallbackName: string;
    fallbackVersion: string;
    fallbackPublisher: string;
    entryVersion?: string;
    overlay?: ClaudeEntryOverlay;
  },
): ClaudeMetadata {
  const version = resolveVersion(ctx, manifest, opts.entryVersion, opts.fallbackVersion);

  const readText = (key: string, max: number): string | undefined => {
    const v = ctx.manifestMap.get(key);
    if (v === undefined) return undefined;
    if (typeof v !== "string") {
      ctx.wrongType(key, `${key} must be a string`);
      return undefined;
    }
    const s = cut(v, max);
    return s === "" ? undefined : s;
  };

  const description = readText("description", PLUGIN_MANIFEST_LIMITS.descriptionChars);
  const displayName = readText("displayName", PLUGIN_MANIFEST_LIMITS.displayNameChars);
  const license = readText("license", 100);
  const homepageRaw = readText("homepage", 2000);
  const homepage =
    homepageRaw !== undefined && /^https:\/\/\S+$/.test(homepageRaw) ? homepageRaw : undefined;
  if (homepageRaw !== undefined && homepage === undefined) {
    ctx.wrongType("homepage", "homepage must be an https URL");
  }
  const repository =
    typeof manifest.repository === "string" ? printable(cut(manifest.repository, 2000)) : undefined;

  let publisher: string | undefined;
  if (manifest.author !== undefined) {
    if (isObj(manifest.author) && typeof manifest.author.name === "string") {
      publisher = cut(manifest.author.name, PLUGIN_MANIFEST_LIMITS.publisherChars) || undefined;
    } else ctx.wrongType("author", "author must be an object with a name");
  }
  if (publisher === undefined) {
    publisher = cut(
      opts.overlay?.publisher ?? opts.fallbackPublisher,
      PLUGIN_MANIFEST_LIMITS.publisherChars,
    );
    ctx.field("publisher_from_marketplace", "publisher", { publisher });
  }

  const dependencies = parseDependencies(ctx, manifest, pluginName);
  reportExtraManifestKeys(ctx, manifest);
  validateOverlay(ctx, opts.overlay, opts.fallbackName);

  return {
    pluginName,
    version,
    description,
    displayName,
    license,
    homepage,
    repository,
    publisher,
    dependencies,
  };
}
