import {
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MANIFEST_LIMITS,
  type PluginManifest,
  parsePluginManifest,
  SKILL_ENTRY_FILE,
} from "@capybara-hq/plugin-sdk";
import { translateClaudeAgents } from "./agents.js";
import { CLAUDE_TRANSLATOR_REVISION, translateClaudeCommands } from "./commands.js";
import { CLAUDE_PLUGIN_FILE, type ClaudeEntryOverlay } from "./manifest.js";
import { GENERATED_CONNECTORS_DIR } from "./mcp.js";
import { sortItems, type TranslationReport } from "./report.js";
import {
  createTranslateContext,
  HOOKS_FILE,
  invalidManifest,
  MCP_FILE,
} from "./translate/context.js";
import {
  collectMcpServers,
  reportHooks,
  reportNotApplicableAndHarness,
} from "./translate/hooks-mcp.js";
import { extractMetadata, parseRawManifest, resolvePluginName } from "./translate/metadata.js";
import {
  claudeVariableItems,
  collectMdFiles,
  collectSkillDirs,
  createSkillItemsCollector,
  translateSkills,
} from "./translate/skills.js";

/**
 * Translates a Claude Code plugin tree into a Capybara plugin tree (package ecosystem spec §8): a
 * synthesized `.capybara-plugin/plugin.json` listing every imported skill and generated connector
 * template explicitly, the templates under `.capybara-generated/connectors/`, and the allowlist
 * translation report. Pure: no I/O. The input is hostile: every problem is a report item, and only
 * the cases {@link translateClaudePlugin} names refuse the import. Skill files are never modified;
 * only a root `SKILL.md`'s files move under `skills/<name>/`.
 */

/** Options of {@link translateClaudePlugin}. */
export interface ClaudeTranslateOptions {
  /** Marketplace entry name / repo name (§8.2 "no plugin.json"). */
  fallbackName: string;
  /** Entry version, else `0.0.0-git.g<sha12>`. */
  fallbackVersion: string;
  /** Marketplace `owner.name`, else `<host>/<owner>`. */
  fallbackPublisher: string;
  /** For the "version_from_entry" item. */
  entryVersion?: string;
  overlay?: ClaudeEntryOverlay;
  /** Accept `http://` loopback MCP URLs (tests; `marketplaces.allowInsecureLoopback`). */
  allowInsecureLoopback?: boolean;
}

/** The translated plugin. */
export interface ClaudeTranslation {
  /**
   * The original files plus `.capybara-plugin/plugin.json` (synthesized) and
   * `.capybara-generated/connectors/<id>.json`; a root SKILL.md's files moved under
   * `skills/<name>/`. `package.json` is left out: in a Claude plugin it is npm metadata for other
   * harnesses, which the Capybara reader would otherwise check against the synthesized manifest.
   */
  tree: Map<string, Uint8Array>;
  report: TranslationReport;
  /** `repository` of the Claude manifest (display only, spec §8.2). */
  repository?: string;
  /**
   * {@link CLAUDE_TRANSLATOR_REVISION} when phase D changed what this tree translates to (it has a
   * command, a manual-only or a forked skill): folded into the content digest (phase D spec §8.3).
   */
  translatorRevision?: string;
}

/**
 * The tree looks like a Claude plugin: no `.capybara-plugin/plugin.json` and one of
 * `.claude-plugin/plugin.json`, `hooks/hooks.json`, `.mcp.json`, `commands/`, `agents/`, a root
 * `SKILL.md`; or `hint` (a Claude marketplace entry). A tree with only `skills/` stays the A1
 * skills-only plugin.
 */
export function isClaudePluginTree(
  files: ReadonlyMap<string, Uint8Array>,
  hint?: ClaudeEntryOverlay,
): boolean {
  if (files.has(PLUGIN_MANIFEST_FILE)) return false;
  if (hint !== undefined) return true;
  if ([CLAUDE_PLUGIN_FILE, HOOKS_FILE, MCP_FILE, SKILL_ENTRY_FILE].some((p) => files.has(p))) {
    return true;
  }
  for (const p of files.keys()) {
    if (p.startsWith("commands/") || p.startsWith("agents/")) return true;
  }
  return false;
}

/**
 * Translates the tree (see the file header). Throws `PluginPackageError("catalog.invalid_manifest")`
 * only for: a plugin name Capybara cannot use (including an unreadable `plugin.json`), a
 * `strict: false` conflict, a path leaving the root, and a plugin with no importable skill and no
 * template.
 */
