import { readdir, readFile } from "node:fs/promises";
import { dirname, join, posix, relative, resolve as resolvePath } from "node:path";
import {
  checkEntryImports,
  type EntryImport,
  isSafePackagePath,
  type LocalizedName,
  PLUGIN_MANIFEST_FILE,
  type PluginExtensionSection,
  parsePluginManifest,
  staticPermissionDeclarations,
} from "@capybara-hq/plugin-sdk";
import { init as lexerInit, parse as lexerParse } from "es-module-lexer";
import {
  PluginPackageError,
  readPluginPackage,
  withoutRemovedManifestFields,
} from "../catalog/plugin-package.js";
import { MIGRATION_FILE_RE, readMigrationFiles } from "../db/migrator.js";
import { pluginSchemaName } from "../db/plugin-schema-name.js";
import { ApiError } from "../errors.js";
import {
  HOST_ZOD_VERSION,
  PACKAGE_TGZ_LIMITS,
  PackageTgzError,
  type PackageTgzLimits,
  packagePath,
  unpackPackageTgz,
} from "../packages/tgz.js";
import { mkdirExact, writeFileExact } from "./exact-mode.js";
import type { PackageFileDigests } from "./package-files.js";
import { buildPermissionSet, type PermissionSet, parseCreatedTables } from "./permission-set.js";
import { migrationWarnings, warningsDigest } from "./permission-view.js";

/**
 * Reading and validating an extension package: a plugin tgz (`readPluginPackage`,
 * `catalog/plugin-package.ts`: unpacking by the rules of `packages/tgz.ts`, plugin.json, the
 * package.json rules of plugin-sdk `validatePluginPackageJsonFor`, the pre-0.1.0 format rejected)
 * with an `extension` section. On top of the plugin rules:
 *
 * - import 白名单：用 es-module-lexer（2.3.2，固定版本）静态分析 entry 及其包内相对 import 到的模块：
 *   静态 import / `export ... from` / 字面量动态 `import()` 只许 `node:*`、宿主两包（含子路径）与包内相对路径；
 *   **非字面量的动态 `import()` 拒绝**。相对路径解析后必须仍在包内、指向包里存在的 `.mjs` / `.js`，并同样被扫描。
 * - `require`：ESM 里没有 `require` 绑定，bundle 只能经 `node:module` 的 `createRequire` 得到它（打包工具的横幅
 *   就是这样给打进来的 CJS 依赖用的）。这里**不**静态分析 `require(...)`：一是 bundle 里大量 `require("x")`
 *   字样出现在字符串 / 代码生成模板里（实测 connector-mcp 里 ajv 的模板、object-store-s3 的报错文案），正则必然误报，
 *   为此在安装路径上引入完整 JS 解析器不值得；二是插件本来就以批准过的代码在进程内运行（权限是治理而非沙箱），
 *   拦 `require` 拦不住 `process.getBuiltinModule`。打包工具在构建时已保证 require 只指向 `node:*` 与宿主包
 *   （其余全部打进 bundle）；插件目录不在宿主 `node_modules` 的上游路径里，漏打的 `require("x")` 加载时找不到，
 *   安装记录转为 failed。
 */

/** Limits on unpacking an extension package (the shared tgz limits). */
export const EXTENSION_PACKAGE_LIMITS = PACKAGE_TGZ_LIMITS;
export { HOST_ZOD_VERSION };

/** Unpack limits: `maxBytes` is `packages.maxBytes`; the rest default to {@link EXTENSION_PACKAGE_LIMITS}. */
export type ExtensionPackageLimits = PackageTgzLimits;

/**
 * Codes of {@link ExtensionPackageError}: an invalid package, a plugin without an
 * extension (nothing to install on the deployment), or client code the extension manifest does not
 * declare.
 */
export type ExtensionPackageErrorCode =
  | "extension.package_invalid"
  | "extension.no_extension"
  | "client.undeclared";

/** The extension package is invalid; `issues` lists the problems (English, shown to the admin). */
export class ExtensionPackageError extends Error {
  readonly code: ExtensionPackageErrorCode;
  readonly issues: string[];
  constructor(issues: string[], code: ExtensionPackageErrorCode = "extension.package_invalid") {
    super(
      code === "extension.package_invalid"
        ? `Invalid plugin package: ${issues[0] ?? "unknown problem"}`
        : (issues[0] ?? code),
    );
    this.name = "ExtensionPackageError";
    this.code = code;
    this.issues = issues;
  }
}

