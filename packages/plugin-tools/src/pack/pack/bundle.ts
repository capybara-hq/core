import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type ClientRealm,
  checkEntryImports,
  defineExtension,
  type ExtensionManifest,
  HOST_PROVIDED_PACKAGES,
  type PluginExtensionSection,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { init as lexerInit, parse as lexerParse } from "es-module-lexer";
import { type BuildOptions, build, type Plugin } from "esbuild";
import { buildClient, PackRuleError } from "../client.js";
import { extensionConfigSchemas, formatConfigSchemaProblem } from "../config-schemas.js";
import { listFiles, NOTICES_FILE, thirdPartyNotices } from "./archive.js";

/** The extension entry the packer writes (relative to the package root). */
const EXTENSION_ENTRY = "dist/index.mjs";

/**
 * Prefix for the staging directory created under the OS temp dir (outside the plugin source tree
 * so source scanners never read half-built output); host package imports in the bundle resolve
 * through `node_modules` symlinks created in the staging dir.
 */
export const STAGING_PREFIX = ".capybara-pack-";

/**
 * Create `node_modules/<host-package>` symlinks in the staging dir pointing to the nearest match
 * found walking up from the plugin dir (missing ones are skipped so importing the bundle fails as
 * expected). Symlinks live outside `package/` and are not packed.
 */
async function linkHostPackages(dir: string, stage: string): Promise<void> {
  for (const name of HOST_PROVIDED_PACKAGES) {
    let found: string | undefined;
    for (let d = dir; ; d = dirname(d)) {
      const candidate = join(d, "node_modules", name);
      if (existsSync(candidate)) {
        found = candidate;
        break;
      }
      if (dirname(d) === d) break;
    }
    if (found === undefined) continue;
    const link = join(stage, "node_modules", name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(await realpath(found), link, "dir");
  }
}

/** Dynamically load the bundle entry (separate helper to mirror how the kernel loads it). */
const importBundle = async (file: string) =>
  (await import(pathToFileURL(file).href)) as { default?: unknown };

const BUILTINS = new Set(builtinModules.filter((m) => !m.startsWith("_")));

/**
 * esbuild plugin: externalize all Node built-in modules (with or without `node:`) and normalize
 * them to the `node:` prefix so bundle imports/requires only reference `node:*` per C11.
 */
const nodeBuiltins: Plugin = {
  name: "capybara-node-builtins",
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => {
      const bare = args.path.startsWith("node:") ? args.path.slice(5) : args.path;
      const top = bare.split("/")[0] as string;
      if (args.path.startsWith("node:") || BUILTINS.has(bare) || BUILTINS.has(top)) {
        return { path: `node:${bare}`, external: true };
      }
      return undefined;
    });
  },
};

/**
 * Bundled CJS dependencies may use `require`, `__dirname`, and `__filename`, which ESM lacks:
 * `require` is supplied via `createRequire` from `node:module` (picked up by esbuild's `__require`
 * shim via `typeof require`); `__dirname` and `__filename` are defined under non-colliding names in
 * the banner and substituted via `define` (pointing to `dist/` inside the package).
 */
const BANNER = [
  'import { createRequire as __capybaraCreateRequire } from "node:module";',
  'import { fileURLToPath as __capybaraFileURLToPath } from "node:url";',
  'import { dirname as __capybaraPathDirname } from "node:path";',
  "const require = __capybaraCreateRequire(import.meta.url);",
  "const __capybara_filename = __capybaraFileURLToPath(import.meta.url);",
  "const __capybara_dirname = __capybaraPathDirname(__capybara_filename);",
].join("\n");
const DEFINE = { __dirname: "__capybara_dirname", __filename: "__capybara_filename" };

/** List module imports with es-module-lexer (matching kernel install scanning) and check against the SDK allowlist. */
async function importIssues(code: string): Promise<string[]> {
  await lexerInit;
  const [imports] = lexerParse(code);
  return checkEntryImports(
    imports
      .filter((i) => i.d !== -2)
      .map((i) => ({ name: i.n ?? "", dynamic: i.d > -1, literal: i.n !== undefined })),
  );
}

/**
 * The esbuild options of the extension's server bundle (`src/index.ts`, platform node, only the
 * host-provided packages and Node builtins external), without an output: the packer adds
 * `outfile`; `serverBundleInputs` builds with `write: false` to learn which files the bundle holds.
 */
