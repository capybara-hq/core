import {
  AGENT_TEMPLATE_LIMITS,
  type AgentTemplate,
  type AgentTemplateInlineSubagent,
  extensionToolKey,
  parseToolKey,
} from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { AgentView } from "../agent-lookup.js";
import type { DisabledToolRef, InlineAgentTemplate, Subagents } from "../definition.js";
import { loadTemplates } from "../templates/queries.js";
import { templateTypeOf } from "../templates/types.js";
import { type ConnectorPolicyEntry, extractConnectorEntries } from "./from-agent-connectors.js";
import { resolveAgentSkills } from "./from-agent-skills.js";
import type { SaveAsOmission } from "./types.js";
import { parseTemplateDefinition } from "./validation.js";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORTS)[number];
const TOOL_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const isBlank = (s: unknown): boolean => typeof s !== "string" || s.trim() === "";

function extractEffortAndReportModelOmissions(
  def: AgentView["definition"],
  omitted: SaveAsOmission[],
): Effort | undefined {
  const effortParam = def.modelParams?.effort;
  const effort =
    typeof effortParam === "string" && EFFORTS.includes(effortParam as Effort)
      ? (effortParam as Effort)
      : undefined;
  for (const key of Object.keys(def.modelParams ?? {})) {
    if (key === "effort" && effort !== undefined) continue;
    omitted.push({ kind: "model_param", name: key, reason: "model_param" });
  }
  if (def.fallback != null) {
    omitted.push({
      kind: "fallback_model",
      name: `${def.fallback.provider}/${def.fallback.model}`,
      reason: "fallback",
    });
  }
  return effort;
}

function extractToolPolicies(rawPolicies: AgentView["definition"]["toolPolicies"]): {
  toolPolicies: Record<string, "ask" | "deny">;
  connectorPolicies: Map<string, ConnectorPolicyEntry[]>;
} {
  // builtin / plugin keys stay keys; a connector tool's policy goes to its connector entry by
  // tool name (`policies`), since the key embeds this org's connector slug
  const toolPolicies: Record<string, "ask" | "deny"> = {};
  const connectorPolicies = new Map<string, ConnectorPolicyEntry[]>();
  for (const [k, v] of Object.entries(rawPolicies ?? {})) {
    // a template only tightens: an agent's `allow` (a connector tool's, decision 2026-11-09)
    // is not carried into it
    if (v === "allow") continue;
    const parsed = parseToolKey(k);
    if (parsed !== null && parsed.kind !== "connector" && TOOL_KEY_RE.test(k)) {
      toolPolicies[k] = v;
      continue;
    }
    if (parsed?.kind === "connector") {
      const list = connectorPolicies.get(parsed.slug) ?? [];
      list.push({ key: k, tool: parsed.tool, policy: v });
      connectorPolicies.set(parsed.slug, list);
    }
  }
  return { toolPolicies, connectorPolicies };
}

async function extractToolsAndPolicies(
  db: KernelSchemaDb,
  orgId: string,
  def: AgentView["definition"],
  extensionTools: readonly { plugin: string; name: string }[],
  omitted: SaveAsOmission[],
): Promise<{
  disallowedTools: string[];
  connectorRefs: { connectorId: string; off: string[] }[];
  toolPolicies: Record<string, "ask" | "deny">;
  connectorPolicies: Map<string, ConnectorPolicyEntry[]>;
}> {
  const L = AGENT_TEMPLATE_LIMITS;
  const disabled = def.disabledTools ?? [];
  const disallowedTools: string[] = [];
  const disallow = (key: string) => {
    if (!TOOL_KEY_RE.test(key) || disallowedTools.includes(key)) return;
    if (disallowedTools.length >= L.tools) {
      omitted.push({ kind: "tool", name: key, reason: "limit" });
      return;
    }
    disallowedTools.push(key);
  };
  for (const r of disabled) {
    if (r.kind === "builtin") disallow(r.name);
    else if (r.kind === "plugin") {
      const names =
        r.tools === "all"
          ? extensionTools.filter((x) => x.plugin === r.plugin).map((x) => x.name)
          : r.tools;
      for (const n of names) disallow(extensionToolKey(r.plugin, n));
    }
  }
  const liveConnectors = await db
    .selectFrom("connectors")
    .select(["id"])
    .where("org_id", "=", orgId)
    .where("status", "=", "active")
    .where("deleted_at", "is", null)
    .orderBy("created_at")
    .orderBy("id")
    .execute();
  const connectorRefs: { connectorId: string; off: string[] }[] = [];
  for (const c of liveConnectors) {
    const entry = disabled.find(
      (r): r is Extract<DisabledToolRef, { kind: "connector" }> =>
        r.kind === "connector" && r.connectorId === c.id,
    );
    if (entry?.tools === "all") continue;
    connectorRefs.push({ connectorId: c.id, off: entry === undefined ? [] : entry.tools });
  }
  const { toolPolicies, connectorPolicies } = extractToolPolicies(def.toolPolicies);
  return { disallowedTools, connectorRefs, toolPolicies, connectorPolicies };
}