/** The API error for an {@link ExtensionPackageError} (its code, message and issues as details). */
export function extensionPackageApiError(e: ExtensionPackageError): ApiError {
  return new ApiError(e.code, e.message, e.issues);
}

/**
 * The extension of a read package: the plugin's {@link PluginExtensionSection} (paths start with
 * `./`; resolve them with {@link packagePath}) plus the plugin's name and version.
 */
export type ExtensionPackageSection = PluginExtensionSection & { name: string; version: string };

/** A read and validated extension package. Paths are relative to the package root (no `package/`). */
export interface ExtensionPackage {
  /** Hex sha256 of the whole tgz. */
  sha256: string;
  /** tgz bytes. */
  size: number;
  packageJson: Record<string, unknown>;
  section: ExtensionPackageSection;
  /** The plugin.json `displayName`, when the plugin has one. */
  displayName?: LocalizedName;
  files: { path: string; size: number }[];
  /** Migration-named SQL directly in the `extension.migrations` directory, sorted by file name. */
  migrationSql: { file: string; sql: string }[];
}

/** The client code of an extension in a review. */
export interface PackageClientReview {
  /** Entry, styles and assets in that order; `path` is the manifest key (`./dist/client/...`). */
  files: { path: string; size: number }[];
  /** Total bytes. */
  totalBytes: number;
  /** The client API version the bundle was built against. */
  apiVersion: number;
}

/** The client code of a read extension package for its review (sizes from the package's files). */
export function reviewPackageClient(pkg: ExtensionPackage): PackageClientReview | undefined {
  const c = pkg.section.client;
  if (c === undefined) return undefined;
  const sizes = new Map(pkg.files.map((f) => [f.path, f.size]));
  const files = [
    ...(c.entry !== undefined ? [c.entry] : []),
    ...(c.styles ?? []),
    ...(c.assets ?? []),
  ].map((path) => {
    // checkClientFiles ran first: every listed file is in the package
    const size = sizes.get(path.slice(2));
    if (size === undefined) throw new Error(`client file ${path} is not in the package`);
    return { path, size };
  });
  return {
    files,
    totalBytes: files.reduce((n, f) => n + f.size, 0),
    apiVersion: c.apiVersion,
  };
}

/** Options of {@link readExtensionPackage}; `hostZodVersion` defaults to {@link HOST_ZOD_VERSION}. */
export interface ReadExtensionPackageOptions extends ExtensionPackageLimits {
  hostSdkVersion: string;
  hostZodVersion?: string;
}

const fail = (issue: string): never => {
  throw new ExtensionPackageError([issue]);
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const utf8 = (path: string, data: Uint8Array): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return fail(`${path} is not valid UTF-8 text`);
  }
};

/** 扫描一个模块的 import（es-module-lexer）；`import.meta` 不算 import。 */
function scanImports(path: string, code: string): EntryImport[] {
  let imports: ReturnType<typeof lexerParse>[0];
  try {
    [imports] = lexerParse(code, path);
  } catch (e) {
    return fail(`${path} is not valid ES module syntax: ${errMsg(e)}`);
  }
  const out: EntryImport[] = [];
  for (const i of imports) {
    if (i.d === -2) continue; // import.meta
    const dynamic = i.d > -1;
    out.push({ name: i.n ?? "", dynamic, literal: i.n !== undefined });
  }
  return out;
}

/** 从 entry 出发，沿包内相对 import 逐个扫描，汇总问题。 */
function checkModuleGraph(entry: string, byPath: Map<string, Uint8Array>): string[] {
  const issues: string[] = [];
  const queue = [entry];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const path = queue.shift() as string;
    if (visited.has(path)) continue;
    visited.add(path);
    const specs = scanImports(path, utf8(path, byPath.get(path) as Uint8Array));
    for (const msg of checkEntryImports(specs)) issues.push(`${path}: ${msg}`);
    for (const s of specs) {
      if (!s.name.startsWith("./") && !s.name.startsWith("../")) continue;
      const target = posix.normalize(posix.join(posix.dirname(path), s.name));
      if (target.startsWith("../") || target === ".." || !isSafePackagePath(target)) {
        issues.push(`${path}: import "${s.name}" points outside the package`);
        continue;
      }
      if (!byPath.has(target)) {
        issues.push(`${path}: import "${s.name}" not found in the package`);
        continue;
      }
      if (!target.endsWith(".mjs") && !target.endsWith(".js")) {
        issues.push(`${path}: import "${s.name}" must point to a .mjs or .js module`);
        continue;
      }
      queue.push(target);
    }
  }
  return issues;
}

