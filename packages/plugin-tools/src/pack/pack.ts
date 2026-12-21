import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import {
  AGENT_TEMPLATE_LIMITS,
  type AutomationTemplate,
  appearanceIssues,
  type ClientRealm,
  checkEntryImports,
  crossCheckAutomationTemplates,
  defineExtension,
  type ExtensionManifest,
  HOST_PROVIDED_PACKAGES,
  iconProblem,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MANIFEST_LIMITS,
  type PluginClientSection,
  type PluginExtensionSection,
  type PluginManifest,
  parseAgentTemplate,
  parseAutomationTemplate,
  parseConnectorTemplateFile,
  parsePluginManifest,
  parseSetupGuide,
  parseThemeFile,
  pluginIconPaths,
  SDK_VERSION,
  SETUP_GUIDE_PLACE_INFO,
  type StaticExtensionManifest,
  type SuggestedAppearance,
  setupGuideDocPath,
  setupGuideDocProblem,
  staticManifestOf,
  staticPermissionDeclarations,
  THEME_LIMITS,
  themeAssetRefs,
  themeIdOf,
  validatePluginPackageJsonFor,
  validateSetupGuide,
  validateThemeAssets,
} from "@capybara-hq/plugin-sdk";
import { init as lexerInit, parse as lexerParse } from "es-module-lexer";
import { type BuildOptions, build, type Plugin } from "esbuild";
import { pack as tarPack } from "tar-stream";
import { themePathsOf } from "../check/themes.js";
import { buildClient, clientEntrySource, hasClientSources, PackRuleError } from "./client.js";
import { extensionConfigSchemas, formatConfigSchemaProblem } from "./config-schemas.js";

/** The extension entry the packer writes (relative to the package root). */
const EXTENSION_ENTRY = "dist/index.mjs";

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

/**
 * 临时目录前缀。临时目录建在系统临时目录下（不在插件源码树里，免得源码扫描读到半成品）；bundle 里对宿主包的
 * import 经临时目录里指向插件解析结果的 `node_modules` 软链解析。
 */
export const STAGING_PREFIX = ".capybara-pack-";

/**
 * 在临时目录下建 `node_modules/<宿主包>` 软链，指向从插件目录按 Node 规则向上找到的那份（找不到的跳过，
 * 导入产物时照常报错）。软链在 `package/` 之外，不进包。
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

/** npm pack 使用的固定 mtime（让同样的输入产出字节相同的包）。 */
const FIXED_MTIME = new Date("1985-10-26T08:15:00Z");

/** 动态加载 bundle 的入口（单独成函数，便于测试与内核的加载方式保持一致）。 */
const importBundle = async (file: string) =>
  (await import(pathToFileURL(file).href)) as { default?: unknown };

const BUILTINS = new Set(builtinModules.filter((m) => !m.startsWith("_")));

/**
 * esbuild 插件：Node 内置模块（带不带 `node:` 都算）一律外置并改写成 `node:` 前缀，
 * 这样产物的 import / require 只会出现 `node:*`，满足 C11 的白名单。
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
 * 打进来的 CJS 依赖要用 `require` / `__dirname` / `__filename`，ESM 里都没有：`require` 用 `node:module` 的
 * createRequire 补上（esbuild 的 `__require` 垫片按 `typeof require` 取它）；后两者在横幅里以不会撞名的名字定义，
 * 再经 `define` 把对全局 `__dirname` / `__filename` 的引用替换过去（指向包内的 `dist/`）。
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

/** 用 es-module-lexer 列出模块的 import（与内核安装时的扫描一致），交给 SDK 的白名单核对。 */
async function importIssues(code: string): Promise<string[]> {
  await lexerInit;
  const [imports] = lexerParse(code);
  return checkEntryImports(
    imports
      .filter((i) => i.d !== -2)
      .map((i) => ({ name: i.n ?? "", dynamic: i.d > -1, literal: i.n !== undefined })),
  );
}

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p, base)));
    else if (e.isFile()) out.push(relative(base, p).split("\\").join("/"));
    else throw new Error(`${p}: only regular files can be packed`);
  }
  return out;
}

