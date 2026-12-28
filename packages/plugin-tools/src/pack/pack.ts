import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  appearanceIssues,
  type ClientRealm,
  crossCheckAutomationTemplates,
  iconProblem,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MANIFEST_LIMITS,
  type PluginClientSection,
  type PluginExtensionSection,
  type PluginManifest,
  parsePluginManifest,
  pluginIconPaths,
  SDK_VERSION,
  type StaticExtensionManifest,
  themeIdOf,
  validatePluginPackageJsonFor,
} from "@capybara-hq/plugin-sdk";
import { themePathsOf } from "../check/themes.js";
import { buildClient, clientEntrySource, hasClientSources, PackRuleError } from "./client.js";
import {
  extraFiles,
  METADATA_FIELDS,
  makeTgz,
  NOTICES_FILE,
  pickMetadata,
  tgzName,
} from "./pack/archive.js";
import {
  bundleExtension,
  importPluginExtension,
  readClientFiles,
  STAGING_PREFIX,
  serverBuildOptions,
  serverBundleInputs,
} from "./pack/bundle.js";
import { contentFiles } from "./pack/content.js";
import { checkSetupGuides, manifestError, readSourceManifest, stripDot } from "./pack/manifest.js";

export {
  importPluginExtension,
  METADATA_FIELDS,
  NOTICES_FILE,
  readSourceManifest,
  STAGING_PREFIX,
  serverBuildOptions,
  serverBundleInputs,
};

/**
 * The result of packing: the tgz path, its hex sha256 and the `.capybara-plugin/plugin.json`
 * written into it (the extension's static manifest is `manifest.extension?.manifest`).
 */
export interface PackResult {
  file: string;
  sha256: string;
  manifest: PluginManifest;
  /**
   * Entries of the plugin's package.json `files` that are not in the package (directories other than
   * `dist` / `migrations` / `ui` / `skills` / `connectors` / `.capybara-plugin`, globs, missing paths). Callers print them; `check:plugin-pack` fails.
   */
  dropped: string[];
  /**
   * Setup guide validator warnings (e.g. a text variable outside quotes in a yaml block), each
   * `<label>: setupGuides <id>: <file>:<line>: <message>`. Callers print them; they fail neither
   * `pack` nor `check` (errors do: {@link packPlugin} throws).
   */
  warnings: string[];
}

function validateClientRealm(
  label: string,
  hasExtension: boolean,
  hasBrowserEntry: boolean,
  clientRealm: ClientRealm | undefined,
): void {
  if (!hasExtension && hasBrowserEntry) {
    throw new PackRuleError(
      "client-undeclared",
      `${label}: a browser entry needs src/index.ts and permissions.client`,
    );
  }
  if (hasBrowserEntry && clientRealm === undefined) {
    throw new PackRuleError(
      "client-realm",
      `${label}: a browser entry needs client.realm in ${PLUGIN_MANIFEST_FILE}: declare "inPage" (runs in the page under browser full-access review) or "isolated"`,
    );
  }
  if (!hasBrowserEntry && clientRealm !== undefined) {
    throw new PackRuleError(
      "client-realm",
      `${label}: declare client.realm exactly when the plugin has a browser entry`,
    );
  }
}