export function translateClaudePlugin(
  files: ReadonlyMap<string, Uint8Array>,
  o: ClaudeTranslateOptions,
): ClaudeTranslation {
  const { manifest: rawManifest, hasManifest } = parseRawManifest(files);
  const pluginName = resolvePluginName(rawManifest, hasManifest, o.fallbackName);
  const ctx = createTranslateContext(files, rawManifest, hasManifest, o.fallbackName, o.overlay);
  const meta = extractMetadata(ctx, rawManifest, pluginName, o);

  // Agents become agent templates (phase C, sub-agents spec §16.4); before the skills, whose
  // `agent` names are checked against them.
  const agentPaths = collectMdFiles(ctx, "agents", true).flatMap((n) => (n.path ? [n.path] : []));
  const agents = translateClaudeAgents(files, agentPaths, pluginName);
  ctx.add(...agents.items);
  const agentNames = new Set(agents.agents.map((a) => a.name));

  const skillItems = createSkillItemsCollector(pluginName, agentNames);
  const skillDirs = collectSkillDirs(ctx);

  const tree = new Map<string, Uint8Array>();
  for (const [p, data] of files) if (p !== "package.json") tree.set(p, data);
  const imported = translateSkills(ctx, tree, skillDirs, skillItems);

  // Commands become skills (phase D spec §8.2), after the skills: a skill wins over a command.
  const commands = translateClaudeCommands(
    files,
    collectMdFiles(ctx, "commands", false),
    new Set(imported.map((x) => x.name)),
    {
      room: PLUGIN_MANIFEST_LIMITS.skills - imported.length,
      // A command's body is its whole skill, so it is scanned for Claude variables here (M1).
      skillItems: (component, name, at, fm, body) => [
        ...skillItems(component, name, at, fm, body),
        ...claudeVariableItems(component, name, at, [body]),
      ],
    },
  );
  ctx.add(...commands.items);
  for (const [p, data] of commands.generated) tree.set(p, data);
  imported.push(...commands.skills);

  const { sessionStart } = reportHooks(ctx);
  const mcp = collectMcpServers(ctx, pluginName, o.allowInsecureLoopback);
  reportNotApplicableAndHarness(ctx);

  if (imported.length === 0 && mcp.files.size === 0 && agents.agents.length === 0) {
    invalidManifest(
      "the Claude Code plugin has no skill this platform can import, no agent and no remote MCP server (see the translation report)",
    );
  }

  // The synthesized manifest lists every skill and template, so the reader never scans.
  const templatePaths: string[] = [];
  for (const [id, file] of mcp.files) {
    const p = `${GENERATED_CONNECTORS_DIR}/${id}.json`;
    tree.set(p, new TextEncoder().encode(`${JSON.stringify(file, null, 2)}\n`));
    templatePaths.push(p);
  }
  for (const a of agents.agents) tree.set(a.path, a.data);
  const manifest: PluginManifest = {
    schemaVersion: 1,
    name: pluginName,
    version: meta.version,
    publisher: meta.publisher || pluginName,
    description: meta.description ?? `Claude Code plugin ${pluginName}`,
    ...(meta.displayName !== undefined && {
      displayName: { zh: meta.displayName, en: meta.displayName },
    }),
    ...(meta.license !== undefined && { license: meta.license }),
    ...(meta.homepage !== undefined && { homepage: meta.homepage }),
    ...(meta.dependencies.length > 0 && { dependencies: meta.dependencies }),
    skills: imported.map((s) => ({ path: `./${s.dir}` })),
    connectorTemplates: templatePaths.map((p) => ({ path: `./${p}` })),
    // Always listed, empty when nothing translated: without the list readPluginFiles would scan
    // the raw Claude agents/*.md the tree still holds and parse them as Capybara templates
    // (batch 12 review I1); normalizedManifest drops an empty list, so digests are unchanged.
    agents: agents.agents.map((a) => ({ path: `./${a.path}` })),
    // Always empty, for the same reason: a Claude Code plugin's themes/*.json are not Capybara
    // themes (themes spec §4); normalizedManifest drops the empty list.
    themes: [],
  };
  const checked = parsePluginManifest(manifest);
  if ("errors" in checked) {
    invalidManifest(`${PLUGIN_MANIFEST_FILE} (translated): ${checked.errors[0]}`);
  }
  tree.set(
    PLUGIN_MANIFEST_FILE,
    new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
  );

  return {
    tree,
    report: {
      format: "claude-code",
      manifestPath: hasManifest ? CLAUDE_PLUGIN_FILE : null,
      sessionStart,
      items: sortItems(ctx.items),
    },
    ...(meta.repository !== undefined && meta.repository !== "" && { repository: meta.repository }),
    ...(ctx.items.some(
      (i) =>
        i.component === "command" || i.code === "skill_manual_only" || i.code === "skill_forked",
    ) && { translatorRevision: CLAUDE_TRANSLATOR_REVISION }),
  };
}