/**
 * The gzip header's OS byte (RFC 1952 offset 9). zlib fills it from the host it was built for (0x13
 * on macOS, 0x03 on Unix, 0x0a on Windows), the only byte of the pack that depended on the host: it
 * is pinned to Unix so the same source and lockfile give the same tgz on every platform. Readers
 * ignore it.
 */
const GZIP_OS_BYTE = 9;
const GZIP_OS_UNIX = 0x03;

/**
 * Gzips the tar: entries sorted by path, `package/` prefix, 0644, fixed mtime, no owner; the gzip
 * header has mtime 0 and the Unix OS byte ({@link GZIP_OS_UNIX}).
 */
async function makeTgz(files: Map<string, Buffer>): Promise<Buffer> {
  const p = tarPack();
  const chunks: Buffer[] = [];
  const collected = (async () => {
    for await (const c of p) chunks.push(c as Buffer);
  })();
  for (const path of [...files.keys()].sort()) {
    const data = files.get(path) as Buffer;
    await new Promise<void>((res, rej) => {
      p.entry(
        {
          name: `package/${path}`,
          size: data.length,
          mode: 0o644,
          mtime: FIXED_MTIME,
          uid: 0,
          gid: 0,
          uname: "",
          gname: "",
          type: "file",
        },
        data,
        (err) => (err ? rej(err) : res()),
      );
    });
  }
  p.finalize();
  await collected;
  const gz = await promisify(gzip)(Buffer.concat(chunks), { level: 9 });
  gz[GZIP_OS_BYTE] = GZIP_OS_UNIX;
  return gz;
}

/**
 * npm metadata copied verbatim from the plugin's package.json when present (F4). They only describe
 * the package on npm; `repository` (with `directory`) is required for npm provenance.
 */
export const METADATA_FIELDS = ["description", "repository", "homepage", "keywords"] as const;

const pick = (o: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

/** Third-party license notices of the bundled dependencies (written only when there are any). */
export const NOTICES_FILE = "THIRD-PARTY-NOTICES.txt";

const LICENSE_FILE_RE = /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/i;

/** Nearest `LICENSE` from the plugin dir up to the workspace root (the dir with pnpm-workspace.yaml). */
function findLicense(dir: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    const f = join(d, "LICENSE");
    if (existsSync(f)) return f;
    if (existsSync(join(d, "pnpm-workspace.yaml")) || dirname(d) === d) return undefined;
  }
}

/** `files` entries shipped (or deliberately not shipped) by other means than {@link extraFiles}. */
const SHIPPED_ELSEWHERE = [
  "dist",
  "migrations",
  "ui",
  "skills",
  "connectors",
  "agents",
  // setup guide documents: guides/<id>.md and guides/<id>.zh.md are shipped by contentFiles
  "guides",
  ".capybara-plugin",
  "README.md",
  "LICENSE",
  "NOTICE",
];

/**
 * Files shipped besides the bundle: `README.md` and `LICENSE` (the plugin's own, else the workspace's),
 * the `NOTICE` next to that `LICENSE` if there is one (Apache-2.0 4(d) asks redistributions to carry it),
 * plus every plain file named in the package.json `files` list at the plugin root (e.g. slack's
 * `app-manifest.yaml`). `dist` is replaced by the bundle, `migrations` / `ui` are handled by the
 * extension, `skills` / `connectors` / `agents` by {@link contentFiles} and `.capybara-plugin` is written by the
 * packer; any other entry (a directory, a glob, a missing path) is reported in `dropped`.
 */
