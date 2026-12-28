import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  AGENT_TEMPLATE_LIMITS,
  type AutomationTemplate,
  type PluginManifest,
  parseAgentTemplate,
  parseAutomationTemplate,
  parseConnectorTemplateFile,
  parseThemeFile,
  pluginIconPaths,
  setupGuideDocPath,
  setupGuideDocProblem,
  THEME_LIMITS,
  themeAssetRefs,
  themeIdOf,
  validateThemeAssets,
} from "@capybara-hq/plugin-sdk";
import { themePathsOf } from "../../check/themes.js";
import { listFiles } from "./archive.js";
import { stripDot } from "./manifest.js";

export interface ContentFilesResult {
  files: Map<string, Buffer>;
  skills: number;
  templates: number;
  agents: number;
  themes: number;
  agentNames: Set<string>;
  connectorTemplateIds: Set<string>;
  automations: AutomationTemplate[];
}

interface ContentCollector {
  dir: string;
  label: string;
  files: Map<string, Buffer>;
  addTree: (rel: string) => Promise<void>;
  addFile: (rel: string, what: string) => Promise<void>;
}

async function scanDirByExtension(dir: string, subdir: string, ext: string): Promise<string[]> {
  const full = join(dir, subdir);
  if (!existsSync(full)) return [];
  const entries = (await readdir(full, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const paths: string[] = [];
  for (const e of entries) {
    if (e.isFile() && e.name.endsWith(ext)) paths.push(`${subdir}/${e.name}`);
  }
  return paths;
}

async function collectSkills(c: ContentCollector, m: PluginManifest): Promise<number> {
  let scannedSkills = 0;
  if (existsSync(join(c.dir, "skills"))) {
    await c.addTree("skills");
    scannedSkills = [...c.files.keys()].filter((p) => /^skills\/[^/]+\/SKILL\.md$/.test(p)).length;
  }
  for (const s of m.skills ?? []) {
    const rel = stripDot(s.path);
    if (!existsSync(join(c.dir, rel, "SKILL.md"))) {
      throw new Error(`${c.label}: skill ${s.path} has no SKILL.md`);
    }
    await c.addTree(rel);
  }
  return m.skills?.length ?? scannedSkills;
}

async function collectConnectorTemplatesAndIcons(
  c: ContentCollector,
  m: PluginManifest,
): Promise<{ count: number; scanned: string[]; ids: Set<string> }> {
  const scanned = await scanDirByExtension(c.dir, "connectors", ".json");
  const listed = (m.connectorTemplates ?? []).map((entry) => stripDot(entry.path));
  const all = new Set([...scanned, ...listed]);
  for (const rel of all) {
    await c.addFile(rel, "connector template");
    const t = parseConnectorTemplateFile((c.files.get(rel) as Buffer).toString("utf8"));
    if ("errors" in t) throw new Error(`${c.label}: ${rel}: ${t.errors.join("; ")}`);
    if (t.icon !== undefined) await c.addFile(stripDot(t.icon), `${rel} icon`);
  }
  if (m.icon !== undefined) await c.addFile(stripDot(m.icon), "icon");
  for (const path of new Set(pluginIconPaths(m))) await c.addFile(stripDot(path), "named icon");
  return {
    count: m.connectorTemplates?.length ?? scanned.length,
    scanned,
    ids: new Set([...all].map((p) => posix.basename(p, ".json"))),
  };
}

async function collectAgentTemplates(
  c: ContentCollector,
  m: PluginManifest,
): Promise<{ count: number; names: Set<string> }> {
  // Agent templates: listed, else scanned from agents/*.md (sub-agents spec §16.2)
  const agents = m.agents === undefined ? await scanDirByExtension(c.dir, "agents", ".md") : [];
  // the import's checks, here so a pack fails before import: the per-plugin limit for scanned
  // files (a listed one is capped by the manifest schema) and unique names
  if (agents.length > AGENT_TEMPLATE_LIMITS.perPlugin) {
    throw new Error(
      `${c.label}: agents/ holds ${agents.length} agent templates; a plugin may have at most ${AGENT_TEMPLATE_LIMITS.perPlugin}`,
    );
  }
  for (const a of m.agents ?? []) agents.push(stripDot(a.path));
  const agentNames = new Map<string, string>();
  for (const rel of agents) {
    await c.addFile(rel, "agent template");
    const t = parseAgentTemplate((c.files.get(rel) as Buffer).toString("utf8"));
    if ("errors" in t) throw new Error(`${c.label}: ${rel}: ${t.errors.join("; ")}`);
    const other = agentNames.get(t.template.name);
    if (other !== undefined) {
      throw new Error(
        `${c.label}: ${rel}: agent template name "${t.template.name}" is also used by ${other}`,
      );
    }
    agentNames.set(t.template.name, rel);
  }
  return { count: agents.length, names: new Set(agentNames.keys()) };
}

async function collectAutomationTemplates(
  c: ContentCollector,
  m: PluginManifest,
): Promise<AutomationTemplate[]> {
  // Automation templates: listed, else scanned from automations/*.json (automation templates
  // spec §4.1); cross-checked in packPlugin once the extension's permissions are known
  const automationPaths =
    m.automations === undefined ? await scanDirByExtension(c.dir, "automations", ".json") : [];
  for (const a of m.automations ?? []) automationPaths.push(stripDot(a.path));
  const automations: AutomationTemplate[] = [];
  for (const rel of automationPaths) {
    await c.addFile(rel, "automation template");
    const t = parseAutomationTemplate((c.files.get(rel) as Buffer).toString("utf8"));
    if ("errors" in t) throw new Error(`${c.label}: ${rel}: ${t.errors.join("; ")}`);
    automations.push(t.template);
  }
  return automations;
}

async function collectThemes(c: ContentCollector): Promise<number> {
  // Themes: listed, else scanned from themes/*.json; each is parsed, its assets are checked and
  // shipped (spec §4-§5), so a bad theme fails the pack before import
  const { paths: themePaths } = themePathsOf(c.dir);
  if (themePaths.length > THEME_LIMITS.perPlugin) {
    throw new Error(
      `${c.label}: ${themePaths.length} themes; a plugin may have at most ${THEME_LIMITS.perPlugin}`,
    );
  }
  const themeFiles = new Map<string, Uint8Array>();
  const assetSizes = new Map<string, number>();
  for (const rel of themePaths) {
    await c.addFile(rel, "theme");
    const t = parseThemeFile(themeIdOf(rel), (c.files.get(rel) as Buffer).toString("utf8"));
    if ("errors" in t) throw new Error(`${c.label}: ${rel}: ${t.errors.join("; ")}`);
    for (const { ref } of themeAssetRefs(t)) {
      const key = stripDot(ref);
      if (themeFiles.has(key)) continue;
      const abs = join(c.dir, key);
      if (!existsSync(abs) || !(await stat(abs)).isFile()) continue;
      themeFiles.set(key, await readFile(abs));
    }
    const checked = validateThemeAssets(t, themeFiles);
    if (checked.errors.length > 0) {
      throw new Error(`${c.label}: ${rel}: ${checked.errors.join("; ")}`);
    }
    for (const key of checked.assets.keys()) {
      const asset = themeFiles.get(key) as Uint8Array;
      c.files.set(key, Buffer.from(asset));
      assetSizes.set(key, asset.length);
    }
  }
  let assetTotal = 0;
  for (const n of assetSizes.values()) assetTotal += n;
  if (assetTotal > THEME_LIMITS.assetsBytes) {
    throw new Error(
      `${c.label}: theme assets are larger than ${THEME_LIMITS.assetsBytes} bytes in total (${assetTotal})`,
    );
  }
  return themePaths.length;
}

async function collectSetupGuideFiles(
  c: ContentCollector,
  m: PluginManifest,
  scannedTemplates: string[],
): Promise<void> {
  // Setup guides (spec 2026-11-09-setup-guides-v2-design.md §4): guides/<id>.md (required) and
  // guides/<id>.zh.md (optional) of each declared guide, usable as text; the documents are
  // validated in packPlugin once the extension's manifest (permissions.setupChecks) is known
  // a listed template is checked by the manifest parser; scanned ones only here (as at import)
  const scannedTemplateIds = new Set(
    scannedTemplates.map((rel) => posix.basename(rel).replace(/\.json$/, "")),
  );
  for (const g of m.setupGuides ?? []) {
    const at = `${c.label}: setupGuides ${g.id}`;
    if (m.connectorTemplates === undefined) {
      for (const t of g.templates ?? []) {
        if (!scannedTemplateIds.has(t)) {
          throw new Error(`${at}: template ${t} is not one of the plugin's connector templates`);
        }
      }
    }
    for (const locale of ["en", "zh"] as const) {
      const rel = setupGuideDocPath(g.id, locale);
      const p = join(c.dir, rel);
      if (!existsSync(p) || !(await stat(p)).isFile()) {
        if (locale === "zh") continue;
        throw new Error(`${at}: ${rel} does not exist (each guide needs its English document)`);
      }
      const data = await readFile(p);
      const problem = setupGuideDocProblem(rel, new Uint8Array(data));
      if (problem !== undefined) throw new Error(`${at}: ${problem}`);
      c.files.set(rel, data);
    }
  }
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
export async function contentFiles(
  dir: string,
  label: string,
  m: PluginManifest,
): Promise<ContentFilesResult> {
  const files = new Map<string, Buffer>();
  const collector: ContentCollector = {
    dir,
    label,
    files,
    addTree: async (rel: string) => {
      for (const f of await listFiles(join(dir, rel))) {
        files.set(posix.join(rel, f), await readFile(join(dir, rel, f)));
      }
    },
    addFile: async (rel: string, what: string) => {
      const p = join(dir, rel);
      if (!existsSync(p) || !(await stat(p)).isFile()) {
        throw new Error(`${label}: ${what} ./${rel} does not exist`);
      }
      files.set(rel, await readFile(p));
    },
  };

  const skills = await collectSkills(collector, m);
  const templates = await collectConnectorTemplatesAndIcons(collector, m);
  const agents = await collectAgentTemplates(collector, m);
  const automations = await collectAutomationTemplates(collector, m);
  const themes = await collectThemes(collector);
  await collectSetupGuideFiles(collector, m, templates.scanned);

  return {
    files,
    skills,
    templates: templates.count,
    agents: agents.count,
    themes,
    agentNames: agents.names,
    connectorTemplateIds: templates.ids,
    automations,
  };
}
