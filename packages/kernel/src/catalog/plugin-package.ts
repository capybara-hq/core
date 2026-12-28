import { createHash } from "node:crypto";
import {
  hostSdkProblem,
  iconProblem,
  PLUGIN_MANIFEST_FILE,
  type PluginManifest,
  parsePluginManifest,
  validatePluginPackageJsonFor,
} from "@capybara-hq/plugin-sdk";
import {
  HOST_ZOD_VERSION,
  PackageTgzError,
  packagePath,
  parsePackageJsonFile,
  unpackPackageTgz,
} from "../packages/tgz.js";
import {
  readAgentTemplates,
  readAutomationTemplates,
  readConnectorTemplates,
  readSkills,
  validateExtensionOrContent,
  validatePluginIcons,
  validateSetupGuides,
} from "./plugin-package/components.js";
import { readThemes } from "./plugin-package/themes.js";
import {
  assertDeclarativeUpload,
  decodeUtf8,
  invalid,
  PLUGIN_ICON_MAX_BYTES,
  type PluginContents,
  type PluginPackage,
  type PluginPackageAgentTemplate,
  type PluginPackageAutomationTemplate,
  type PluginPackageConnectorTemplate,
  PluginPackageError,
  type PluginPackageErrorCode,
  type PluginPackageSkill,
  type PluginPackageTheme,
  type PluginThemeProblem,
  pluginThemeError,
  type ReadPluginFilesOptions,
  type ReadPluginPackageOptions,
  themeApiError,
} from "./plugin-package/types.js";

export type {
  PluginContents,
  PluginPackage,
  PluginPackageAgentTemplate,
  PluginPackageAutomationTemplate,
  PluginPackageConnectorTemplate,
  PluginPackageErrorCode,
  PluginPackageSkill,
  PluginPackageTheme,
  PluginThemeProblem,
  ReadPluginFilesOptions,
  ReadPluginPackageOptions,
};
export {
  assertDeclarativeUpload,
  iconProblem,
  PLUGIN_ICON_MAX_BYTES,
  PluginPackageError,
  packagePath,
  pluginThemeError,
  themeApiError,
};

/**
 * Reads a plugin tgz (spec §4.1): `package/.capybara-plugin/plugin.json` plus the skills, connector
 * templates and extension it describes. The tgz is untrusted input and is unpacked by the extension
 * package tgz rules (`packages/tgz.ts` {@link unpackPackageTgz}: size, decompression cap, entry
 * count, regular files only, safe paths under `package/`). No code from the package runs here; the
 * extension's module graph is checked by `readExtensionPackage`. The checks after unpacking live in
 * {@link readPluginFiles}, shared with the git reader (`git-source.ts`), which reads the tree from
 * a commit instead.
 */

/**
 * The content digest of a plugin's files (Decision 5): sha256 (hex) over the file list sorted by
 * path (code unit order), each entry `path + "\0" + sha256(content) + "\n"`. Paths are relative to
 * the plugin root, so a tgz and a git tree of the same files have the same digest. Paths are hashed
 * byte for byte as they were read: no Unicode normalization (an NFC and an NFD spelling of the same
 * name are different files, as they are to git and tar). Both readers refuse control characters in
 * paths, so `\0` and `\n` cannot occur inside a path and the list is unambiguous; a path with one
 * is refused here too.
 */
export function contentDigest(files: ReadonlyMap<string, Uint8Array>): string {
  const h = createHash("sha256");
  for (const path of [...files.keys()].sort()) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused
    if (/[\u0000-\u001f\u007f]/.test(path)) {
      throw new Error(`unsafe path ${JSON.stringify(path)} in a content digest`);
    }
    const data = files.get(path) as Uint8Array;
    h.update(`${path}\0${createHash("sha256").update(data).digest("hex")}\n`);
  }
  return h.digest("hex");
}

/**
 * The version of an archive plugin that has none (spec §5.3): `0.0.0-sha256.h<12>` from the content
 * digest. The `h` keeps the prerelease identifier alphanumeric (twelve hex digits with a leading
 * zero are not valid semver).
 */