async function extraFiles(
  dir: string,
  listed: unknown,
): Promise<{ files: Map<string, Buffer>; dropped: string[] }> {
  const files = new Map<string, Buffer>();
  const dropped: string[] = [];
  if (existsSync(join(dir, "README.md"))) {
    files.set("README.md", await readFile(join(dir, "README.md")));
  }
  const license = findLicense(dir);
  if (license !== undefined) files.set("LICENSE", await readFile(license));
  const notice = license === undefined ? undefined : join(dirname(license), "NOTICE");
  if (notice !== undefined && existsSync(notice)) files.set("NOTICE", await readFile(notice));
  for (const raw of Array.isArray(listed) ? listed : []) {
    const entry = String(raw).replace(/^\.\//, "").replace(/\/+$/, "");
    if (SHIPPED_ELSEWHERE.includes(entry)) continue;
    const p = join(dir, entry);
    const plain = /^[\w.-]+$/.test(entry) && existsSync(p) && (await stat(p)).isFile();
    if (plain) files.set(entry, await readFile(p));
    else dropped.push(entry);
  }
  return { files, dropped };
}

/** Package root of a bundled input under node_modules (`.../node_modules/@scope/name` or `/name`). */
function packageRootOf(abs: string): string | undefined {
  const m = /^(.*[/\\]node_modules[/\\](?:@[^/\\]+[/\\])?[^/\\]+)/.exec(abs);
  return m?.[1];
}

/**
 * THIRD-PARTY-NOTICES.txt for the npm packages esbuild bundled (from the metafile inputs): name,
 * version, license and the package's license / notice files, sorted, so MIT / BSD notices that require
 * reproduction survive bundling. Undefined when nothing third-party was bundled.
 */
async function thirdPartyNotices(dir: string, inputs: string[]): Promise<string | undefined> {
  const roots = new Set<string>();
  for (const i of inputs) {
    const r = packageRootOf(resolve(dir, i));
    if (r !== undefined) roots.add(r);
  }
  const entries: { id: string; text: string }[] = [];
  for (const root of roots) {
    const pj = join(root, "package.json");
    if (!existsSync(pj)) continue;
    const pkg = JSON.parse(await readFile(pj, "utf8")) as Record<string, unknown>;
    const id = `${String(pkg.name)}@${String(pkg.version)}`;
    const license = typeof pkg.license === "string" ? pkg.license : "UNKNOWN";
    const texts: string[] = [];
    for (const f of (await readdir(root)).filter((n) => LICENSE_FILE_RE.test(n)).sort()) {
      if ((await stat(join(root, f))).isFile())
        texts.push((await readFile(join(root, f), "utf8")).trim());
    }
    const body =
      texts.length > 0
        ? texts.join("\n\n")
        : `(no license file in the package; license: ${license})`;
    entries.push({ id, text: `${id} (${license})\n\n${body}` });
  }
  if (entries.length === 0) return undefined;
  const unique = [...new Map(entries.map((e) => [e.id, e])).values()].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const rule = "-".repeat(72);
  return `This package bundles the third-party software listed below. Their license notices follow.\n\n${unique
    .map((e) => `${rule}\n${e.text}\n`)
    .join("\n")}`;
}

/** npm pack 的文件名：`@scope/name` → `scope-name-<version>.tgz`。 */
const tgzName = (name: string, version: string) =>
  `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const stripDot = (p: string) => p.replace(/^\.\//, "");

/** The error for a manifest that does not parse: `appearance-invalid` when it is about suggestedAppearance. */
function manifestError(where: string, errors: string[]): Error {
  const message = `${where}: ${errors.join("; ")}`;
  return errors.some((e) => e.startsWith("suggestedAppearance"))
    ? new PackRuleError("appearance-invalid", message)
    : new Error(message);
}

/**
 * Reads and validates the source `.capybara-plugin/plugin.json` (without `extension`, which the
 * packer writes).
 */
type SourcePluginManifest = PluginManifest & { clientRealm?: ClientRealm };

export async function readSourceManifest(
  dir: string,
  label: string,
): Promise<SourcePluginManifest> {
  const file = join(dir, PLUGIN_MANIFEST_FILE);
  if (!existsSync(file)) {
    throw new Error(`${label}: missing ${PLUGIN_MANIFEST_FILE} (the plugin manifest)`);
  }
  const raw = await readFile(file, "utf8");
  let data: unknown = raw;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    // parsePluginManifest reports the JSON error.
  }
  if (isObj(data) && "extension" in data) {
    throw new Error(
      `${label}: ${PLUGIN_MANIFEST_FILE}: extension is written by the packer; remove it from the source`,
    );
  }
  // suggestedAppearance names the plugin's own components and themes, which only the packed
  // manifest knows: it is validated with the final parse ({@link manifestError})
  const { suggestedAppearance, client, ...rest } = isObj(data) ? data : {};
  let clientRealm: ClientRealm | undefined;
  if (client !== undefined) {
    if (
      !isObj(client) ||
      Object.keys(client).length !== 1 ||
      (client.realm !== "inPage" && client.realm !== "isolated")
    ) {
      throw new PackRuleError(
        "client-realm",
        `${label}: source client must declare only realm: isolated or inPage`,
      );
    }
    clientRealm = client.realm;
  }
  const m = parsePluginManifest(isObj(data) ? rest : data);
  if ("errors" in m) throw manifestError(`${label}: ${PLUGIN_MANIFEST_FILE}`, m.errors);
  return {
    ...m,
    ...(suggestedAppearance !== undefined && {
      suggestedAppearance: suggestedAppearance as SuggestedAppearance,
    }),
    ...(clientRealm !== undefined && { clientRealm }),
  };
}

/**
 * The skills, connector templates, agent templates and icons of a plugin: every file under
 * `skills/`, every `connectors/*.json` and every `agents/*.md` when present, plus the paths
 * `plugin.json` lists (`skills`, `connectorTemplates`, `agents`, `icon`, `icons`) and the template icons.
 * Listed paths must exist, connector template files must parse ({@link parseConnectorTemplateFile})
 * and agent templates too ({@link parseAgentTemplate}), so a package that lies about its content
 * fails here instead of at import. `skills` / `templates` / `agents` count what the kernel will see
 * (the listed ones, else the scanned ones).
 */
async function contentFiles(
  dir: string,
  label: string,
  m: PluginManifest,
): Promise<{
  files: Map<string, Buffer>;
  skills: number;
  templates: number;
  agents: number;
  themes: number;
  agentNames: Set<string>;
  connectorTemplateIds: Set<string>;
  automations: AutomationTemplate[];
}> {
  const files = new Map<string, Buffer>();
  const addTree = async (rel: string) => {
    for (const f of await listFiles(join(dir, rel))) {
      files.set(posix.join(rel, f), await readFile(join(dir, rel, f)));
    }
  };
  const addFile = async (rel: string, what: string) => {
    const p = join(dir, rel);
    if (!existsSync(p) || !(await stat(p)).isFile()) {
      throw new Error(`${label}: ${what} ./${rel} does not exist`);
    }
    files.set(rel, await readFile(p));
  };

  let scannedSkills = 0;
  if (existsSync(join(dir, "skills"))) {
    await addTree("skills");
    scannedSkills = [...files.keys()].filter((p) => /^skills\/[^/]+\/SKILL\.md$/.test(p)).length;
  }
  for (const s of m.skills ?? []) {
    const rel = stripDot(s.path);
    if (!existsSync(join(dir, rel, "SKILL.md"))) {
      throw new Error(`${label}: skill ${s.path} has no SKILL.md`);
    }
    await addTree(rel);
  }

  const templates: string[] = [];
  if (existsSync(join(dir, "connectors"))) {
    for (const e of (await readdir(join(dir, "connectors"), { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (e.isFile() && e.name.endsWith(".json")) templates.push(`connectors/${e.name}`);
    }
  }
  const listedTemplates = (m.connectorTemplates ?? []).map((c) => stripDot(c.path));
  for (const rel of new Set([...templates, ...listedTemplates])) {
    await addFile(rel, "connector template");
    const t = parseConnectorTemplateFile((files.get(rel) as Buffer).toString("utf8"));
    if ("errors" in t) throw new Error(`${label}: ${rel}: ${t.errors.join("; ")}`);
    if (t.icon !== undefined) await addFile(stripDot(t.icon), `${rel} icon`);
  }
  if (m.icon !== undefined) await addFile(stripDot(m.icon), "icon");
  for (const path of new Set(pluginIconPaths(m))) await addFile(stripDot(path), "named icon");

  // Agent templates: listed, else scanned from agents/*.md (sub-agents spec §16.2)
  const agents: string[] = [];
  if (m.agents === undefined && existsSync(join(dir, "agents"))) {
    for (const e of (await readdir(join(dir, "agents"), { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (e.isFile() && e.name.endsWith(".md")) agents.push(`agents/${e.name}`);
    }
  }
  // the import's checks, here so a pack fails before import: the per-plugin limit for scanned
  // files (a listed one is capped by the manifest schema) and unique names
  if (agents.length > AGENT_TEMPLATE_LIMITS.perPlugin) {
    throw new Error(
      `${label}: agents/ holds ${agents.length} agent templates; a plugin may have at most ${AGENT_TEMPLATE_LIMITS.perPlugin}`,
    );
  }
  for (const a of m.agents ?? []) agents.push(stripDot(a.path));
  const agentNames = new Map<string, string>();
  for (const rel of agents) {
    await addFile(rel, "agent template");
    const t = parseAgentTemplate((files.get(rel) as Buffer).toString("utf8"));
    if ("errors" in t) throw new Error(`${label}: ${rel}: ${t.errors.join("; ")}`);
    const other = agentNames.get(t.template.name);
    if (other !== undefined) {
      throw new Error(
        `${label}: ${rel}: agent template name "${t.template.name}" is also used by ${other}`,
      );
    }
    agentNames.set(t.template.name, rel);
  }

  // Automation templates: listed, else scanned from automations/*.json (automation templates
  // spec §4.1); cross-checked in packPlugin once the extension's permissions are known
  const automationPaths: string[] = [];
  if (m.automations === undefined && existsSync(join(dir, "automations"))) {
    for (const e of (await readdir(join(dir, "automations"), { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      if (e.isFile() && e.name.endsWith(".json")) automationPaths.push(`automations/${e.name}`);
    }
  }
  for (const a of m.automations ?? []) automationPaths.push(stripDot(a.path));
  const automations: AutomationTemplate[] = [];
  for (const rel of automationPaths) {
    await addFile(rel, "automation template");
    const t = parseAutomationTemplate((files.get(rel) as Buffer).toString("utf8"));
    if ("errors" in t) throw new Error(`${label}: ${rel}: ${t.errors.join("; ")}`);
    automations.push(t.template);
  }

  // Themes: listed, else scanned from themes/*.json; each is parsed, its assets are checked and
  // shipped (spec §4-§5), so a bad theme fails the pack before import
  const { paths: themePaths } = themePathsOf(dir);
  if (themePaths.length > THEME_LIMITS.perPlugin) {
    throw new Error(
      `${label}: ${themePaths.length} themes; a plugin may have at most ${THEME_LIMITS.perPlugin}`,
    );
  }
  const themeFiles = new Map<string, Uint8Array>();
  const assetSizes = new Map<string, number>();
  for (const rel of themePaths) {
    await addFile(rel, "theme");
    const t = parseThemeFile(themeIdOf(rel), (files.get(rel) as Buffer).toString("utf8"));
    if ("errors" in t) throw new Error(`${label}: ${rel}: ${t.errors.join("; ")}`);
    for (const { ref } of themeAssetRefs(t)) {
      const key = stripDot(ref);
      if (themeFiles.has(key)) continue;
      const abs = join(dir, key);
      if (!existsSync(abs) || !(await stat(abs)).isFile()) continue;
      themeFiles.set(key, await readFile(abs));
    }
    const checked = validateThemeAssets(t, themeFiles);
    if (checked.errors.length > 0) {
      throw new Error(`${label}: ${rel}: ${checked.errors.join("; ")}`);
    }
    for (const key of checked.assets.keys()) {
      files.set(key, Buffer.from(themeFiles.get(key) as Uint8Array));
      assetSizes.set(key, (themeFiles.get(key) as Uint8Array).length);
    }
  }
  let assetTotal = 0;
  for (const n of assetSizes.values()) assetTotal += n;
  if (assetTotal > THEME_LIMITS.assetsBytes) {
    throw new Error(
      `${label}: theme assets are larger than ${THEME_LIMITS.assetsBytes} bytes in total (${assetTotal})`,
    );
  }

  // Setup guides (spec 2026-11-09-setup-guides-v2-design.md §4): guides/<id>.md (required) and
  // guides/<id>.zh.md (optional) of each declared guide, usable as text; the documents are
  // validated in packPlugin once the extension's manifest (permissions.setupChecks) is known
  // a listed template is checked by the manifest parser; scanned ones only here (as at import)
  const scannedTemplateIds = new Set(
    templates.map((rel) => posix.basename(rel).replace(/\.json$/, "")),
  );
  for (const g of m.setupGuides ?? []) {
    const at = `${label}: setupGuides ${g.id}`;
    if (m.connectorTemplates === undefined) {
      for (const t of g.templates ?? []) {
        if (!scannedTemplateIds.has(t)) {
          throw new Error(`${at}: template ${t} is not one of the plugin's connector templates`);
        }
      }
    }
    for (const locale of ["en", "zh"] as const) {
      const rel = setupGuideDocPath(g.id, locale);
      const p = join(dir, rel);
      if (!existsSync(p) || !(await stat(p)).isFile()) {
        if (locale === "zh") continue;
        throw new Error(`${at}: ${rel} does not exist (each guide needs its English document)`);
      }
      const data = await readFile(p);
      const problem = setupGuideDocProblem(rel, new Uint8Array(data));
      if (problem !== undefined) throw new Error(`${at}: ${problem}`);
      files.set(rel, data);
    }
  }

  return {
    files,
    skills: m.skills?.length ?? scannedSkills,
    templates: m.connectorTemplates?.length ?? templates.length,
    agents: agents.length,
    themes: themePaths.length,
    agentNames: new Set(agentNames.keys()),
    connectorTemplateIds: new Set(
      [...new Set([...templates, ...listedTemplates])].map((p) => posix.basename(p, ".json")),
    ),
    automations,
  };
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
async function readClientFiles(stage: string): Promise<Map<string, Buffer>> {
  const root = join(stage, "package");
  const out = new Map<string, Buffer>();
  for (const f of await listFiles(join(root, "dist", "client"))) {
    const rel = posix.join("dist/client", f);
    out.set(rel, await readFile(join(root, rel)));
  }
  return out;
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
async function bundleExtension(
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
      for (const f of await listFiles(from)) {
        files.set(posix.join("migrations", f), await readFile(join(from, f)));
      }
      extension.migrations = "./migrations";
    }
    if (existsSync(join(dir, "ui"))) {
      for (const f of await listFiles(join(dir, "ui"))) {
        files.set(posix.join("ui", f), await readFile(join(dir, "ui", f)));
      }
      extension.ui = "./ui";
    }
    if (config.schemas.deployment !== undefined || config.schemas.channel !== undefined) {
      extension.configSchemas = config.schemas;
    }
    const client = await buildClient(dir, stage, realm);
    if (client === null && m.permissions?.client === true) {
      throw new PackRuleError(
        "client-undeclared",
        `${label}: the extension declares permissions.client: true but the plugin has no client code (src/client.ts[x] or client/styles/*.css)`,
      );
    }
    if (client !== null) {
      if (m.permissions?.client !== true) {
        throw new PackRuleError(
          "client-undeclared",
          `${label}: the plugin has client code (src/client.ts[x], client/) but its extension does not declare permissions.client: true`,
        );
      }
      for (const [path, data] of await readClientFiles(stage)) files.set(path, data);
      extension.client = client;
    }
    const notices = await thirdPartyNotices(dir, inputs);
    if (notices !== undefined) files.set(NOTICES_FILE, Buffer.from(notices));
    return { files, extension };
  } finally {
    await rm(stage, { recursive: true, force: true });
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
  const hasBrowserEntry = clientEntrySource(dir) !== undefined;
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
  let client: PluginClientSection | null = null;
  let clientFiles = new Map<string, Buffer>();
  if (!hasExtension && (await hasClientSources(dir))) {
    const stage = await realpath(await mkdtemp(join(tmpdir(), STAGING_PREFIX)));
    try {
      client = await buildClient(dir, stage);
      clientFiles = await readClientFiles(stage);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  if (
    !hasExtension &&
    client === null &&
    content.skills === 0 &&
    content.templates === 0 &&
    content.agents === 0 &&
    content.themes === 0
  ) {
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
    emitTypes: new Set(
      (ext?.extension.manifest.permissions?.triggers?.emit ?? []).flatMap((e) =>
        typeof e === "string" ? [e] : "value" in e ? [e.value] : e.covers,
      ),
    ),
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

  const deps = (srcPkg.dependencies ?? {}) as Record<string, string>;
  const pkg: Record<string, unknown> = {
    name: srcPkg.name,
    version: srcPkg.version,
    type: "module",
    ...(srcPkg.license === undefined ? {} : { license: srcPkg.license }),
    ...pick(srcPkg, METADATA_FIELDS),
    ...(ext === undefined
      ? {}
      : {
          // the entry fields make an installed plugin resolvable by package name (a plugin
          // repository's tests load model-fake from npm with `createRequire(...).resolve(name)`)
          main: ext.extension.entry,
          exports: { ".": ext.extension.entry },
          peerDependencies: {
            "@capybara-hq/plugin-sdk": ext.extension.manifest.sdk,
            zod: deps.zod ?? "^4.0.0",
          },
        }),
  };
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

  // Validate the exact bytes that will ship, including any package.json file overlaps.
  for (const path of new Set(pluginIconPaths(parsed))) {
    const data = files.get(stripDot(path));
    if (!data) throw new Error(`${label}: missing named icon ${path}`);
    const problem = iconProblem(path, data);
    if (problem) throw new Error(`${label}: ${problem}`);
  }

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

/**
 * Runs the SDK's guide validator ({@link validateSetupGuide}) over the shipped documents of every
 * declared guide: throws on the first guide with errors (all its errors in the message), returns
 * the warnings (decided 2026-11-09: warnings are printed, never fail pack or check). Plugin check
 * ids must be declared in the extension's `permissions.setupChecks`; a plugin without an extension
 * may only use `capybara:` checks.
 */
function checkSetupGuides(
  label: string,
  m: PluginManifest,
  files: ReadonlyMap<string, Buffer>,
  extension: StaticExtensionManifest | undefined,
): string[] {
  const warnings: string[] = [];
  const pluginChecks = extension
    ? (staticPermissionDeclarations(extension).permissions.setupChecks ?? [])
    : [];
  for (const g of m.setupGuides ?? []) {
    const at = `${label}: setupGuides ${g.id}`;
    const enPath = setupGuideDocPath(g.id, "en");
    const en = (files.get(enPath) as Buffer).toString("utf8");
    const zh = files.get(setupGuideDocPath(g.id, "zh"))?.toString("utf8");
    const issues = validateSetupGuide({
      id: g.id,
      place: g.place,
      en,
      ...(zh !== undefined && { zh }),
      ...(extension !== undefined && { pluginChecks }),
    });
    if (extension === undefined && SETUP_GUIDE_PLACE_INFO[g.place].checks) {
      for (const c of parseSetupGuide(en).checks) {
        if (c.source !== "plugin") continue;
        issues.push({
          level: "error",
          message: `${enPath}:${c.line}: check ${c.id} needs the plugin's extension (src/index.ts) to register it and declare it in permissions.setupChecks; a plugin without an extension may only use capybara: checks`,
        });
      }
    }
    const errors = issues.filter((i) => i.level === "error").map((i) => i.message);
    if (errors.length > 0) throw new Error(`${at}: ${errors.join("; ")}`);
    for (const i of issues) warnings.push(`${at}: ${i.message}`);
  }
  return warnings;
}
