import {
  type AgentTemplate,
  type AgentTemplateTier,
  type ModelParameter,
  sanitizeParams,
} from "@capybara-hq/plugin-sdk";
import {
  type AgentDefinition,
  canonicalDisabledSkills,
  canonicalDisabledTools,
  DisabledSkillRef,
  type DisabledToolRef,
  type ModelRef,
  type SubagentTools,
} from "../../agents/definition.js";
import { loadTemplates } from "../../agents/templates.js";
import { type EventPayload, SKILLS_CATALOG_MAX } from "../../conversations/events.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { ModelPurposesService } from "../../models/purposes.js";
import { invocationOf, resolveSkills } from "../../skills/catalog.js";
import { agentSkills, usableSkills } from "../../skills/usable.js";
import { AGENT_TOOL, CHILD_REMOVED_TOOLS } from "../../tools/builtin-names.js";
import { tightestLimit } from "../limits.js";
import type { ProviderRegistry } from "../providers.js";
import type { RosterEntry } from "./roster.js";

export { CHILD_REMOVED_TOOLS } from "../../tools/builtin-names.js";

/**
 * The roster entry's template is gone (an inline template edited away, a plugin template
 * uninstalled) between resolving the roster and reading it. The dispatch refuses the call as an
 * unknown type.
 */
export class SubagentTypeGoneError extends Error {
  constructor(readonly type: string) {
    super(`agent template ${type} not found`);
    this.name = "SubagentTypeGoneError";
  }
}

/** The effective (narrowed) definition of a sub-agent, frozen into its `subagent_started`. */
export interface EffectiveDefinition {
  definition: AgentDefinition;
  template: EventPayload<"subagent_started">["template"];
  /** The child's step limit; 0 = no limit. */
  maxSteps: number;
  /**
   * The template's `skills` the child has, in the template's order: the dispatch writes each as a
   * skill invocation message after the task (no model step spent loading them).
   */
  skills: TemplateSkill[];
  /**
   * Dispatch warnings (a template skill the child does not have), recorded in
   * `subagent_started.warnings`.
   */
  warnings: string[];
}

/** A template skill the child starts with: its catalog entry (the version its catalog lists). */
export interface TemplateSkill {
  id: string;
  version: number;
  source: string;
  name: string;
  plugin?: string;
}

export interface EffectiveDefinitionDeps {
  db: KernelSchemaDb;
  purposes: Pick<ModelPurposesService, "resolve">;
  /** Reads the resolved model's parameter declarations (a template `effort`). */
  registry: Pick<ProviderRegistry, "resolve">;
  config: Pick<KernelConfigService, "get">;
}

type Policy = "ask" | "deny";
const RANK: Record<Policy, number> = { ask: 1, deny: 2 };

const isPolicy = (p: unknown): p is Policy => p === "ask" || p === "deny";

/**
 * `base` with `over` applied on top, the stricter value winning per key (`deny` > `ask`). Values
 * other than `ask` / `deny` (stored template data is not re-validated; an agent's connector-tool
 * `allow`, which the policy check reads from the agent's current version) are skipped on both sides.
 */
export function stricterPolicies(
  base: Record<string, string>,
  over: Record<string, string>,
): Record<string, Policy> {
  const out: Record<string, Policy> = {};
  for (const [key, p] of Object.entries(base)) if (isPolicy(p)) out[key] = p;
  for (const [key, p] of Object.entries(over)) {
    if (!isPolicy(p)) continue;
    const prev = out[key];
    if (prev === undefined || RANK[p] > RANK[prev]) out[key] = p;
  }
  return out;
}

function intersectAllow(
  own: readonly string[] | undefined,
  parentAllow: readonly string[] | undefined,
): readonly string[] | undefined {
  if (own === undefined) return parentAllow;
  if (parentAllow === undefined) return own;
  return own.filter((k) => parentAllow.includes(k));
}

/**
 * A child's key filter (tools default-on spec §4): `deny` = the parent's own filter's (a nested
 * child), {@link CHILD_REMOVED_TOOLS}, `Agent` when the child is at the depth limit, and the
 * template's `disallowedTools`; `allow` = the template's `tools` allowlist met with the parent's
 * (absent on both = everything the parent has). Keys are deduplicated in first-seen order.
 */
