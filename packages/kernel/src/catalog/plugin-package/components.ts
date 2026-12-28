import {
  AGENT_TEMPLATE_LIMITS,
  automationTemplateHash,
  CATALOG_ITEM_NAME_RE,
  crossCheckAutomationTemplates,
  iconProblem,
  PLUGIN_MANIFEST_LIMITS,
  type PluginManifest,
  parseAgentTemplate,
  parseAutomationTemplate,
  parseConnectorTemplateFile,
  parseSkillMd,
  pluginIconPaths,
  SKILL_ENTRY_FILE,
  setupGuideDocPath,
  setupGuideDocProblem,
  validateSetupGuide,
} from "@capybara-hq/plugin-sdk";
import { packagePath } from "../../packages/tgz.js";
import {
  decodeUtf8,
  type PluginPackageAgentTemplate,
  type PluginPackageAutomationTemplate,
  type PluginPackageConnectorTemplate,
  type PluginPackageSkill,
  type ReadPluginFilesOptions,
} from "./types.js";

const filesUnder = (files: Map<string, Uint8Array>, dir: string): string[] =>
  [...files.keys()].filter((p) => p.startsWith(`${dir}/`));

/** Skills: listed, or scanned from skills/<dir>/SKILL.md. */
export function readSkills(
  files: Map<string, Uint8Array>,
  manifest: PluginManifest,
  opts: ReadPluginFilesOptions,
  issues: string[],
): { skills: PluginPackageSkill[]; skillDirs: string[] } {
  const skillDirs: string[] = [];
  if (manifest.skills !== undefined) {
    manifest.skills.forEach((s, i) => {
      const dir = packagePath(s.path);
      if (!files.has(`${dir}/${SKILL_ENTRY_FILE}`)) {
        issues.push(`skills.${i}: ${s.path}/${SKILL_ENTRY_FILE} not found in the package`);
      } else skillDirs.push(dir);
    });
  } else {
    const re = new RegExp(`^(skills/[^/]+)/${SKILL_ENTRY_FILE}$`);
    for (const p of [...files.keys()].sort()) {
      const m = re.exec(p);
      if (m) skillDirs.push(m[1] as string);
    }
    if (skillDirs.length > PLUGIN_MANIFEST_LIMITS.skills) {
      issues.push(
        `skills/ holds ${skillDirs.length} skills; a plugin may have at most ${PLUGIN_MANIFEST_LIMITS.skills}`,
      );
    }
  }

  const skills: PluginPackageSkill[] = [];
  const skillNames = new Map<string, string>();
  for (const dir of skillDirs) {
    const path = `${dir}/${SKILL_ENTRY_FILE}`;
    const md = decodeUtf8(files.get(path) as Uint8Array);
    if (md === undefined) {
      issues.push(`${path}: not valid UTF-8 text`);
      continue;
    }
    const r = parseSkillMd(md, { invocationKeys: opts.invocationKeys !== false });
    if ("errors" in r) {
      issues.push(...r.errors.map((e) => `${path}: ${e}`));
      continue;
    }
    const other = skillNames.get(r.name);
    if (other !== undefined) {
      issues.push(`${path}: skill name "${r.name}" is also used by ${other}/${SKILL_ENTRY_FILE}`);
      continue;
    }
    skillNames.set(r.name, dir);
    skills.push({
      name: r.name,
      dir,
      files: filesUnder(files, dir)
        .map((p) => p.slice(dir.length + 1))
        .sort(),
    });
  }
  return { skills, skillDirs };
}