async function buildDeclarativeClient(
  dir: string,
): Promise<{ client: PluginClientSection | null; clientFiles: Map<string, Buffer> }> {
  if (!(await hasClientSources(dir))) {
    return { client: null, clientFiles: new Map<string, Buffer>() };
  }
  const stage = await realpath(await mkdtemp(join(tmpdir(), STAGING_PREFIX)));
  try {
    const client = await buildClient(dir, stage);
    const clientFiles = await readClientFiles(stage);
    return { client, clientFiles };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function triggerEmitTypes(manifest: StaticExtensionManifest | undefined): Set<string> {
  const out = new Set<string>();
  for (const entry of manifest?.permissions?.triggers?.emit ?? []) {
    if (typeof entry === "string") out.add(entry);
    else if ("value" in entry) out.add(entry.value);
    else for (const covered of entry.covers) out.add(covered);
  }
  return out;
}

function buildPackedPackageJson(
  srcPkg: Record<string, unknown>,
  extension: PluginExtensionSection | undefined,
): Record<string, unknown> {
  const deps = (srcPkg.dependencies ?? {}) as Record<string, string>;
  return {
    name: srcPkg.name,
    version: srcPkg.version,
    type: "module",
    ...(srcPkg.license === undefined ? {} : { license: srcPkg.license }),
    ...pickMetadata(srcPkg),
    ...(extension === undefined
      ? {}
      : {
          // the entry fields make an installed plugin resolvable by package name (a plugin
          // repository's tests load model-fake from npm with `createRequire(...).resolve(name)`)
          main: extension.entry,
          exports: { ".": extension.entry },
          peerDependencies: {
            "@capybara-hq/plugin-sdk": extension.manifest.sdk,
            zod: deps.zod ?? "^4.0.0",
          },
        }),
  };
}

function validatePackedIcons(
  label: string,
  parsed: PluginManifest,
  files: ReadonlyMap<string, Buffer>,
): void {
  // Validate the exact bytes that will ship, including any package.json file overlaps.
  for (const path of new Set(pluginIconPaths(parsed))) {
    const data = files.get(stripDot(path));
    if (!data) throw new Error(`${label}: missing named icon ${path}`);
    const problem = iconProblem(path, data);
    if (problem) throw new Error(`${label}: ${problem}`);
  }
}

/**
 * Packs a plugin directory into a plugin package (spec §4.1):
 * 1. reads and validates the source `.capybara-plugin/plugin.json` (it must not carry
 *    `extension`);
 * 2. when `src/index.ts` exists, bundles the extension ({@link bundleExtension}) and sets
 *    `extension = { entry: "./dist/index.mjs", manifest, migrations?: "./migrations", ui?: "./ui" }`;
 *    a declarative plugin (no `src/index.ts`) runs no esbuild. Its optional CSS and assets
 *    become the top-level `client` section; a browser entry needs an extension and a realm.
 * 3. ships `skills/**`, `connectors/*.json`, `agents/*.md`, `themes/*.json` with their assets and the listed paths ({@link contentFiles}), README,
 *    LICENSE, NOTICE and the plain files of package.json `files` ({@link extraFiles});
 * 4. writes a package.json with only name / version / type / license / {@link METADATA_FIELDS}
 *    and, with an extension, `main` / `exports` (the entry) and peerDependencies (no `capybara`
 *    section), and the final
 *    `plugin.json`, both validated with the SDK (`parsePluginManifest`,
 *    `validatePluginPackageJsonFor`);
 * 5. writes a reproducible tgz with the `package/` prefix to `outDir/<npm-style file name>`.
 */
export async function packPlugin(pluginDir: string, outDir: string): Promise<PackResult> {
  const dir = resolve(pluginDir);
  const srcPkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const label = typeof srcPkg.name === "string" ? srcPkg.name : dir;
  const { clientRealm, ...source } = await readSourceManifest(dir, label);
  const content = await contentFiles(dir, label, source);
  const hasExtension = existsSync(join(dir, "src/index.ts"));
  validateClientRealm(label, hasExtension, clientEntrySource(dir) !== undefined, clientRealm);

  const { client, clientFiles } = hasExtension
    ? { client: null, clientFiles: new Map<string, Buffer>() }
    : await buildDeclarativeClient(dir);
  const hasContent =
    hasExtension ||
    client !== null ||
    content.skills > 0 ||
    content.templates > 0 ||
    content.agents > 0 ||
    content.themes > 0;
  if (!hasContent) {
    throw new Error(
      `${label}: a plugin must contain an extension, a skill, a connector template, an agent template, a theme or a stylesheet`,
    );
  }
  const ext = hasExtension
    ? await bundleExtension(dir, label, srcPkg.version, clientRealm)
    : undefined;
  if (ext === undefined && source.setupGuides?.some((g) => g.place === "channel-connection")) {
    throw new Error(
      `${label}: a channel-connection setup guide needs the plugin's extension to provide channel@1 (src/index.ts)`,
    );
  }
  const warnings = checkSetupGuides(label, source, content.files, ext?.extension.manifest);
  // extension tool keys are registered at runtime, so own-tool grants are checked at activation
  const automationErrors = crossCheckAutomationTemplates(content.automations, {
    agentNames: content.agentNames,
    emitTypes: triggerEmitTypes(ext?.extension.manifest),
    connectorTemplateIds: content.connectorTemplateIds,
  });
  if (automationErrors.length > 0) throw new Error(`${label}: ${automationErrors.join("; ")}`);

  const files = new Map<string, Buffer>([...(ext?.files ?? []), ...clientFiles, ...content.files]);
  const extra = await extraFiles(dir, srcPkg.files);
  for (const [path, data] of extra.files) {
    if (path.startsWith("dist/client/")) {
      throw new PackRuleError(
        "client-undeclared",
        `${label}: pack client files from src/client.ts[x] or client/, not package.json files`,
      );
    }
    files.set(path, data);
  }

  const manifest: PluginManifest =
    ext === undefined
      ? { ...source, ...(client !== null && { client }) }
      : { ...source, extension: ext.extension };
  const parsed = parsePluginManifest(manifest);
  if ("errors" in parsed) {
    throw manifestError(`${label}: packed ${PLUGIN_MANIFEST_FILE}`, parsed.errors);
  }
  // the theme ids are known only after the scan (the manifest may omit `themes`)
  const themeIssues = appearanceIssues(
    parsed,
    themePathsOf(dir).paths.map((p) => themeIdOf(p)),
  );
  if (themeIssues.length > 0) {
    throw new PackRuleError("appearance-invalid", `${label}: ${themeIssues.join("; ")}`);
  }

  const pkg = buildPackedPackageJson(srcPkg, ext?.extension);
  const pkgIssues = validatePluginPackageJsonFor(pkg, parsed, SDK_VERSION);
  if (pkgIssues.length > 0) throw new Error(`${label}: ${pkgIssues.join("; ")}`);
  files.set("package.json", Buffer.from(`${JSON.stringify(pkg, null, 2)}\n`));
  // The packed text is pretty-printed while the config schema caps measure compact JSON: the text
  // itself must stay under the reader's limit, or the kernel would refuse the package unread.
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  if (manifestText.length > PLUGIN_MANIFEST_LIMITS.manifestChars) {
    throw new Error(
      `${label}: packed ${PLUGIN_MANIFEST_FILE} is ${manifestText.length} characters, over the ` +
        `${PLUGIN_MANIFEST_LIMITS.manifestChars} limit (PLUGIN_MANIFEST_LIMITS.manifestChars); ` +
        "make the config schemas smaller",
    );
  }
  files.set(PLUGIN_MANIFEST_FILE, Buffer.from(manifestText));
  validatePackedIcons(label, parsed, files);

  const tgz = await makeTgz(files);
  await mkdir(outDir, { recursive: true });
  const file = resolve(outDir, tgzName(String(srcPkg.name), String(srcPkg.version)));
  await writeFile(file, tgz);
  return {
    file,
    sha256: createHash("sha256").update(tgz).digest("hex"),
    manifest: parsed,
    dropped: extra.dropped,
    warnings,
  };
}