/** Maps an error of `readPluginPackage` to the extension package error. */
const fromPluginPackageError = (e: PluginPackageError): ExtensionPackageError =>
  new ExtensionPackageError(
    e.issues,
    e.code === "client.undeclared" ? "client.undeclared" : "extension.package_invalid",
  );

/**
 * Reads and validates an extension package without running any code from it: a plugin tgz
 * (`readPluginPackage`) with an `extension` section, whose entry's module graph passes the import
 * rules (file header) and whose `extension.migrations` SQL is collected. Invalid ->
 * {@link ExtensionPackageError} (listing every problem it can find; problems while unpacking stop
 * at the first): `extension.no_extension` for a plugin without an extension, otherwise
 * `extension.package_invalid`.
 */
export async function readExtensionPackage(
  bytes: Uint8Array,
  opts: ReadExtensionPackageOptions,
): Promise<ExtensionPackage> {
  let plugin: Awaited<ReturnType<typeof readPluginPackage>>;
  try {
    plugin = await readPluginPackage(bytes, opts);
  } catch (e) {
    if (e instanceof PluginPackageError) throw fromPluginPackageError(e);
    throw e;
  }
  const { manifest, files } = plugin;
  const ext = manifest.extension;
  if (ext === undefined) {
    throw new ExtensionPackageError(
      [
        `plugin ${manifest.name} has no extension (no "extension" in ${PLUGIN_MANIFEST_FILE}); import it into the catalog instead`,
      ],
      "extension.no_extension",
    );
  }

  await lexerInit;
  const issues = checkModuleGraph(packagePath(ext.entry), files);
  const migrationSql: ExtensionPackage["migrationSql"] = [];
  if (ext.migrations !== undefined) {
    const dir = packagePath(ext.migrations);
    for (const [path, data] of files) {
      if (!path.startsWith(`${dir}/`)) continue;
      const file = path.slice(dir.length + 1);
      if (file.includes("/") || !MIGRATION_FILE_RE.test(file)) continue;
      migrationSql.push({ file, sql: utf8(path, data) });
    }
    migrationSql.sort((a, b) => {
      if (a.file < b.file) return -1;
      return a.file > b.file ? 1 : 0;
    });
  }
  if (issues.length > 0) throw new ExtensionPackageError(issues);

  return {
    sha256: plugin.sha256,
    size: plugin.size,
    packageJson: plugin.packageJson,
    section: { ...ext, name: manifest.name, version: manifest.version },
    ...(manifest.displayName !== undefined && { displayName: manifest.displayName }),
    files: [...files].map(([path, data]) => ({ path, size: data.byteLength })),
    migrationSql,
  };
}

/**
 * The package's permission set from the static manifest and the migration SQL only (review runs no
 * extension code), in the same shape as `computePermissionSet` on the real module (config fields
 * keep only path / secret).
 */
export function permissionSetOfPackage(p: ExtensionPackage): PermissionSet {
  return permissionSetOfSection(p.section, p.migrationSql);
}

/**
 * Same as {@link permissionSetOfPackage}, from the extension section and the migration SQL (the host
 * uses it on the locally synced package for the permission gate without importing the module: no
 * extension code, top-level code included, runs before approval).
 */
export function permissionSetOfSection(
  section: Pick<PluginExtensionSection, "manifest">,
  migrationSql: { file: string; sql: string }[],
): PermissionSet {
  const m = section.manifest;
  const declaration = staticPermissionDeclarations(m);
  const schema = pluginSchemaName(m.name);
  const tables = migrationSql.flatMap((f) => parseCreatedTables(f.sql, schema));
  const strip = (fs: { path: string; secret: boolean }[]) =>
    fs.map((f) => ({ path: f.path, secret: f.secret }));
  return buildPermissionSet({
    provides: declaration.provides,
    requires: declaration.requires,
    optional: declaration.optional,
    config: { deployment: strip(m.config.deployment) },
    tables,
    permissions: declaration.permissions,
    purposes: declaration.purposes,
    warningsDigest: warningsDigest(migrationWarnings(migrationSql, m.name)),
  });
}

