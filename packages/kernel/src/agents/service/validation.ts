import { parseToolKey } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { agentSkills } from "../../skills/usable.js";
import { isAgentVisibleTo } from "../agent-lookup.js";
import {
  type AgentDefinition,
  type DisabledToolRef,
  normalizeStoredDefinition,
  paramIssues,
  SUBAGENT_NAME_RE,
  SUBAGENT_ROSTER_MAX,
} from "../definition.js";
import type { AgentDefinitionInput } from "../instruction-files.js";
import { loadTemplates, templateTypeOf } from "../templates.js";
import { isToolPolicyKey } from "./helpers.js";
import type { AgentsHost } from "./host.js";
import type { AgentWarning, SubagentsProblem } from "./types.js";

/**
 * Checks `subagents` of an agent definition in the caller's transaction (spec §5.2); throws 400
 * `agent.subagents_invalid` with one detail per problem (`{ reason, path, value? }`):
 * - `not_found`: a template id that is not a usable agent template of the org (its own, a linked
 *   copy, or a platform template on in the org);
 * - `invalid_name`: an inline name or `agents[].as` outside {@link SUBAGENT_NAME_RE}, or
 *   `general-purpose`; `duplicate`: a roster type listed twice (a template id twice included, a
 *   bare template type equal to an inline name, a template typed `general-purpose`);
 * - `tool_not_selected`: an inline template's `tools`, `disallowedTools` or `toolPolicies` key that
 *   is not a tool key of this agent (`toolKeys`, from `ToolRegistry.checkRefs`);
 * - `skill_not_available`: an inline skill id that is not one of this agent's skills (its own,
 *   the ones it shared, every skill on in the org its `disabledSkills` leaves on; skills default-on
 *   spec §4, §6.1);
 * - `self`: this agent allowlisted; `agent_not_available`: an allowlisted agent that is not a live
 *   agent of the org visible to the person saving with `subagents.dispatchable: true` in its
 *   current version;
 * - `too_many`: more than {@link SUBAGENT_ROSTER_MAX} roster entries.
 * Template ids and allowlisted agents already in the current version (`kept`) are not re-checked
 * for `not_found` / `agent_not_available`: a template uninstalled or an agent switched off later
 * does not block other edits (the dispatch refuses it at run time).
 */