function childFilter(
  removeAgent: boolean,
  template: {
    tools?: readonly string[] | undefined;
    disallowedTools?: readonly string[] | undefined;
  } | null,
  parent?: SubagentTools,
): SubagentTools {
  const deny = [
    ...new Set<string>([
      ...(parent?.deny ?? []),
      ...CHILD_REMOVED_TOOLS,
      ...(removeAgent ? [AGENT_TOOL] : []),
      ...(template?.disallowedTools ?? []),
    ]),
  ];
  const own = template?.tools === undefined ? undefined : [...new Set(template.tools)];
  const allow = intersectAllow(own, parent?.allow);
  return { ...(allow !== undefined && { allow: [...allow] }), deny };
}

/** The template fields the narrowing reads, from an inline or a plugin template. */
type TemplateLike = {
  [K in
    | "instructions"
    | "tools"
    | "disallowedTools"
    | "toolPolicies"
    | "model"
    | "effort"
    | "maxSteps"
    | "skills"
    | "disallowedSkills"]?: AgentTemplate[K] | undefined;
};

/**
 * A template's `disallowedSkills` as `disabledSkills` entries (skills default-on spec §6.1, §6.2):
 * `<plugin>:*` turns the whole plugin off, `<plugin>:<name>` one of its skills, and a bare `<name>`
 * the org's usable skills of that name without a plugin (by id). A bare name the org does not have
 * and an entry that is no valid reference (stored template data is not re-validated) are dropped.
 */
export async function disallowedSkillRefs(
  db: KernelSchemaDb,
  orgId: string,
  refs: readonly unknown[] | undefined,
): Promise<DisabledSkillRef[]> {
  const out: DisabledSkillRef[] = [];
  const bare = new Set<string>();
  for (const ref of refs ?? []) {
    if (typeof ref !== "string") continue;
    const i = ref.indexOf(":");
    if (i < 0) {
      bare.add(ref);
      continue;
    }
    const name = ref.slice(i + 1);
    const entry = DisabledSkillRef.safeParse({
      kind: "plugin",
      plugin: ref.slice(0, i),
      skills: name === "*" ? "all" : [name],
    });
    if (entry.success) out.push(entry.data);
  }
  if (bare.size > 0) {
    for (const s of await usableSkills(db, orgId)) {
      if (s.plugin === null && bare.has(s.name)) out.push({ kind: "skill", skillId: s.id });
    }
  }
  return out;
}

/** The warning of a template skill the child does not have. */
const skillNotLoadedText = (ref: string) =>
  `The skill "${ref}" is not among the sub-agent's skills, so it is not loaded.`;

/**
 * The template's `skills` the child has (skills default-on spec §6.1: they are never pinned), as
 * the entries its catalog lists, in the template's order: the catalog its first run records (the
 * agent `agentId` with the child's `disabledSkills`, model-invocable skills only).
 * Inline templates name skill ids (`byId`; a platform skill's id names its linked copy too), plugin
 * templates names (`<name>`, or `<plugin>:<name>` when the catalog's skill of that name is from
 * that plugin). The others become warnings.
 */
async function skillsToLoad(
  db: KernelSchemaDb,
  a: { orgId: string; agentId: string; disabledSkills: readonly DisabledSkillRef[] },
  refs: readonly string[],
  byId: boolean,
): Promise<{ skills: TemplateSkill[]; warnings: string[] }> {
  if (refs.length === 0) return { skills: [], warnings: [] };
  const input = { orgId: a.orgId, agentId: a.agentId, disabledSkills: [...a.disabledSkills] };
  const catalog = (await resolveSkills(db, { ...input, agent: input }))
    .filter((r) => invocationOf(r.manifest).model)
    .slice(0, SKILLS_CATALOG_MAX)
    .map((r) => r.skill);
  const rows = byId ? await agentSkills(db, input) : [];
  const skills: TemplateSkill[] = [];
  const warnings: string[] = [];
  for (const ref of refs) {
    let found: (typeof catalog)[number] | undefined;
    if (byId) {
      const row = rows.find((r) => r.id === ref || r.platformSkillId === ref);
      found = row && catalog.find((c) => c.id === row.id);
    } else {
      const i = ref.indexOf(":");
      found =
        i < 0
          ? catalog.find((c) => c.name === ref)
          : catalog.find((c) => c.name === ref.slice(i + 1) && c.plugin === ref.slice(0, i));
    }
    const f = found;
    if (f === undefined) warnings.push(skillNotLoadedText(ref));
    else if (!skills.some((s) => s.id === f.id)) {
      skills.push({
        id: f.id,
        version: f.version,
        source: f.source,
        name: f.name,
        ...(f.plugin !== undefined && { plugin: f.plugin }),
      });
    }
  }
  return { skills, warnings };
}