export const archiveFallbackVersion = (digest: string): string =>
  `0.0.0-sha256.h${digest.slice(0, 12)}`;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A `plugin.json` with the fields the SDK no longer has dropped: `skills[].pinned` (the pinned
 * suggestion, gone with pinning; skills default-on spec §8). Stored packages are history and still
 * carry it, so every reader of a package passes the manifest through here before parsing. Anything
 * else (not JSON, not an object) is returned as is for the parser to report.
 */
export function withoutRemovedManifestFields(text: string): unknown {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isObj(raw) || !Array.isArray(raw.skills)) return raw;
  return {
    ...raw,
    skills: raw.skills.map((s: unknown) => {
      if (!isObj(s) || !("pinned" in s)) return s;
      const { pinned: _, ...rest } = s;
      return rest;
    }),
  };
}

/**
 * Client code the extension manifest does not declare (an `extension.client` section without
 * `permissions.client: true`), read from the raw plugin.json before it is parsed, so the refusal
 * names it (`client.undeclared`) instead of being one parse problem among others.
 */
function clientUndeclared(text: string): string | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const ext = isObj(raw) ? raw.extension : undefined;
  if (!isObj(ext) || ext.client === undefined) return undefined;
  const perms = isObj(ext.manifest) ? ext.manifest.permissions : undefined;
  if (
    isObj(perms) &&
    (perms.client === true || (isObj(perms.client) && Object.hasOwn(perms.client, "purpose")))
  ) {
    return undefined;
  }
  return `${PLUGIN_MANIFEST_FILE}: extension.client ships client code, but the extension manifest does not declare permissions.client: true; client code must be declared so it is reviewed (capybara-plugin pack writes both)`;
}

/** Runs a step that reports problems as {@link PackageTgzError} (unpacking, package.json). */
async function step<T>(f: () => T | Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof PackageTgzError) return invalid(e.issues);
    throw e;
  }
}

/** {@link step} for synchronous steps. */
function stepSync<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof PackageTgzError) return invalid(e.issues);
    throw e;
  }
}

/**
 * Without package.json only the host SDK check of `validatePluginPackageJsonFor` applies (the
 * peerDependencies rules are about package.json itself).
 */
function hostSdkIssues(manifest: PluginManifest, hostSdkVersion: string): string[] {
  const sdk = manifest.extension?.manifest.sdk;
  const problem = sdk === undefined ? undefined : hostSdkProblem(sdk, hostSdkVersion);
  return problem === undefined ? [] : [problem];
}

/**
 * Reads and validates a plugin tgz (see the file header). Invalid -> {@link PluginPackageError}:
 * `catalog.invalid_manifest` listing every problem it can find, each naming the path it is about
 * (unpacking and manifest parse problems stop at the first stage that fails).
 */
export async function readPluginPackage(
  bytes: Uint8Array,
  opts: ReadPluginPackageOptions,
): Promise<PluginPackage> {
  const unpacked = await step(() => unpackPackageTgz(bytes, opts));
  const files = new Map<string, Uint8Array>(unpacked.map((f) => [f.path, f.data]));
  const fb = opts.fallback !== undefined && !files.has(PLUGIN_MANIFEST_FILE) ? opts.fallback : null;
  const contents = readPluginFiles(files, {
    hostSdkVersion: opts.hostSdkVersion,
    ...(opts.hostZodVersion !== undefined && { hostZodVersion: opts.hostZodVersion }),
    requirePackageJson: fb === null,
    ...(fb !== null && {
      fallbackName: fb.name,
      fallbackVersion: fb.version ?? archiveFallbackVersion(contentDigest(files)),
      fallbackPublisher: fb.publisher,
    }),
  });
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.byteLength,
    ...contents,
  };
}

/** Synthesized `plugin.json` of a skills-only tree without one (Decision 3). */
function fallbackManifest(
  files: Map<string, Uint8Array>,
  opts: ReadPluginFilesOptions,
): PluginManifest | undefined {
  if (opts.requirePackageJson || opts.fallbackName === undefined) return undefined;
  if (opts.fallbackVersion === undefined) return undefined;
  if (![...files.keys()].some((p) => p.startsWith("skills/"))) return undefined;
  const parsed = parsePluginManifest({
    schemaVersion: 1,
    name: opts.fallbackName,
    version: opts.fallbackVersion,
    publisher: opts.fallbackPublisher ?? opts.fallbackName,
    description: `Skills of ${opts.fallbackName} (no ${PLUGIN_MANIFEST_FILE})`,
  });
  if ("errors" in parsed) {
    return invalid(parsed.errors.map((e) => `${PLUGIN_MANIFEST_FILE} (derived): ${e}`));
  }
  return parsed;
}

