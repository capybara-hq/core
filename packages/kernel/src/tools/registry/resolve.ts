import {
  type ConversationSource,
  connectorToolKey,
  extensionToolKey,
} from "@capybara-hq/plugin-sdk";
import {
  type AgentDefinition,
  builtinDisabled,
  connectorToolDisabled,
  type DisabledToolRef,
  extensionToolDisabled,
} from "../../agents/definition.js";
import { COMPUTER_UNAVAILABLE, deviceRoot } from "../../devices/conversation-policy.js";
import { NEEDS_CONFIG_REASON } from "../../extensions/effective-config.js";
import type { ExtensionHost } from "../../extensions/host.js";
import { readOrgSettings } from "../../orgs/settings.service.js";
import { SUBAGENT_LIMIT_DEFAULTS, subagentLimits } from "../../runtime/subagents/limits.js";
import { resolveRoster } from "../../runtime/subagents/roster.js";
import {
  AGENT_BUILTIN_NAMES,
  AGENT_TOOL,
  BASH_COMPANION_TOOLS,
  BUILTIN,
  SANDBOX_TOOL_NAMES,
  SEND_MESSAGE,
  SKILL_LOAD,
  SUBAGENT_HANDBACK,
  TOOL_SEARCH,
} from "../builtin-names.js";
import { agentToolSpec } from "../builtins/agent.js";
import { connectorSetups } from "../connector-setup.js";
import { extensionToolPolicies } from "../default-policy.js";
import { toolKeyIssue } from "../naming.js";
import { toolTurnedOffReason } from "../org-tool-switches.js";
import { findConnectorEntry, loadOrgConnectors } from "./connectors.js";
import {
  builtinTool,
  estimateToolTokens,
  filterSubagentTools,
  pluginToolTimeout,
  sourceHiddenReason,
  sourceId,
  specHash,
} from "./helpers.js";
import type {
  AgentTools,
  BuiltinTool,
  ForAgentDef,
  LoadedOrgConnector,
  RegistryDeps,
  ResolvedTool,
  ToolListingScope,
  UnavailableTool,
} from "./types.js";

// `ToolSearch` is added by the registry by org setting and threshold, `Skill` when the log has a
// skills catalog snapshot; neither comes from agent definitions (`../builtin-names.ts`).

interface ResolveAccumulator {
  add: (tool: ResolvedTool) => void;
  hidden: UnavailableTool[];
}

/**
 * `subagents.maxConcurrentPerConversation` with the organization's override, for the `Agent` tool's
 * description (§4.3). A change of the limit changes the tool's spec hash; replays read the
 * definition logged by hash, so no drift reason is involved. Without config (some tests): the
 * schema default.
 */
async function maxConcurrentSubagents(
  deps: Pick<RegistryDeps, "db" | "config">,
  orgId: string,
): Promise<number> {
  const config = deps.config ?? { get: () => ({ subagents: SUBAGENT_LIMIT_DEFAULTS }) };
  return (await subagentLimits(deps.db.db, config, orgId)).maxConcurrentPerConversation;
}

async function resolveBuiltins(
  deps: Pick<RegistryDeps, "db" | "builtinTools" | "config">,
  orgId: string,
  disabled: readonly DisabledToolRef[],
  subagents: AgentDefinition["subagents"],
  scope: ToolListingScope,
  acc: ResolveAccumulator,
  blocked: boolean,
): Promise<void> {
  const builtins = deps.builtinTools.list();
  for (const name of AGENT_BUILTIN_NAMES) {
    if (builtinDisabled(disabled, name)) continue;
    if (blocked && SANDBOX_TOOL_NAMES.some((key) => key === name)) {
      acc.hidden.push({ ref: name, reason: COMPUTER_UNAVAILABLE["policy-none"] });
      continue;
    }
    const b = builtins.find((x) => x.spec.name === name);
    if (!b) continue;
    const why = (await b.unavailable?.(scope)) ?? null;
    if (why !== null) {
      acc.hidden.push({ ref: name, reason: why });
      continue;
    }
    // `Agent`: the description lists this definition's roster (sub-agents spec §4.3); with an
    // empty roster there is nothing to dispatch, so the tool is not offered at all
    let spec = b.specFor ? await b.specFor(scope) : b.spec;
    if (name === AGENT_TOOL) {
      const roster = await resolveRoster(deps.db.db, orgId, { subagents });
      if (roster.length === 0) continue;
      spec = agentToolSpec(roster, await maxConcurrentSubagents(deps, orgId));
    }
    acc.add(builtinTool(b, spec));
    // `TaskOutput`, `TaskStop` and `TaskList` come with an available `Bash` (background Bash
    // spec §2)
    if (name === BUILTIN.Bash) {
      await addBashCompanions(builtins, scope, acc);
    }
  }
}