/** The `effort` declaration of `model`, or null (or when the model cannot be resolved). */
async function effortDecl(
  registry: Pick<ProviderRegistry, "resolve">,
  orgId: string,
  model: ModelRef,
): Promise<ModelParameter | null> {
  try {
    const { info } = await registry.resolve(orgId, model);
    return info.parameters.find((p) => p.standard === "effort") ?? null;
  } catch {
    return null;
  }
}

/** Model, params and fallback of a sub-agent (spec §5.4). */
async function resolveTier(
  d: EffectiveDefinitionDeps,
  orgId: string,
  parent: AgentDefinition,
  tier: AgentTemplateTier,
): Promise<{
  model: ModelRef;
  modelParams: AgentDefinition["modelParams"];
  fallback: ModelRef | null;
  fallbackParams: AgentDefinition["fallbackParams"];
  tierFallback: boolean;
}> {
  const inherit = {
    model: parent.model,
    modelParams: parent.modelParams,
    fallback: parent.fallback,
    fallbackParams: parent.fallbackParams,
  };
  if (tier === "inherit") return { ...inherit, tierFallback: false };
  try {
    const target = await d.purposes.resolve(orgId, `subagent_${tier}`);
    return {
      model: target.model,
      modelParams: target.params,
      fallback: null,
      fallbackParams: {},
      tierFallback: false,
    };
  } catch (e) {
    if (e instanceof ApiError && e.code === "model.unconfigured") {
      return { ...inherit, tierFallback: true };
    }
    throw e;
  }
}

/** An org agent's version and definition as checked by its gates. */
export interface CheckedOrgAgent {
  version: number;
  definition: AgentDefinition;
}

/** `"{parent name} › {agent type}"`, within the 80-character name limit. */
const childName = (parent: string, type: string) => `${parent} › ${type}`.slice(0, 80);

/** Where a new child sits (agent map spec §6): its depth below the root and the tree's limit. */
export interface ChildDepth {
  /** The child's depth: 1 for a child of a root conversation. */
  childDepth: number;
  /** `subagents.maxDepth` for the organization; a child at it never gets `Agent`. */
  maxDepth: number;
}

const atMaxDepth = (a: ChildDepth) => a.childDepth >= a.maxDepth;

function orgAgentDefinition(
  d: EffectiveDefinitionDeps,
  a: ChildDepth & { parent: AgentDefinition; entry: RosterEntry; orgAgent?: CheckedOrgAgent },
): EffectiveDefinition & { model: ModelRef; tierFallback: boolean } {
  // the version the gates checked (checkOrgAgent), never read again here: a version saved in
  // between could be one the gates never saw (batch 3 review M1)
  if (a.orgAgent === undefined) {
    throw new Error(`org agent ${a.entry.type} dispatched without its checked version`);
  }
  const agentId = a.entry.agentId ?? "";
  const own = a.orgAgent.definition;
  // prompt files are authoring data: the child's model sees only `instructions` (their join), and
  // `subagent_started.definition` keeps its shape (spec 2026-11-04 §3.3); its own `subagents`
  // block stays: it is the roster the child dispatches from (agent map spec §4.1); pending
  // connectors are authoring data too (ruling P4-6)
  // `skills.writePolicy` never reaches a child: it governs registration on the agent itself
  const { skills: _skills, instructionFiles: _files, pendingConnectors: _pending, ...rest } = own;
  const { subagentTools: _filter, ...ownRest } = rest;
  const definition: AgentDefinition = {
    ...ownRest,
    // its own tools, not intersected with the parent's; only the child-removed ones go
    disabledTools: own.disabledTools ?? [],
    subagentTools: childFilter(atMaxDepth(a), null),
    // its policies, then the parent's on top, stricter wins (keys outside its tools are inert)
    toolPolicies: stricterPolicies(own.toolPolicies ?? {}, a.parent.toolPolicies ?? {}),
    // its own skills: what it turns off (skills default-on spec §6.1)
    disabledSkills: own.disabledSkills ?? [],
  };
  return {
    definition,
    template: { source: "agent", id: agentId, version: a.orgAgent.version },
    maxSteps: d.config.get().runtime.maxSteps,
    skills: [],
    warnings: [],
    model: own.model,
    tierFallback: false,
  };
}

