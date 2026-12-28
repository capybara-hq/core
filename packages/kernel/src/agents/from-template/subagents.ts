import {
  type AgentTemplate,
  type AgentTemplateInlineSubagent,
  connectorToolKey,
  extensionToolKey,
} from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { SkillVersionRow } from "../../skills/usable.js";
import {
  AGENT_BUILTIN_NAMES,
  AGENT_TOOL,
  BASH_COMPANION_TOOLS,
  BUILTIN,
} from "../../tools/builtin-names.js";
import {
  builtinDisabled,
  connectorToolDisabled,
  type DisabledToolRef,
  extensionToolDisabled,
  type InlineAgentTemplate,
  SUBAGENT_NAME_RE,
  SUBAGENT_ROSTER_MAX,
  type Subagents,
} from "../definition.js";
import { usableTemplates } from "../templates/queries.js";
import { type TemplateRow, templateTypeOf } from "../templates/types.js";
import type { OrgConnector } from "./connectors.js";
import { skillByName } from "./content-tools-skills.js";
import {
  cutUtf16,
  type PlanItem,
  type PlanItemRecorder,
  type PlanOptions,
  POLICY_RANK,
} from "./types.js";

function findRosterType(
  roster: readonly { id: string; type: string }[],
  type: string,
  ownPlugin: string | null,
): { id: string; type: string } | undefined {
  // a bare name prefers the template's own plugin (`<plugin>:<name>`, as a forked skill's
  // `agent` does: resolveSkillForkType), then the exact type, then a unique `<p>:<name>`
  // (findType); a qualified name only matches exactly
  const own =
    !type.includes(":") && ownPlugin !== null
      ? roster.find((r) => r.type === templateTypeOf(ownPlugin, type))
      : undefined;
  const bare = type.includes(":") ? [] : roster.filter((r) => r.type.endsWith(`:${type}`));
  return own ?? roster.find((r) => r.type === type) ?? (bare.length === 1 ? bare[0] : undefined);
}

function planInlineSubagentSkills(
  x: AgentTemplateInlineSubagent,
  usable: readonly SkillVersionRow[],
  ownPlugin: string | null,
  items: readonly PlanItem[],
  item: PlanItemRecorder,
): string[] {
  const skillIds: string[] = [];
  for (const name of x.skills ?? []) {
    const s = skillByName(usable, name, ownPlugin);
    if (!s) {
      if (!items.some((i) => i.kind === "skill" && i.name === name)) {
        item("skill", name, "unavailable", "not_found");
      }
      continue;
    }
    if (!skillIds.includes(s.id)) skillIds.push(s.id);
    if (!items.some((i) => i.kind === "skill" && i.name === name)) {
      item("skill", name, "carried", "subagent");
    }
  }
  return skillIds;
}

async function planSubagentTypes(
  db: KernelSchemaDb,
  orgId: string,
  ownPlugin: string | null,
  types: readonly string[],
  taken: Set<string>,
  inlineNames: ReadonlySet<string>,
  room: number,
  item: PlanItemRecorder,
): Promise<{ templateIds: string[]; room: number }> {
  const templateIds: string[] = [];
  if (types.length === 0) return { templateIds, room };
  const roster = (await usableTemplates(db, orgId)).map((u) => ({
    id: u.id,
    type: templateTypeOf(u.plugin, u.name),
  }));
  let left = room;
  for (const type of types) {
    const found = findRosterType(roster, type, ownPlugin);
    if (found === undefined) {
      item("subagent", type, "unavailable", "type_not_found");
    } else if (taken.has(found.type) || inlineNames.has(found.type)) {
      item("subagent", type, "unavailable", "type_taken");
    } else if (left <= 0 || templateIds.length >= 20) {
      item("subagent", type, "unavailable", "too_many");
    } else {
      taken.add(found.type);
      templateIds.push(found.id);
      left -= 1;
      item("subagent", found.type, "carried");
    }
  }
  return { templateIds, room: left };
}

function planInlineSubagents(
  entries: readonly AgentTemplateInlineSubagent[],
  usable: readonly SkillVersionRow[],
  ownPlugin: string | null,
  taken: Set<string>,
  room: number,
  items: readonly PlanItem[],
  item: PlanItemRecorder,
  dropped: string[],
): InlineAgentTemplate[] {
  const inline: InlineAgentTemplate[] = [];
  let left = room;
  for (const x of entries) {
    if (!SUBAGENT_NAME_RE.test(x.name) || taken.has(x.name)) {
      item("subagent", x.name, "unavailable", "type_taken");
      continue;
    }
    if (left <= 0 || inline.length >= 10) {
      item("subagent", x.name, "unavailable", "too_many");
      continue;
    }
    taken.add(x.name);
    left -= 1;
    const skillIds = planInlineSubagentSkills(x, usable, ownPlugin, items, item);
    const description = cutUtf16(x.description, 4096);
    const instr = cutUtf16(x.instructions, 100_000);
    if (description !== x.description) dropped.push(`subagents.inline.${x.name}.description`);
    if (instr !== x.instructions) dropped.push(`subagents.inline.${x.name}.instructions`);
    inline.push({
      name: x.name,
      description,
      instructions: instr,
      // absent = no allowlist (all the agent's tools), `[]` = no tools (ruling P4-T3-8)
      ...(x.tools !== undefined && { tools: [...x.tools] }),
      ...(skillIds.length > 0 && { skills: skillIds.slice(0, 3) }),
      ...(x.model !== undefined && { model: x.model }),
    });
    item("subagent", x.name, "carried");
  }
  return inline;
}

