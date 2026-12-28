import { connectorToolKey, extensionToolKey } from "@capybara-hq/plugin-sdk";
import type { DisabledToolRef } from "../../agents/definition.js";
import type { ExtensionHost } from "../../extensions/host.js";
import { extensionVisibleTo } from "../../extensions/org-config.js";
import { AGENT_BUILTIN_NAMES, BASH_COMPANION_TOOLS } from "../builtin-names.js";
import { canonicalJson } from "../canonical-json.js";
import { extensionToolPolicies } from "../default-policy.js";
import { loadOrgConnectors } from "./connectors.js";
import type { LoadedOrgConnector, RegistryDeps, ToolRefIssue } from "./types.js";

function checkPluginRef(
  path: string,
  ref: Extract<DisabledToolRef, { kind: "plugin" }>,
  pluginTools: ReturnType<ExtensionHost["tools"]>,
  issues: ToolRefIssue[],
): void {
  const own = pluginTools.filter((x) => x.plugin === ref.plugin);
  if (own.length === 0) {
    issues.push({ path, message: `Extension "${ref.plugin}" has no tools` });
    return;
  }
  if (ref.tools === "all") return;
  for (const name of ref.tools) {
    if (!own.some((x) => x.spec.name === name)) {
      issues.push({
        path,
        message: `Extension tool "${extensionToolKey(ref.plugin, name)}" does not exist`,
      });
    }
  }
}

function checkConnectorRef(
  path: string,
  ref: Extract<DisabledToolRef, { kind: "connector" }>,
  apps: readonly LoadedOrgConnector[],
  issues: ToolRefIssue[],
): void {
  const app = apps.find((a) => a.id === ref.connectorId);
  if (!app) {
    issues.push({ path, message: `Connector "${ref.connectorId}" does not exist` });
    return;
  }
  if (ref.tools === "all") return;
  for (const name of ref.tools) {
    if (!app.tools.some((t) => t.name === name)) {
      issues.push({
        path,
        message: `Tool "${name}" does not exist in connector ${app.slug}`,
      });
    }
  }
}

/**
 * Checks a definition's `disabledTools` on save (existence only): a builtin an agent can turn off
 * ({@link AGENT_BUILTIN_NAMES}), an extension loaded here and the tools it registered, a live
 * connector of the org and tools of its snapshot. An entry equal to one of `kept` (the current
 * version's) is not re-checked: a connector deleted or an extension uninstalled later never
 * blocks other edits. Returns `keys`: every tool key the agent could have, on or turned off (all
 * its builtins, every loaded extension's tools, every tool of the org's live connectors in any
 * status), the keys `toolPolicies` may use.
 */
export async function checkDisabled(
  deps: Pick<RegistryDeps, "db" | "host">,
  orgId: string,
  disabled: readonly DisabledToolRef[],
  kept: readonly DisabledToolRef[] = [],
): Promise<{ keys: Set<string>; issues: ToolRefIssue[] }> {
  const issues: ToolRefIssue[] = [];
  const keys = new Set<string>();
  for (const name of AGENT_BUILTIN_NAMES) keys.add(name);
  for (const name of BASH_COMPANION_TOOLS) keys.add(name);
  const pluginTools = deps.host.tools();
  for (const t of pluginTools) keys.add(extensionToolKey(t.plugin, t.spec.name));
  const apps = await loadOrgConnectors(deps.db, orgId, { includeDeleted: false });
  for (const app of apps) for (const t of app.tools) keys.add(connectorToolKey(app.slug, t.name));
  const builtins = new Set<string>(AGENT_BUILTIN_NAMES);
  const keptJson = new Set(kept.map((r) => canonicalJson(r)));
  disabled.forEach((ref, i) => {
    const path = `disabledTools.${i}`;
    if (keptJson.has(canonicalJson(ref))) return;
    if (ref.kind === "builtin") {
      if (!builtins.has(ref.name)) {
        issues.push({
          path,
          message: `"${ref.name}" is not a built-in tool an agent can turn off`,
        });
      }
    } else if (ref.kind === "plugin") {
      checkPluginRef(path, ref, pluginTools, issues);
    } else {
      checkConnectorRef(path, ref, apps, issues);
    }
  });
  return { keys, issues };
}

/** Canonical keys for security settings, including tools that are currently unavailable. */
export async function securityCatalog(
  deps: Pick<RegistryDeps, "db" | "host" | "builtinTools">,
  orgId: string,
): Promise<
  {
    toolKey: string;
    source: "builtin" | "connector" | "extension";
    defaultPolicy?: "allow" | "ask";
  }[]
> {
  const tools = deps.host.tools();
  const candidates = [...new Set(tools.map(({ plugin }) => plugin))];
  const [apps, eligibility] = await Promise.all([
    loadOrgConnectors(deps.db, orgId, { includeDeleted: false }),
    Promise.all(candidates.map((plugin) => extensionVisibleTo(deps.db.db, orgId, plugin))),
  ]);
  const plugins = new Set(candidates.filter((_plugin, index) => eligibility[index]));
  return [
    ...deps.builtinTools.list().map((b) => ({ toolKey: b.spec.name, source: "builtin" as const })),
    ...apps.flatMap((app) =>
      app.tools.map((t) => ({
        toolKey: connectorToolKey(app.slug, t.name),
        source: "connector" as const,
      })),
    ),
    ...tools
      .filter((t) => plugins.has(t.plugin))
      .map((t) => ({
        toolKey: extensionToolKey(t.plugin, t.spec.name),
        source: "extension" as const,
        defaultPolicy: extensionToolPolicies(t.spec, t.silent).effective,
      })),
  ];
}