/** Connector templates: listed, or scanned from connectors/*.json. */
export function readConnectorTemplates(
  files: Map<string, Uint8Array>,
  manifest: PluginManifest,
  issues: string[],
): { connectorTemplates: PluginPackageConnectorTemplate[]; templatePaths: string[] } {
  const templatePaths: string[] = [];
  if (manifest.connectorTemplates !== undefined) {
    manifest.connectorTemplates.forEach((t, i) => {
      const path = packagePath(t.path);
      if (!files.has(path)) {
        issues.push(`connectorTemplates.${i}: ${t.path} not found in the package`);
      } else templatePaths.push(path);
    });
  } else {
    for (const p of [...files.keys()].sort()) {
      if (/^connectors\/[^/]+\.json$/.test(p)) templatePaths.push(p);
    }
    if (templatePaths.length > PLUGIN_MANIFEST_LIMITS.connectorTemplates) {
      issues.push(
        `connectors/ holds ${templatePaths.length} connector templates; a plugin may have at most ${PLUGIN_MANIFEST_LIMITS.connectorTemplates}`,
      );
    }
  }

  const connectorTemplates: PluginPackageConnectorTemplate[] = [];
  for (const path of templatePaths) {
    const id = (path.split("/").pop() as string).replace(/\.json$/, "");
    if (!CATALOG_ITEM_NAME_RE.test(id)) {
      issues.push(`${path}: the template id "${id}" must match ^[a-z0-9][a-z0-9-]{0,63}$`);
      continue;
    }
    const json = decodeUtf8(files.get(path) as Uint8Array);
    if (json === undefined) {
      issues.push(`${path}: not valid JSON`);
      continue;
    }
    // Pass the text so the file gets the same size limit and BOM handling as plugin.json.
    const r = parseConnectorTemplateFile(json);
    if ("errors" in r) {
      issues.push(...r.errors.map((e) => `${path}: ${e}`));
      continue;
    }
    if (r.icon !== undefined) {
      const icon = files.get(packagePath(r.icon));
      const problem =
        icon === undefined ? `${r.icon} not found in the package` : iconProblem(r.icon, icon);
      if (problem !== undefined) issues.push(`${path}: icon ${problem}`);
    }
    connectorTemplates.push({ id, path, file: r });
  }
  return { connectorTemplates, templatePaths };
}

/** Agent templates: listed, or scanned from agents/*.md. */
export function readAgentTemplates(
  files: Map<string, Uint8Array>,
  manifest: PluginManifest,
  issues: string[],
): { agentTemplates: PluginPackageAgentTemplate[]; agentPaths: string[] } {
  const agentPaths: string[] = [];
  if (manifest.agents !== undefined) {
    manifest.agents.forEach((a, i) => {
      const path = packagePath(a.path);
      if (!files.has(path)) issues.push(`agents.${i}: ${a.path} not found in the package`);
      else agentPaths.push(path);
    });
  } else {
    for (const p of [...files.keys()].sort()) {
      if (/^agents\/[^/]+\.md$/.test(p)) agentPaths.push(p);
    }
    if (agentPaths.length > AGENT_TEMPLATE_LIMITS.perPlugin) {
      issues.push(
        `agents/ holds ${agentPaths.length} agent templates; a plugin may have at most ${AGENT_TEMPLATE_LIMITS.perPlugin}`,
      );
    }
  }

  const agentTemplates: PluginPackageAgentTemplate[] = [];
  const agentNames = new Map<string, string>();
  for (const path of agentPaths) {
    const md = decodeUtf8(files.get(path) as Uint8Array);
    if (md === undefined) {
      issues.push(`${path}: not valid UTF-8 text`);
      continue;
    }
    const r = parseAgentTemplate(md);
    if ("errors" in r) {
      issues.push(...r.errors.map((e) => `${path}: ${e}`));
      continue;
    }
    const other = agentNames.get(r.template.name);
    if (other !== undefined) {
      issues.push(`${path}: agent template name "${r.template.name}" is also used by ${other}`);
      continue;
    }
    agentNames.set(r.template.name, path);
    agentTemplates.push({ name: r.template.name, path, template: r.template });
  }
  return { agentTemplates, agentPaths };
}

function expandTriggerEmitEntry(
  entry: string | { value: string } | { covers: readonly string[] },
): readonly string[] {
  if (typeof entry === "string") return [entry];
  if ("value" in entry) return [entry.value];
  return entry.covers;
}

/**
 * Automation templates: listed, or scanned from automations/*.json; cross-checked against the
 * plugin's agent templates, declared trigger types and connector templates. Extension tools are
 * registered at runtime, so own-tool grants are checked at activation.
 */
export function readAutomationTemplates(
  files: Map<string, Uint8Array>,
  manifest: PluginManifest,
  agentTemplates: PluginPackageAgentTemplate[],
  connectorTemplates: PluginPackageConnectorTemplate[],
  issues: string[],
): PluginPackageAutomationTemplate[] {
  const automationPaths: string[] = [];
  if (manifest.automations !== undefined) {
    manifest.automations.forEach((a, i) => {
      const path = packagePath(a.path);
      if (!files.has(path)) issues.push(`automations.${i}: ${a.path} not found in the package`);
      else automationPaths.push(path);
    });
  } else {
    for (const p of [...files.keys()].sort()) {
      if (/^automations\/[^/]+\.json$/.test(p)) automationPaths.push(p);
    }
  }

  const automationTemplates: PluginPackageAutomationTemplate[] = [];
  for (const path of automationPaths) {
    const text = decodeUtf8(files.get(path) as Uint8Array);
    if (text === undefined) {
      issues.push(`${path}: not valid UTF-8 text`);
      continue;
    }
    const r = parseAutomationTemplate(text);
    if ("errors" in r) {
      issues.push(...r.errors.map((e) => `${path}: ${e}`));
      continue;
    }
    automationTemplates.push({
      name: r.template.name,
      path,
      template: r.template,
      hash: automationTemplateHash(r.template),
    });
  }

  const ext = manifest.extension;
  issues.push(
    ...crossCheckAutomationTemplates(
      automationTemplates.map((a) => a.template),
      {
        agentNames: new Set(agentTemplates.map((a) => a.name)),
        emitTypes: new Set(
          (ext?.manifest.permissions?.triggers?.emit ?? []).flatMap(expandTriggerEmitEntry),
        ),
        connectorTemplateIds: new Set(connectorTemplates.map((t) => t.id)),
      },
    ),
  );
  return automationTemplates;
}