function parseManifestAndPackageJson(
  files: Map<string, Uint8Array>,
  opts: ReadPluginFilesOptions,
): { manifest: PluginManifest; packageJson: ReturnType<typeof parsePackageJsonFile> | undefined } {
  const pj = files.get("package.json");
  const manifestBytes = files.get(PLUGIN_MANIFEST_FILE);
  const fallback = manifestBytes === undefined ? fallbackManifest(files, opts) : undefined;
  if (manifestBytes === undefined && fallback === undefined) {
    if (pj) stepSync(() => parsePackageJsonFile({ data: pj }));
    return invalid([
      `${PLUGIN_MANIFEST_FILE} not found in the package: a plugin package carries its manifest at that path (build it with \`capybara-plugin pack\`)`,
    ]);
  }

  const packageJson =
    pj === undefined && !opts.requirePackageJson
      ? undefined
      : stepSync(() => parsePackageJsonFile(pj && { data: pj }));

  if (manifestBytes === undefined) {
    return { manifest: fallback as PluginManifest, packageJson };
  }
  const text = decodeUtf8(manifestBytes);
  if (text === undefined) return invalid([`${PLUGIN_MANIFEST_FILE} is not valid UTF-8 text`]);
  const undeclared = clientUndeclared(text);
  if (undeclared !== undefined) throw new PluginPackageError("client.undeclared", [undeclared]);
  const parsed = parsePluginManifest(withoutRemovedManifestFields(text));
  if ("errors" in parsed) {
    return invalid(parsed.errors.map((e) => `${PLUGIN_MANIFEST_FILE}: ${e}`));
  }
  return { manifest: parsed, packageJson };
}

/**
 * Validates a plugin's file tree (paths relative to the plugin root, `/`-separated, already safe):
 * the tgz reader after unpacking and the git reader share every check here. Throws
 * {@link PluginPackageError} like {@link readPluginPackage}.
 */
export function readPluginFiles(
  files: Map<string, Uint8Array>,
  opts: ReadPluginFilesOptions,
): PluginContents {
  const { manifest, packageJson } = parseManifestAndPackageJson(files, opts);
  const issues =
    packageJson !== undefined
      ? validatePluginPackageJsonFor(packageJson, manifest, opts.hostSdkVersion, {
          hostZodVersion: opts.hostZodVersion ?? HOST_ZOD_VERSION,
        })
      : hostSdkIssues(manifest, opts.hostSdkVersion);

  const { skills, skillDirs } = readSkills(files, manifest, opts, issues);
  const { connectorTemplates, templatePaths } = readConnectorTemplates(files, manifest, issues);
  const { agentTemplates, agentPaths } = readAgentTemplates(files, manifest, issues);
  const { themes, themePaths, themeProblems } = readThemes(files, manifest);
  validatePluginIcons(files, manifest, issues);
  const automationTemplates = readAutomationTemplates(
    files,
    manifest,
    agentTemplates,
    connectorTemplates,
    issues,
  );
  validateSetupGuides(files, manifest, connectorTemplates, issues);
  validateExtensionOrContent(
    files,
    manifest,
    {
      skillDirs: skillDirs.length,
      templatePaths: templatePaths.length,
      agentPaths: agentPaths.length,
      themePaths: themePaths.length,
    },
    issues,
  );

  if (issues.length > 0) {
    // Other problems first: the theme problems are listed with them as plain issues.
    invalid([
      ...issues,
      ...themeProblems.flatMap((t) => t.problems.map((p) => `themes/${t.theme}: ${p}`)),
    ]);
  }
  if (themeProblems.length > 0) throw pluginThemeError(themeProblems);
  return {
    packageJson: (packageJson ?? {}) as Record<string, unknown>,
    manifest,
    files,
    skills,
    connectorTemplates,
    agentTemplates,
    themes,
    automationTemplates,
    contentDigest: contentDigest(files),
  };
}