async function addBashCompanions(
  builtins: readonly BuiltinTool[],
  scope: ToolListingScope,
  acc: ResolveAccumulator,
): Promise<void> {
  for (const companion of BASH_COMPANION_TOOLS) {
    const c = builtins.find((x) => x.spec.name === companion);
    if (c && ((await c.unavailable?.(scope)) ?? null) === null) {
      acc.add(builtinTool(c, c.spec));
    }
  }
}

async function resolveExtensionTools(
  deps: Pick<RegistryDeps, "effective">,
  orgId: string,
  pluginTools: ReturnType<ExtensionHost["tools"]>,
  enabledPlugins: ReadonlySet<string>,
  disabled: readonly DisabledToolRef[],
  source: ConversationSource,
  acc: ResolveAccumulator,
): Promise<void> {
  if (pluginTools.length === 0) return;
  // one effective config read per extension and resolution, however many tools it has
  const configured = new Map<string, Promise<boolean>>();
  const configuredIn = (plugin: string): Promise<boolean> => {
    let ok = configured.get(plugin);
    if (!ok) {
      ok = deps.effective.get(orgId, plugin).then((e) => e.ok);
      configured.set(plugin, ok);
    }
    return ok;
  };
  for (const t of pluginTools) {
    if (!enabledPlugins.has(t.plugin)) continue;
    if (extensionToolDisabled(disabled, t.plugin, t.spec.name)) continue;
    const key = extensionToolKey(t.plugin, t.spec.name);
    // offered only in some conversation sources; the source never changes, so this also
    // refuses a resumed call (the pipeline resolves the step's tools with the same source)
    if (t.spec.sources !== undefined && !t.spec.sources.includes(source)) {
      acc.hidden.push({ ref: key, reason: sourceHiddenReason(source) });
      continue;
    }
    if (!(await configuredIn(t.plugin))) {
      acc.hidden.push({ ref: key, reason: `Plugin ${t.plugin} ${NEEDS_CONFIG_REASON}` });
      continue;
    }
    const issue = toolKeyIssue(key);
    if (issue) {
      acc.hidden.push({ ref: key, reason: issue });
      continue;
    }
    const { requested, effective: defaultPolicy } = extensionToolPolicies(t.spec, t.silent);
    acc.add({
      key,
      source: { kind: "plugin", plugin: t.plugin, name: t.spec.name },
      spec: t.spec,
      ...(t.isolated && { untrustedSchema: true as const }),
      specHash: specHash(t.spec),
      defaultPolicy,
      ...(requested === "allow" && {
        silentDefault: { generation: t.generation, confirm: t.confirmSilent },
      }),
      ...pluginToolTimeout(t.spec),
    });
  }
}

function resolveConnectorAppTools(
  app: LoadedOrgConnector,
  disabled: readonly DisabledToolRef[],
  acc: ResolveAccumulator,
): void {
  for (const t of app.tools) {
    if (connectorToolDisabled(disabled, app.id, t.name)) continue;
    const key = connectorToolKey(app.slug, t.name);
    // Remote server no longer provides this tool (drift detection disabled and marked it; see drift.ts)
    if (t.gone) {
      acc.hidden.push({ ref: key, reason: `Tool no longer exists in app ${app.slug}` });
      continue;
    }
    if (t.status === "disabled") {
      acc.hidden.push({ ref: key, reason: "Tool is disabled" });
      continue;
    }
    if (t.status === "pending_review") {
      acc.hidden.push({ ref: key, reason: "Tool is pending review" });
      continue;
    }
    const issue = toolKeyIssue(key);
    if (issue) {
      acc.hidden.push({ ref: key, reason: issue });
      continue;
    }
    acc.add({
      key,
      source: {
        kind: "connector",
        connectorId: app.id,
        name: t.name,
        ...(t.source === "resources" && { resources: true as const }),
      },
      spec: t.spec,
      specHash: t.specHash,
      defaultPolicy: t.defaultPolicy,
    });
  }
}