async function resolveTemplateSource(
  d: EffectiveDefinitionDeps,
  orgId: string,
  parent: AgentDefinition,
  entry: RosterEntry,
): Promise<{ template: TemplateLike | null; ref: EffectiveDefinition["template"] }> {
  if (entry.source === "inline") {
    const template = parent.subagents?.inline?.find((t) => t.name === entry.type) ?? null;
    if (!template) throw new SubagentTypeGoneError(entry.type);
    return { template, ref: { source: "inline" } };
  }
  if (entry.source === "plugin") {
    const id = entry.templateId ?? "";
    const row = (await loadTemplates(d.db, orgId, [id])).get(id);
    if (!row) throw new SubagentTypeGoneError(entry.type);
    return {
      template: row.template,
      ref: {
        source: "plugin",
        id: row.id,
        version: row.version,
        ...(row.plugin ? { plugin: row.plugin } : {}),
        ...(row.platformTemplateId !== undefined && { platformTemplateId: row.platformTemplateId }),
      },
    };
  }
  return { template: null, ref: { source: entry.source } };
}

async function applyTemplateEffort(
  registry: Pick<ProviderRegistry, "resolve">,
  orgId: string,
  model: ModelRef,
  modelParams: AgentDefinition["modelParams"],
  effort: TemplateLike["effort"],
): Promise<AgentDefinition["modelParams"]> {
  if (effort === undefined) return modelParams;
  const decl = await effortDecl(registry, orgId, model);
  if (!decl) return modelParams;
  const v = sanitizeParams([decl], { [decl.key]: effort }).value[decl.key];
  return v !== undefined ? { ...modelParams, [decl.key]: v } : modelParams;
}

/**
 * The effective definition of a sub-agent at its first dispatch (spec §5.3–§5.5):
 * - `general` / `inline` / `plugin`: the parent's definition narrowed by the template (tools by
 *   resolved key, `disallowedTools`, {@link CHILD_REMOVED_TOOLS}; policies stricter-wins; skills
 *   by its `disallowedSkills`), the template's instructions, its `skills` the child has (written
 *   as skill invocations at dispatch; general has none), `maxSteps` = the tighter of the template's and `runtime.maxSteps` (0 = no limit), and the model tier
 *   `tier` (the call's) → the template's → `inherit`; an unmapped tier runs on the parent's model
 *   (`tierFallback`); a template `effort` is set when the resolved model declares it;
 * - `agent`: the org agent's version that passed the gates (`orgAgent`, from {@link checkOrgAgent}),
 *   its own tools minus the child-removed ones, its policies with the parent's on top (stricter
 *   wins), its skills, model and `subagents` block; `tier` ignored.
 * Nesting (agent map spec §4.1): `Agent` stays unless the child is at `maxDepth`; the frozen
 * definition keeps a `subagents` block, the roster the child dispatches from: an org agent's own,
 * otherwise the parent definition's (a general-purpose, inline or plugin child inherits it).
 */