export async function assertSubagents(
  t: KernelSchemaDb,
  a: {
    orgId: string;
    agentId: string | null;
    actorAccountId: string;
    definition: AgentDefinition;
    toolKeys: ReadonlySet<string>;
    kept?: AgentDefinition["subagents"];
  },
): Promise<void> {
  const sub = a.definition.subagents;
  if (sub === undefined) return;
  const details: { reason: SubagentsProblem; path: string; value?: string; message?: string }[] =
    [];
  const add = (reason: SubagentsProblem, path: string, value?: string, message?: string): void => {
    details.push({
      reason,
      path,
      ...(value !== undefined && { value }),
      ...(message !== undefined && { message }),
    });
  };
  const types = new Set<string>(sub.general === false ? [] : ["general-purpose"]);
  const claim = (type: string, path: string) => {
    if (types.has(type)) add("duplicate", path, type);
    types.add(type);
  };
  const name = (value: string, path: string) => {
    if (!SUBAGENT_NAME_RE.test(value) || value === "general-purpose") {
      add("invalid_name", path, value);
      return;
    }
    claim(value, path);
  };

  const templates = sub.templates ?? [];
  const keptTemplates = new Set(a.kept?.templates ?? []);
  const ids = [...new Set(templates)];
  // usable templates (the org's, linked copies, platform templates on in the org) by id
  const usable = await loadTemplates(t, a.orgId, ids);
  // kept ids that are no longer usable: their type from the stored row, deleted or off included
  const gone = ids.filter((id) => !usable.has(id) && keptTemplates.has(id));
  const goneTypes = new Map<string, string>();
  if (gone.length > 0) {
    const [orgRows, platformRows] = await Promise.all([
      t
        .selectFrom("agent_templates")
        .select(["id", "name", "plugin_name"])
        .where("org_id", "=", a.orgId)
        .where("id", "in", gone)
        .execute(),
      t
        .selectFrom("platform_agent_templates")
        .select(["id", "name", "plugin_name"])
        .where("id", "in", gone)
        .execute(),
    ]);
    for (const r of [...platformRows, ...orgRows]) {
      goneTypes.set(r.id, templateTypeOf(r.plugin_name, r.name));
    }
  }
  templates.forEach((id, i) => {
    const path = `subagents.templates.${i}`;
    const row = usable.get(id);
    if (!keptTemplates.has(id) && row === undefined) {
      add("not_found", path, id);
      return;
    }
    // claimed by its roster type (`<plugin>:<name>`, or a bare `<name>` without a plugin;
    // roster.ts templateType), so nothing shadows it; `general-purpose` is reserved
    const type =
      row === undefined
        ? (goneTypes.get(id) ?? `template:${id}`)
        : templateTypeOf(row.plugin, row.name);
    if (type === "general-purpose" && sub.general === false) add("duplicate", path, type);
    claim(type, path);
  });

  const inline = sub.inline ?? [];
  const skillIds = [...new Set(inline.flatMap((x) => x.skills ?? []))];
  // the agent's effective skills (an agent being created has no own or shared ones yet)
  const available =
    skillIds.length === 0
      ? new Set<string>()
      : new Set(
          (
            await agentSkills(t, {
              orgId: a.orgId,
              agentId: a.agentId ?? "",
              disabledSkills: a.definition.disabledSkills ?? [],
            })
          ).flatMap((r) => (r.platformSkillId !== undefined ? [r.id, r.platformSkillId] : [r.id])),
        );
  inline.forEach((x, i) => {
    const base = `subagents.inline.${i}`;
    name(x.name, `${base}.name`);
    const tool = (key: string, path: string) => {
      if (!a.toolKeys.has(key)) add("tool_not_selected", path, key);
    };
    for (const [j, key] of (x.tools ?? []).entries()) tool(key, `${base}.tools.${j}`);
    for (const [j, key] of (x.disallowedTools ?? []).entries()) {
      tool(key, `${base}.disallowedTools.${j}`);
    }
    for (const key of Object.keys(x.toolPolicies ?? {})) {
      if (!isToolPolicyKey(key, a.toolKeys)) tool(key, `${base}.toolPolicies.${key}`);
    }
    (x.skills ?? []).forEach((id, j) => {
      if (!available.has(id)) add("skill_not_available", `${base}.skills.${j}`, id);
    });
  });

  const keptAgents = new Set((a.kept?.agents ?? []).map((x) => x.agentId));
  for (const [i, x] of (sub.agents ?? []).entries()) {
    const base = `subagents.agents.${i}`;
    name(x.as, `${base}.as`);
    if (x.agentId === a.agentId) {
      add("self", `${base}.agentId`, x.agentId);
      continue;
    }
    if (keptAgents.has(x.agentId)) continue;
    const row = await t
      .selectFrom("agents")
      .where("agents.is_direct", "=", false)
      .innerJoin("agent_versions", (j) =>
        j
          .onRef("agent_versions.agent_id", "=", "agents.id")
          .onRef("agent_versions.version", "=", "agents.current_version"),
      )
      .select("agent_versions.definition")
      .where("agents.id", "=", x.agentId)
      .where("agents.org_id", "=", a.orgId)
      .where("agents.deleted_at", "is", null)
      .executeTakeFirst();
    const dispatchable =
      (row?.definition as AgentDefinition | undefined)?.subagents?.dispatchable === true;
    if (!dispatchable || !(await isAgentVisibleTo(t, x.agentId, a.actorAccountId))) {
      add("agent_not_available", `${base}.agentId`, x.agentId);
    }
  }

  const count =
    (sub.general === false ? 0 : 1) + templates.length + inline.length + (sub.agents?.length ?? 0);
  if (count > SUBAGENT_ROSTER_MAX) add("too_many", "subagents");
  if (details.length > 0) {
    throw new ApiError(
      "agent.subagents_invalid",
      `Invalid sub-agents: ${details
        .map((d) => `${d.path} (${d.reason}${d.message === undefined ? "" : `: ${d.message}`})`)
        .join(", ")}`,
      details,
    );
  }
}

/**
 * Checks the turned-off tools and the policies (tools default-on spec §2): `disabledTools` must
 * name existing builtins, extensions and connectors (`ToolRegistry.checkDisabled`); `toolPolicies`
 * keys must be tools the agent could have, on or off (values only tighten, by the schema); a
 * sub-agent's key filter is never saved. Invalid -> `validation_failed` at `disabledTools.<i>` /
 * `toolPolicies.<key>` / `subagentTools`. The list is stored in canonical form.
 */