function emptyInlineField(t: InlineAgentTemplate): "description" | "instructions" | null {
  if (isBlank(t.description)) return "description";
  if (isBlank(t.instructions)) return "instructions";
  return null;
}

function mapInlineSubagent(
  t: InlineAgentTemplate,
  skillName: (id: string) => string | null,
  omitted: SaveAsOmission[],
): AgentTemplateInlineSubagent {
  const L = AGENT_TEMPLATE_LIMITS;
  // no allowlist stays none (all of the agent's tools); a list, even `[]`, is written
  const listed = t.tools ?? [];
  const ownTools = listed.filter(
    (k) => TOOL_KEY_RE.test(k) && parseToolKey(k)?.kind !== "connector",
  );
  // a connector key embeds this org's slug: an allowlist cannot carry it elsewhere
  if (listed.some((k) => parseToolKey(k)?.kind === "connector")) {
    omitted.push({
      kind: "subagent_inline",
      name: t.name,
      field: "tools",
      reason: "connector_tool",
    });
  }
  for (const field of ["disallowedTools", "toolPolicies", "effort", "maxSteps"] as const) {
    if (t[field] !== undefined) {
      omitted.push({
        kind: "subagent_inline",
        name: t.name,
        field,
        reason: "unsupported_field",
      });
    }
  }
  const inlineSkills: string[] = [];
  for (const id of t.skills ?? []) {
    const n = skillName(id);
    if (n === null || inlineSkills.includes(n)) continue;
    if (inlineSkills.length >= L.skills) {
      omitted.push({ kind: "skill", name: n, id, reason: "limit" });
      continue;
    }
    inlineSkills.push(n);
  }
  return {
    name: t.name,
    description: t.description,
    instructions: t.instructions,
    ...(t.tools !== undefined && { tools: [...new Set(ownTools)].slice(0, L.tools) }),
    skills: inlineSkills,
    model: t.model ?? "inherit",
  };
}

async function extractSubagents(
  db: KernelSchemaDb,
  orgId: string,
  sub: Subagents | undefined,
  skillName: (id: string) => string | null,
  omitted: SaveAsOmission[],
): Promise<AgentTemplate["subagents"]> {
  if (sub === undefined) return undefined;
  const L = AGENT_TEMPLATE_LIMITS;
  const types: string[] = [];
  const inline: AgentTemplateInlineSubagent[] = [];
  const room = () => types.length + inline.length < L.subagentTypes;
  const found = await loadTemplates(db, orgId, sub.templates ?? []);
  for (const id of sub.templates ?? []) {
    const t = found.get(id);
    if (!t) {
      omitted.push({ kind: "subagent_template", name: id, id, reason: "unavailable" });
      continue;
    }
    const type = templateTypeOf(t.plugin, t.name);
    if (types.includes(type)) continue;
    if (!room()) {
      omitted.push({ kind: "subagent_template", name: type, id, reason: "limit" });
      continue;
    }
    types.push(type);
  }
  for (const t of sub.inline ?? []) {
    // a template requires both texts non-blank (the SDK rule); the agent's schema does not
    const empty = emptyInlineField(t);
    if (empty !== null) {
      omitted.push({ kind: "subagent_inline", name: t.name, field: empty, reason: "empty_text" });
      continue;
    }
    if (!room()) {
      omitted.push({ kind: "subagent_inline", name: t.name, reason: "limit" });
      continue;
    }
    inline.push(mapInlineSubagent(t, skillName, omitted));
  }
  for (const a of sub.agents ?? []) {
    omitted.push({ kind: "subagent_agent", name: a.as, id: a.agentId, reason: "org_agent" });
  }
  return {
    ...(sub.general !== undefined && { general: sub.general }),
    ...(types.length > 0 && { types }),
    ...(inline.length > 0 && { inline }),
  };
}