export function serverBuildOptions(dir: string): BuildOptions {
  return {
    absWorkingDir: dir,
    entryPoints: [join(dir, "src/index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: [...HOST_PROVIDED_PACKAGES],
    plugins: [nodeBuiltins],
    banner: { js: BANNER },
    define: DEFINE,
    charset: "utf8",
    logLevel: "silent",
    metafile: true,
    // Notices of bundled dependencies go to THIRD-PARTY-NOTICES.txt (built from the metafile).
    legalComments: "none",
  };
}

/**
 * The files the extension's server bundle holds (the metafile inputs of {@link serverBuildOptions},
 * absolute and with symlinks resolved), built in memory. `undefined` when the build fails or gives
 * no metafile (callers then treat every file as server code).
 */
export async function serverBundleInputs(pluginDir: string): Promise<Set<string> | undefined> {
  const dir = resolve(pluginDir);
  try {
    const result = await build({ ...serverBuildOptions(dir), write: false });
    if (result.errors.length > 0 || result.metafile === undefined) return undefined;
    const out = new Set<string>();
    for (const input of Object.keys(result.metafile.inputs)) {
      // a namespaced input (`<define:…>`, a plugin's virtual module) is no file of the plugin
      if (/^[a-z-]+:/i.test(input)) continue;
      const abs = resolve(dir, input);
      out.add(existsSync(abs) ? await realpath(abs) : abs);
    }
    return out;
  } catch {
    return undefined;
  }
}

/**
 * Bundles `src/index.ts` into `<stage>/package/dist/index.mjs` (esbuild, single-file ESM), checks
 * the bundle's imports, imports it and runs its default export through defineExtension. Returns the
 * bundle, the defined manifest and the bundled inputs (for the notices).
 */
async function buildAndImport(
  dir: string,
  label: string,
  stage: string,
): Promise<{ code: Buffer; m: ExtensionManifest; inputs: string[] }> {
  await linkHostPackages(dir, stage);
  const entryOut = join(stage, "package", EXTENSION_ENTRY);
  const result = await build({ ...serverBuildOptions(dir), outfile: entryOut });
  if (result.errors.length > 0) {
    throw new Error(`${label}: esbuild failed: ${result.errors.map((e) => e.text).join("; ")}`);
  }
  const code = await readFile(entryOut);
  const issues = await importIssues(code.toString("utf8"));
  if (issues.length > 0) throw new Error(`${label}: ${issues.join("; ")}`);

  const mod = await importBundle(entryOut);
  if (typeof mod.default !== "object" || mod.default === null) {
    throw new Error(`${label}: the bundle has no default export object`);
  }
  // defineExtension refuses config.org too; this check comes first to name the migration
  const config = (mod.default as { config?: unknown }).config;
  if (typeof config === "object" && config !== null && Object.hasOwn(config, "org")) {
    throw new Error(
      `${label}: config.org was removed: move org fields into config.deployment (every field an org may override is a deployment field without platformOnly)`,
    );
  }
  const m = defineExtension(mod.default as ExtensionManifest);
  return { code, m, inputs: Object.keys(result.metafile?.inputs ?? {}) };
}

/**
 * The extension a plugin directory's `src/index.ts` defines, bundled and imported the way the
 * packer does (in a `.capybara-pack-*` staging dir under the system temp dir, removed afterwards).
 * For checks that need the module (config forms); throws what packing would throw.
 */
export async function importPluginExtension(pluginDir: string): Promise<ExtensionManifest> {
  const dir = resolve(pluginDir);
  const stage = await realpath(await mkdtemp(join(tmpdir(), STAGING_PREFIX)));
  try {
    return (await buildAndImport(dir, dir, stage)).m;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/** The files {@link buildClient} wrote, keyed by their package path (`dist/client/…`). */
export async function readClientFiles(stage: string): Promise<Map<string, Buffer>> {
  const root = join(stage, "package");
  const out = new Map<string, Buffer>();
  for (const f of await listFiles(join(root, "dist", "client"))) {
    const rel = posix.join("dist/client", f);
    out.set(rel, await readFile(join(root, rel)));
  }
  return out;
}

async function copyDirIntoFiles(
  sourceDir: string,
  targetPrefix: string,
  files: Map<string, Buffer>,
): Promise<void> {
  for (const f of await listFiles(sourceDir)) {
    files.set(posix.join(targetPrefix, f), await readFile(join(sourceDir, f)));
  }
}

async function attachExtensionClient(
  dir: string,
  label: string,
  stage: string,
  realm: ClientRealm | undefined,
  m: ExtensionManifest,
  files: Map<string, Buffer>,
  extension: PluginExtensionSection,
): Promise<void> {
  const client = await buildClient(dir, stage, realm);
  if (client === null && m.permissions?.client === true) {
    throw new PackRuleError(
      "client-undeclared",
      `${label}: the extension declares permissions.client: true but the plugin has no client code (src/client.ts[x] or client/styles/*.css)`,
    );
  }
  if (client === null) return;
  if (m.permissions?.client !== true) {
    throw new PackRuleError(
      "client-undeclared",
      `${label}: the plugin has client code (src/client.ts[x], client/) but its extension does not declare permissions.client: true`,
    );
  }
  for (const [path, data] of await readClientFiles(stage)) files.set(path, data);
  extension.client = client;
}

/**
 * Bundles the extension `src/index.ts`:
 * 1. esbuild bundles it into the single-file ESM `dist/index.mjs` (platform node, target node24),
 *    with only {@link HOST_PROVIDED_PACKAGES} and Node builtins (rewritten to `node:*`) external;
 *    CJS dependencies work through the createRequire banner;
 * 2. the bundle's imports are checked (allowlist, no non-literal dynamic import), the bundle is
 *    imported and its default export goes through defineExtension; `staticManifestOf` gives the
 *    static manifest, whose version must equal the package.json version;
 *    the config schemas become `extension.configSchemas` (`configJsonSchema`; refused when their
 *    hints have problems, {@link extensionConfigSchemas});
 * 3. `migrations/` (when the manifest declares migrations, which must resolve to the plugin's
 *    `migrations/`), `ui/` (when present) and THIRD-PARTY-NOTICES.txt join the files.
 *
 * Temporary files live in `.capybara-pack-*` under the system temp dir and are removed afterwards.
 */
export async function bundleExtension(
  dir: string,
  label: string,
  pkgVersion: unknown,
  realm: ClientRealm | undefined,
): Promise<{ files: Map<string, Buffer>; extension: PluginExtensionSection }> {
  const stage = await realpath(await mkdtemp(join(tmpdir(), STAGING_PREFIX)));
  try {
    const { code, m, inputs } = await buildAndImport(dir, label, stage);
    if (m.version !== pkgVersion) {
      throw new Error(
        `${label}: manifest version ${m.version} does not match package.json version ${String(pkgVersion)}`,
      );
    }
    const config = extensionConfigSchemas(m.config, m.provides, m.channelConnectionSchema);
    if (config.problems.length > 0) {
      throw new Error(
        `${label}: invalid config UI hints: ${config.problems.map(formatConfigSchemaProblem).join("; ")}`,
      );
    }

    const files = new Map<string, Buffer>([[EXTENSION_ENTRY, code]]);
    const extension: PluginExtensionSection = {
      entry: `./${EXTENSION_ENTRY}`,
      manifest: staticManifestOf(m),
    };
    if (m.migrations !== undefined) {
      const from = resolve(dir, "src", m.migrations);
      if (from !== join(dir, "migrations")) {
        throw new Error(
          `${label}: manifest migrations "${m.migrations}" must resolve to <plugin>/migrations`,
        );
      }
      await copyDirIntoFiles(from, "migrations", files);
      extension.migrations = "./migrations";
    }
    if (existsSync(join(dir, "ui"))) {
      await copyDirIntoFiles(join(dir, "ui"), "ui", files);
      extension.ui = "./ui";
    }
    if (config.schemas.deployment !== undefined || config.schemas.channel !== undefined) {
      extension.configSchemas = config.schemas;
    }
    await attachExtensionClient(dir, label, stage, realm, m, files, extension);
    const notices = await thirdPartyNotices(dir, inputs);
    if (notices !== undefined) files.set(NOTICES_FILE, Buffer.from(notices));
    return { files, extension };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