export async function checkTools(
  host: AgentsHost,
  orgId: string,
  def: AgentDefinitionInput,
  kept: readonly DisabledToolRef[] = [],
): Promise<Set<string>> {
  const { keys, issues } = await host.tools.checkDisabled(orgId, def.disabledTools ?? [], kept);
  const details = [...issues];
  if (def.subagentTools !== undefined) {
    details.push({
      path: "subagentTools",
      message: "subagentTools is set only on a sub-agent's definition at dispatch",
    });
  }
  for (const [key, policy] of Object.entries(def.toolPolicies)) {
    // `allow` counts only for a connector tool (decision 2026-11-09): elsewhere a policy only
    // tightens, so an `allow` there is refused rather than kept as a no-op
    if (policy === "allow" && parseToolKey(key)?.kind !== "connector") {
      details.push({
        path: `toolPolicies.${key}`,
        message: `"allow" applies only to a connector's tools; "${key}" can only be tightened (ask or deny)`,
      });
      continue;
    }
    if (!isToolPolicyKey(key, keys)) {
      details.push({
        path: `toolPolicies.${key}`,
        message: `"${key}" is not a tool of this agent`,
      });
    }
  }
  if (details.length > 0) {
    throw new ApiError("validation_failed", "Invalid tool references", details);
  }
  return keys;
}

/**
 * The current version's `disabledTools` (empty for an agent that is not there: the update's own
 * checks report that): entries kept from it are not re-checked, so a connector deleted or an
 * extension uninstalled later never blocks other edits.
 */
export async function keptDisabled(
  host: AgentsHost,
  orgId: string,
  agentId: string,
): Promise<DisabledToolRef[]> {
  const row = await host.db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .innerJoin("agent_versions", (j) =>
      j
        .onRef("agent_versions.agent_id", "=", "agents.id")
        .onRef("agent_versions.version", "=", "agents.current_version"),
    )
    .select("agent_versions.definition")
    .where("agents.id", "=", agentId)
    .where("agents.org_id", "=", orgId)
    .executeTakeFirst();
  return row === undefined ? [] : (normalizeStoredDefinition(row.definition).disabledTools ?? []);
}

/**
 * Validates that both main and fallback models resolve as enabled `chat` models in the org
 * (disabled or non-chat models -> 400 `agent.model_unavailable`, spec B §5.3), and strictly
 * validates `modelParams` / `fallbackParams` against each model's declared parameters
 * (`fallbackParams` must be empty when there is no fallback); invalid -> `validation_failed`.
 * Returns non-blocking warnings.
 */
export async function checkModels(
  host: AgentsHost,
  orgId: string,
  def: AgentDefinitionInput,
): Promise<AgentWarning[]> {
  const registry = host.providers;
  const main = await registry.resolve(orgId, def.model);
  const fallback = def.fallback === null ? null : await registry.resolve(orgId, def.fallback);
  const details = [
    ...paramIssues("modelParams", main.info.parameters, def.modelParams),
    ...paramIssues("fallbackParams", fallback?.info.parameters ?? [], def.fallbackParams),
  ];
  if (details.length > 0) {
    throw new ApiError("validation_failed", "Invalid model parameters", details);
  }
  if (def.fallback === null) return [];
  return def.fallback.provider === def.model.provider ? ["fallback_same_provider"] : [];
}

/** Every listed account must currently be a member of the org, else `member.not_found`; returns deduplicated ids. */
export async function checkMembers(
  t: KernelSchemaDb,
  orgId: string,
  ids: string[],
): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return unique;
  const found = await t
    .selectFrom("memberships")
    .select("account_id")
    .where("org_id", "=", orgId)
    .where("account_id", "in", unique)
    .execute();
  if (found.length !== unique.length) {
    throw new ApiError("member.not_found", "Agent member is not a member of the organization");
  }
  return unique;
}

/** Replaces the agent's explicit member list inside the caller's transaction. */
export async function setMembers(t: KernelSchemaDb, agentId: string, ids: string[]): Promise<void> {
  await t.deleteFrom("agent_members").where("agent_id", "=", agentId).execute();
  if (ids.length > 0) {
    await t
      .insertInto("agent_members")
      .values(ids.map((account_id) => ({ agent_id: agentId, account_id })))
      .execute();
  }
}