/**
 * The template an agent is saved as (rulings P4-10, P4-11), with what was left out. Pure reads of
 * the org's state through `db`.
 */
export async function templateFromAgent(
  db: KernelSchemaDb,
  orgId: string,
  agent: AgentView,
  meta: { name: string; description: string },
  /** The extension tools loaded on this replica (a wholly turned-off extension's tools). */
  extensionTools: readonly { plugin: string; name: string }[] = [],
): Promise<{ template: AgentTemplate; omitted: SaveAsOmission[] }> {
  const def = agent.definition;
  const omitted: SaveAsOmission[] = [];

  // Model: `modelRef` and `effort` only; every other parameter and the fallback are listed
  const effort = extractEffortAndReportModelOmissions(def, omitted);

  // Tools (tools default-on spec §3): the template turns off what the agent turns off
  // (`disallowedTools`, builtin and extension tool keys; a wholly turned-off extension as all its
  // loaded tools); every connector on for the agent becomes a `connectors` entry
  const { disallowedTools, connectorRefs, toolPolicies, connectorPolicies } =
    await extractToolsAndPolicies(db, orgId, def, extensionTools, omitted);

  // Skills (skills default-on spec §6.2): the agent has every skill on in the org; its
  // `disabledSkills` become `disallowedSkills` (a whole plugin as `<plugin>:*`, a plugin's skill
  // as `<plugin>:<name>`, a skill entry by its current name); entries that no longer resolve to a
  // usable skill are listed. The agent's own skills are not in the org library: listed.
  const inlineSkillIds = (def.subagents?.inline ?? []).flatMap((t) => t.skills ?? []);
  const { disallowedSkills, skillName } = await resolveAgentSkills(
    db,
    orgId,
    agent.id,
    def.disabledSkills ?? [],
    inlineSkillIds,
    omitted,
  );

  // Connectors (P4-11), then the agent's pending connectors as they are
  const pending = (def as { pendingConnectors?: unknown }).pendingConnectors;
  const connectors = await extractConnectorEntries(
    db,
    orgId,
    connectorRefs,
    connectorPolicies,
    pending,
    omitted,
  );

  // Sub-agents: template ids -> types, inline skill ids -> names; org agents are left out
  const subagents = await extractSubagents(db, orgId, def.subagents, skillName, omitted);

  const quickActions: { title: string; body: string }[] = [];
  for (const q of agent.profile.quickActions) {
    if (isBlank(q.title) || isBlank(q.body)) {
      omitted.push({ kind: "quick_action", name: q.title, reason: "empty_text" });
      continue;
    }
    quickActions.push({ title: q.title, body: q.body });
  }
  const template: AgentTemplate = {
    name: meta.name,
    description: meta.description,
    instructions: def.instructions ?? "",
    ...(disallowedTools.length > 0 && { disallowedTools }),
    ...(Object.keys(toolPolicies).length > 0 && { toolPolicies }),
    model: "standard",
    modelRef: `${def.model.provider}/${def.model.model}`,
    ...(effort !== undefined && { effort }),
    ...(disallowedSkills.length > 0 && { disallowedSkills }),
    ...(connectors.length > 0 && { connectors }),
    ...(subagents !== undefined && { subagents }),
    ...(quickActions.length > 0 && { quickActions }),
    ...(def.instructionFiles !== undefined && {
      instructionFiles: def.instructionFiles.map((f) => ({ name: f.name, content: f.content })),
    }),
  };
  // the same rules as a template file: a template that would not load is never written
  return {
    template: parseTemplateDefinition(template as unknown as Record<string, unknown>),
    omitted,
  };
}