/**
 * Reads the migration SQL in `extension.migrations` under the locally unpacked directory `root` (not
 * recursive, only files with migration names, sorted by name), in the same shape as the
 * `migrationSql` of {@link readExtensionPackage}; empty when no migrations are declared. With
 * `reviewed` (the package's digests from its verified bytes), the files are checked against them
 * and the returned SQL is exactly the checked bytes (`readMigrationFiles`).
 */
export async function readMigrationSql(
  root: string,
  section: Pick<PluginExtensionSection, "migrations">,
  reviewed?: PackageFileDigests,
): Promise<{ file: string; sql: string }[]> {
  if (section.migrations === undefined) return [];
  const path = packagePath(section.migrations);
  const files = await readMigrationFiles(
    resolvePath(root, path),
    "the package",
    reviewed && { path, files: reviewed },
  );
  return files.map(({ name, content }) => ({ file: name, sql: content }));
}

/**
 * The plugin.json `displayName` of the plugin a config-declared extension module belongs to: the
 * `.capybara-plugin/plugin.json` beside the nearest `package.json` above the module's directory
 * `dir`. Nothing when there is no such file or it names another plugin than the extension `name`
 * (a module inside some other plugin's directory); `problem` when it cannot be read or is not a
 * valid plugin.json (the extension then has no display name of its own).
 */
export async function declaredDisplayName(
  dir: string,
  name: string,
): Promise<{ displayName?: LocalizedName; problem?: string }> {
  let root: string | undefined;
  for (let d = resolvePath(dir); ; ) {
    try {
      await readFile(join(d, "package.json"));
      root = d;
      break;
    } catch {
      // none here: go up
    }
    const up = dirname(d);
    if (up === d) return {};
    d = up;
  }
  let text: string;
  try {
    text = await readFile(join(root, PLUGIN_MANIFEST_FILE), "utf8");
  } catch {
    return {};
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { problem: `${PLUGIN_MANIFEST_FILE} is not valid JSON: ${errMsg(e)}` };
  }
  // another plugin's plugin.json (valid or not) says nothing about this extension
  const named = (json as { name?: unknown } | null)?.name;
  if (typeof named === "string" && named !== name) return {};
  const m = parsePluginManifest(withoutRemovedManifestFields(text));
  if ("errors" in m) return { problem: m.errors.slice(0, 3).join("; ") };
  if (m.name !== name) return {};
  return m.displayName === undefined ? {} : { displayName: m.displayName };
}

/**
 * Unpacks the package into `dir` (dropping the `package/` prefix). `dir` must not exist or be empty;
 * the unpack rules and limits are the same as {@link readExtensionPackage} (paths, file types, entry
 * count and unpacked size; pass the same `limits`, i.e. `packages.maxBytes`), and the package should
 * have been validated with it first. Files 0644, directories 0755, written with `wx` (no overwrite,
 * no following existing links).
 */
export async function extractExtensionPackage(
  bytes: Uint8Array,
  dir: string,
  limits: ExtensionPackageLimits,
): Promise<void> {
  let files: Awaited<ReturnType<typeof unpackPackageTgz>>;
  try {
    files = await unpackPackageTgz(bytes, limits);
  } catch (e) {
    if (e instanceof PackageTgzError) throw new ExtensionPackageError(e.issues);
    throw e;
  }
  const root = resolvePath(dir);
  let existing: string[] = [];
  try {
    existing = await readdir(root);
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") throw e;
  }
  if (existing.length > 0) throw new Error(`extract target ${root} is not empty`);
  await mkdirExact(root, 0o755, { recursive: true });
  for (const f of files) {
    const target = resolvePath(root, f.path);
    const rel = relative(root, target);
    if (rel.startsWith("..") || rel === "") fail(`${f.path}: unsafe path`);
    await mkdirExact(dirname(target), 0o755, { recursive: true });
    await writeFileExact(target, f.data, 0o644);
  }
}