async function resolveConnectorTools(
  deps: Pick<RegistryDeps, "credentials" | "extensions">,
  orgId: string,
  apps: readonly LoadedOrgConnector[],
  enabledPlugins: ReadonlySet<string>,
  disabled: readonly DisabledToolRef[],
  acc: ResolveAccumulator,
): Promise<void> {
  // connector tools: the org's live connectors, none from one that needs an org admin's input
  const setups = await connectorSetups(deps.credentials, orgId, apps);
  for (const app of apps) {
    if (
      disabled.some((r) => r.kind === "connector" && r.connectorId === app.id && r.tools === "all")
    ) {
      continue;
    }
    const all = connectorToolKey(app.slug, "*");
    if (app.status !== "active") {
      acc.hidden.push({ ref: all, reason: `App ${app.slug} is disabled` });
      continue;
    }
    if (setups.get(app.id) !== "ready") {
      acc.hidden.push({
        ref: all,
        reason: `Connector ${app.slug} needs to be configured by an organization admin`,
      });
      continue;
    }
    const entry = findConnectorEntry(deps.extensions, app.connector);
    if (!entry || !enabledPlugins.has(entry.plugin)) {
      acc.hidden.push({
        ref: all,
        reason: `The connector for app ${app.slug} is unavailable in this organization`,
      });
      continue;
    }
    resolveConnectorAppTools(app, disabled, acc);
  }
}

async function resolveTools(
  deps: RegistryDeps,
  orgId: string,
  def: Pick<
    ForAgentDef,
    "noComputer" | "disabledTools" | "subagents" | "sandboxConversationId" | "replay" | "source"
  >,
): Promise<{ tools: ResolvedTool[]; unavailable: UnavailableTool[]; hidden: UnavailableTool[] }> {
  const disabled = def.disabledTools ?? [];
  const scope: ToolListingScope = {
    orgId,
    ...(def.sandboxConversationId !== undefined && {
      conversationId: def.sandboxConversationId,
    }),
    ...(def.replay === true && { replay: true }),
    memo: new Map(),
  };
  const tools: ResolvedTool[] = [];
  const unavailable: UnavailableTool[] = [];
  const hidden: UnavailableTool[] = [];
  const seen = new Map<string, string>();
  const add = (t: ResolvedTool) => {
    const id = sourceId(t.source);
    const prev = seen.get(t.key);
    if (prev === undefined) {
      seen.set(t.key, id);
      tools.push(t);
    } else if (prev !== id) {
      unavailable.push({
        ref: t.key,
        reason: "Another tool with the same name is already loaded",
      });
    }
  };
  const acc: ResolveAccumulator = { add, hidden };

  const root =
    def.sandboxConversationId && !def.replay
      ? await deviceRoot(deps.db.db, orgId, def.sandboxConversationId)
      : undefined;
  const blocked =
    def.noComputer === true ||
    root?.device_policy === "none" ||
    !!(def.sandboxConversationId && !def.replay && !root);
  await resolveBuiltins(deps, orgId, disabled, def.subagents, scope, acc, blocked);

  const pluginTools = deps.host.tools().filter((t) => {
    if (
      t.plugin === "memory" &&
      (root?.is_direct || (def.sandboxConversationId && !def.replay && !root))
    )
      return false;
    return !blocked || !t.deviceAccess;
  });
  const apps = await loadOrgConnectors(deps.db, orgId, { includeDeleted: false });
  const enabledPlugins =
    pluginTools.length > 0 || apps.length > 0
      ? await deps.host.enabledPlugins(orgId)
      : new Set<string>();

  await resolveExtensionTools(deps, orgId, pluginTools, enabledPlugins, disabled, def.source, acc);
  await resolveConnectorTools(deps, orgId, apps, enabledPlugins, disabled, acc);

  return { tools, unavailable, hidden };
}