export async function effectiveDefinition(
  d: EffectiveDefinitionDeps,
  a: ChildDepth & {
    orgId: string;
    parent: AgentDefinition;
    parentAgentId: string;
    entry: RosterEntry;
    tier?: AgentTemplateTier;
    /** `source: "agent"`: the version and definition {@link checkOrgAgent} returned. */
    orgAgent?: CheckedOrgAgent;
  },
): Promise<EffectiveDefinition & { model: ModelRef; tierFallback: boolean }> {
  if (a.entry.source === "agent") return orgAgentDefinition(d, a);
  const runtimeMax = d.config.get().runtime.maxSteps;
  const { parent, entry } = a;

  const { template, ref } = await resolveTemplateSource(d, a.orgId, parent, entry);

  const toolPolicies = stricterPolicies(parent.toolPolicies ?? {}, template?.toolPolicies ?? {});
  // skills default-on (spec §6.1): the parent's catalog, narrowed by the template's
  // `disallowedSkills`; the template's `skills` are written as invocations, never pinned
  const narrowing = await disallowedSkillRefs(d.db, a.orgId, template?.disallowedSkills);
  const disabledSkills =
    narrowing.length === 0
      ? (parent.disabledSkills ?? [])
      : canonicalDisabledSkills([...(parent.disabledSkills ?? []), ...narrowing]);
  const { skills, warnings } = await skillsToLoad(
    d.db,
    { orgId: a.orgId, agentId: a.parentAgentId, disabledSkills },
    template?.skills ?? [],
    entry.source === "inline",
  );
  const tier = a.tier ?? template?.model ?? "inherit";
  const m = await resolveTier(d, a.orgId, parent, tier);
  const modelParams = await applyTemplateEffort(
    d.registry,
    a.orgId,
    m.model,
    m.modelParams,
    template?.effort,
  );
  const definition: AgentDefinition = {
    name: childName(parent.name, entry.type),
    avatarUrl: parent.avatarUrl,
    instructions: template?.instructions ?? parent.instructions,
    model: m.model,
    fallback: m.fallback,
    modelParams,
    fallbackParams: m.fallbackParams,
    disabledTools: parent.disabledTools ?? [],
    subagentTools: childFilter(atMaxDepth(a), template, parent.subagentTools),
    toolPolicies,
    disabledSkills,
    ...(parent.subagents !== undefined && { subagents: parent.subagents }),
    // attribution (spec 2026-11-14-agent-attribution): a general-purpose or inline child follows
    // the parent agent's setting; a plugin template uses the platform defaults for now
    ...(entry.source !== "plugin" && parent.attribution !== undefined
      ? { attribution: parent.attribution }
      : {}),
  };
  return {
    definition,
    template: ref,
    // the tighter of the template's and the deployment's, 0 = no limit (`runtime.maxSteps` 0)
    maxSteps: tightestLimit(template?.maxSteps, runtimeMax) ?? 0,
    skills,
    warnings,
    model: m.model,
    tierFallback: m.tierFallback,
  };
}

/**
 * What a follow-up (`resume`) may still use (final review I1, spec §5.3): the frozen definition's
 * turned-off tools and skills together with the current version's (it can lose tools and skills,
 * never gain them). Recorded on the follow-up's task message (`user_message.dispatch.narrowed`), so
 * the run and its replay read it from the log.
 */
export interface FollowUpNarrowing {
  disabledTools: DisabledToolRef[];
  disabledSkills: DisabledSkillRef[];
}

/**
 * The narrowing of a follow-up (final review I1): `frozen` (the child's `subagent_started`
 * definition) against `current`, the definition a fresh dispatch would read now: the dispatching
 * parent run's version for `general` / inline / plugin children, the dispatched org agent's
 * current version for an org agent child (whose tools are its own at dispatch too, §5.5). Its
 * `disabledTools` and `disabledSkills` are both lists together.
 */
export function narrowFollowUp(
  frozen: Pick<AgentDefinition, "disabledTools" | "disabledSkills">,
  current: Pick<AgentDefinition, "disabledTools" | "disabledSkills">,
): FollowUpNarrowing {
  return {
    disabledTools: canonicalDisabledTools([
      ...(frozen.disabledTools ?? []),
      ...(current.disabledTools ?? []),
    ]),
    disabledSkills: canonicalDisabledSkills([
      ...(frozen.disabledSkills ?? []),
      ...(current.disabledSkills ?? []),
    ]),
  };
}

/** The definition a child run uses: the frozen one with its trigger's follow-up narrowing. */
export function childRunDefinition(
  frozen: AgentDefinition,
  narrowed: FollowUpNarrowing | undefined,
): AgentDefinition {
  if (narrowed === undefined) return frozen;
  return {
    ...frozen,
    disabledTools: narrowed.disabledTools,
    disabledSkills: narrowed.disabledSkills,
  };
}