/** Resolves template `subagents` types and inline definitions (P4-5). */
export async function planSubagents(
  db: KernelSchemaDb,
  orgId: string,
  row: TemplateRow,
  t: AgentTemplate,
  usable: readonly SkillVersionRow[],
  disabled: readonly DisabledToolRef[],
  items: readonly PlanItem[],
  item: PlanItemRecorder,
  dropped: string[],
): Promise<Subagents | undefined> {
  const sub = t.subagents;
  if (sub === undefined) return undefined;
  const out: Subagents = {};
  if (sub.general !== undefined) out.general = sub.general;
  const initialRoom = SUBAGENT_ROSTER_MAX - (sub.general === false ? 0 : 1);
  const taken = new Set<string>(sub.general === false ? [] : ["general-purpose"]);
  const inlineNames = new Set((sub.inline ?? []).map((x) => x.name));
  const { templateIds, room } = await planSubagentTypes(
    db,
    orgId,
    row.plugin,
    sub.types ?? [],
    taken,
    inlineNames,
    initialRoom,
    item,
  );
  if (templateIds.length > 0) out.templates = templateIds;
  const inline = planInlineSubagents(
    sub.inline ?? [],
    usable,
    row.plugin,
    taken,
    room,
    items,
    item,
    dropped,
  );
  if (inline.length > 0) out.inline = inline;
  // a roster needs the `Agent` tool (ruling P4-T3-5): it is on unless the template disallows
  // it; a template whose allowlist leaves it out still gets it (kept on above)
  const describes = templateIds.length > 0 || inline.length > 0 || sub.general === true;
  if (
    describes &&
    t.tools !== undefined &&
    !t.tools.includes(AGENT_TOOL) &&
    !builtinDisabled(disabled, AGENT_TOOL)
  ) {
    item("tool", AGENT_TOOL, "carried", "subagents");
  }
  return out;
}

function collectAvailableToolKeys(
  opts: PlanOptions,
  disabled: readonly DisabledToolRef[],
  slugs: ReadonlyMap<string, OrgConnector>,
): Set<string> {
  // the tool keys the agent has (of those the template can name), for policies and inline
  // allowlists: its builtins, the enabled extensions' tools and the bound connectors' tools, each
  // unless turned off
  const keys = new Set<string>();
  for (const name of AGENT_BUILTIN_NAMES) {
    if (builtinDisabled(disabled, name)) continue;
    keys.add(name);
    if (name === BUILTIN.Bash) for (const c of BASH_COMPANION_TOOLS) keys.add(c);
  }
  for (const x of opts.pluginTools) {
    if (opts.enabledPlugins.has(x.plugin) && !extensionToolDisabled(disabled, x.plugin, x.name)) {
      keys.add(extensionToolKey(x.plugin, x.name));
    }
  }
  for (const c of slugs.values()) {
    for (const n of c.tools) {
      if (!connectorToolDisabled(disabled, c.id, n)) keys.add(connectorToolKey(c.slug, n));
    }
  }
  return keys;
}

/**
 * Computes the available tool keys on the planned agent, merges `toolPolicies` and
 * `connectorPolicies`, and filters inline sub-agent tool allowlists against the available keys.
 */
export function planToolPoliciesAndInlineTools(
  t: AgentTemplate,
  opts: PlanOptions,
  disabled: readonly DisabledToolRef[],
  slugs: ReadonlyMap<string, OrgConnector>,
  connectorPolicies: Record<string, "ask" | "deny">,
  subagents: Subagents | undefined,
  dropped: string[],
): Record<string, "ask" | "deny"> {
  const keys = collectAvailableToolKeys(opts, disabled, slugs);
  const toolPolicies: Record<string, "ask" | "deny"> = {};
  for (const [key, p] of [
    ...Object.entries(t.toolPolicies ?? {}),
    ...Object.entries(connectorPolicies),
  ]) {
    if (!keys.has(key) || (p !== "ask" && p !== "deny")) continue;
    const prev = toolPolicies[key];
    if (prev === undefined || POLICY_RANK[p] > POLICY_RANK[prev]) toolPolicies[key] = p;
  }
  for (const x of subagents?.inline ?? []) {
    if (x.tools === undefined) continue;
    for (const k of x.tools) {
      if (!keys.has(k)) dropped.push(`subagents.inline.${x.name}.tools.${k}`);
    }
    // an allowlist stays one: all its tools dropped leaves `[]` (no tool), never all of them
    x.tools = x.tools.filter((k) => keys.has(k));
  }
  return toolPolicies;
}