/** Whether `ToolSearch` is active (see `forAgent`); checks thresholds first before reading org settings. */
async function searchActive(
  deps: Pick<RegistryDeps, "db" | "builtinTools" | "config">,
  orgId: string,
  tools: readonly ResolvedTool[],
): Promise<boolean> {
  const cfg = deps.config?.get().tools;
  if (!cfg || !deps.builtinTools.list().some((b) => b.spec.name === TOOL_SEARCH)) return false;
  const over =
    tools.length > cfg.searchThresholdTools ||
    estimateToolTokens(tools) > cfg.searchThresholdTokens;
  if (!over) return false;
  return (await readOrgSettings(deps.db.db, orgId)).toolSearch === "on";
}

/**
 * Resolves what the agent has, then decides on `ToolSearch`: the org setting
 * `toolSearch === "on"` and more than `tools.searchThresholdTools` tools or more than
 * `tools.searchThresholdTokens` estimated definition tokens; when on, the builtin `ToolSearch` is
 * appended. `skillLoad`: the log has a skills catalog snapshot (`skills_catalog`, Ruling M17) ->
 * the builtin `Skill` is added (always fully loaded).
 */
export async function resolveForAgent(
  deps: RegistryDeps,
  orgId: string,
  def: ForAgentDef,
): Promise<AgentTools> {
  const [resolved, denied] = await Promise.all([
    resolveTools(deps, orgId, def),
    def.replay === true ? new Set<string>() : deps.switches.offKeys(orgId),
  ]);
  const { unavailable, hidden } = resolved;
  const visible = (tool: ResolvedTool): boolean => {
    if (!denied.has(tool.key)) return true;
    hidden.push({ ref: tool.key, reason: toolTurnedOffReason(tool.key) });
    return false;
  };
  const builtins = deps.builtinTools.list();
  const tools = filterSubagentTools(resolved.tools, def.subagentTools).filter(visible);
  // `SendMessage` to an agent that has `Agent` (to reach its sub-agents) or a parent;
  // `SubagentHandback` to a sub-agent only; a fork invocation's child reports by its reply
  const toParent = def.child === true && def.forkChild !== true;
  const messageTools = [
    ...(toParent || tools.some((t) => t.key === AGENT_TOOL) ? [SEND_MESSAGE] : []),
    ...(toParent ? [SUBAGENT_HANDBACK] : []),
  ];
  for (const name of messageTools) {
    const b = builtins.find((x) => x.spec.name === name);
    if (b) tools.push(builtinTool(b, b.spec));
  }
  const sl = def.skillLoad === true && builtins.find((x) => x.spec.name === SKILL_LOAD);
  if (sl) {
    tools.push({
      key: SKILL_LOAD,
      source: { kind: "builtin", name: SKILL_LOAD },
      spec: sl.spec,
      specHash: specHash(sl.spec),
      defaultPolicy: sl.defaultPolicy,
      ...(sl.timeoutMs !== undefined && { timeoutMs: sl.timeoutMs }),
    });
  }
  for (let i = tools.length - 1; i >= 0; i--) {
    const tool = tools[i];
    if (tool !== undefined && !visible(tool)) tools.splice(i, 1);
  }
  const toolSearch = !denied.has(TOOL_SEARCH) && (await searchActive(deps, orgId, tools));
  if (toolSearch) {
    const b = builtins.find((x) => x.spec.name === TOOL_SEARCH) as BuiltinTool;
    tools.push({
      key: TOOL_SEARCH,
      source: { kind: "builtin", name: TOOL_SEARCH },
      spec: b.spec,
      specHash: specHash(b.spec),
      defaultPolicy: b.defaultPolicy,
    });
  }
  return { tools, unavailable, hidden, toolSearch };
}