export function validatePluginIcons(
  files: Map<string, Uint8Array>,
  manifest: PluginManifest,
  issues: string[],
): void {
  const icons = pluginIconPaths(manifest);
  if (manifest.icon !== undefined) icons.push(manifest.icon);
  for (const path of new Set(icons)) {
    const icon = files.get(packagePath(path));
    const problem =
      icon === undefined ? `${path} not found in the package` : iconProblem(path, icon);
    if (problem !== undefined) issues.push(`icon: ${problem}`);
  }
}

/**
 * Setup guides v2 (spec 2026-11-09-setup-guides-v2-design.md §4.5): the documents are text within
 * the limits and pass the SDK validator (an unknown variable is accepted: it renders as written);
 * a channel guide needs a channel extension, which the manifest parser checks when the extension
 * section is there; a template guide names only the plugin's connector templates.
 */
export function validateSetupGuides(
  files: Map<string, Uint8Array>,
  manifest: PluginManifest,
  connectorTemplates: PluginPackageConnectorTemplate[],
  issues: string[],
): void {
  const ext = manifest.extension;
  const templateIds = new Set(connectorTemplates.map((t) => t.id));
  manifest.setupGuides?.forEach((g, i) => {
    const at = `setupGuides.${i} (${g.id})`;
    if (g.place === "channel-connection" && ext === undefined) {
      issues.push(
        `${at}: a channel-connection guide needs the plugin's extension to provide channel@1`,
      );
    }
    // A listed template is checked by the manifest parser; scanned ones only here.
    if (manifest.connectorTemplates === undefined) {
      for (const t of g.templates ?? []) {
        if (!templateIds.has(t)) {
          issues.push(`${at}: template ${t} is not one of the plugin's connector templates`);
        }
      }
    }
    let enDoc: string | undefined;
    let zhDoc: string | undefined;
    for (const locale of ["en", "zh"] as const) {
      const path = setupGuideDocPath(g.id, locale);
      const data = files.get(path);
      if (locale === "zh" && data === undefined) continue;
      const problem = setupGuideDocProblem(path, data);
      if (problem !== undefined) issues.push(`${at}: ${problem}`);
      else if (locale === "en") enDoc = new TextDecoder().decode(data);
      else zhDoc = new TextDecoder().decode(data);
    }
    if (enDoc === undefined) return;
    for (const issue of validateSetupGuide({
      place: g.place,
      en: enDoc,
      ...(zhDoc !== undefined && { zh: zhDoc }),
      id: g.id,
      allowUnknownVariables: true,
    })) {
      if (issue.level === "error") issues.push(`${at}: ${issue.message}`);
    }
  });
}

export function validateExtensionOrContent(
  files: Map<string, Uint8Array>,
  manifest: PluginManifest,
  counts: {
    skillDirs: number;
    templatePaths: number;
    agentPaths: number;
    themePaths: number;
  },
  issues: string[],
): void {
  const ext = manifest.extension;
  if (ext !== undefined) {
    if (!files.has(packagePath(ext.entry))) {
      issues.push(
        `extension.entry: ${ext.entry} not found in the package (the plugin has an extension but no build output; build it before packing or committing it)`,
      );
    }
    for (const k of ["migrations", "ui"] as const) {
      const dir = k === "migrations" ? ext.migrations : ext.ui;
      if (dir !== undefined && filesUnder(files, packagePath(dir)).length === 0) {
        issues.push(`extension.${k}: directory ${dir} is missing or empty`);
      }
    }
    return;
  }
  if (
    counts.skillDirs === 0 &&
    counts.templatePaths === 0 &&
    counts.agentPaths === 0 &&
    counts.themePaths === 0 &&
    manifest.client === undefined
  ) {
    issues.push(
      "a plugin must contain an extension, a skill, a connector template, an agent template, a theme or a stylesheet",
    );
  }
}
