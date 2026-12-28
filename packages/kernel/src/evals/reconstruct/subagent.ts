import {
  type AgentDefinition,
  builtinDisabled,
  canonicalDisabledSkills,
  canonicalDisabledTools,
  normalizeStoredDefinition,
} from "../../agents/definition.js";
import type { ConversationEvent } from "../../conversations/events.js";
import { CHILD_REMOVED_TOOLS } from "../../runtime/subagents/definition.js";
import { AGENT_TOOL } from "../../tools/builtin-names.js";
import { canonicalJson } from "../canonical-json.js";
import { type CaseSnapshot, toEvents } from "../snapshot.js";
import type { SubagentStarted, SubagentTemplateRef } from "./types.js";

/** The `subagent_started` of a sub-agent's (child) log, or undefined for any other conversation. */
export function subagentStartedOf(
  events: readonly ConversationEvent[],
): SubagentStarted | undefined {
  const e = events.find((x) => x.type === "subagent_started");
  return e?.type === "subagent_started" ? e.payload : undefined;
}

export const sameTemplate = (logged: SubagentStarted["template"], t: SubagentTemplateRef) =>
  logged.source !== "plugin" ||
  (logged.id === t.id &&
    logged.version === t.version &&
    (logged.platformTemplateId ?? null) === (t.platformTemplateId ?? null));

/** A definition's turned-off skills, as compared (canonical form). */
const skillsOf = (d: AgentDefinition): string =>
  canonicalJson(canonicalDisabledSkills(d.disabledSkills ?? []));

/**
 * A sub-agent's tools without template narrowing (general and org agents), as compared: its
 * turned-off tools (tools default-on spec §4) and its key filter's allowlist and `deny` keys,
 * `CHILD_REMOVED_TOOLS` left out. `Agent` depends on the child's depth, not on the
 * definition (agent map spec §4.1): a `deny` of it never counts, and a turned-off `Agent` counts
 * only when the logged child had it (`keepAgent`), so a child logged without it (at the depth
 * limit, or before nesting) compares equal to a candidate that offers it.
 */
const childToolsOf = (d: AgentDefinition, keepAgent: boolean): string =>
  canonicalJson({
    disabled: canonicalDisabledTools(
      (d.disabledTools ?? []).filter(
        (r) => keepAgent || r.kind !== "builtin" || r.name !== AGENT_TOOL,
      ),
    ),
    allow: d.subagentTools?.allow ?? null,
    deny: (d.subagentTools?.deny ?? []).filter(
      (k) => !(CHILD_REMOVED_TOOLS as readonly string[]).includes(k) && k !== AGENT_TOOL,
    ),
  });

/** Does the child have `Agent` by its definition (not turned off, not removed by its filter)? */
const hasAgent = (d: AgentDefinition): boolean =>
  !builtinDisabled(d.disabledTools, AGENT_TOOL) &&
  !(d.subagentTools?.deny ?? []).includes(AGENT_TOOL) &&
  (d.subagentTools?.allow === undefined || d.subagentTools.allow.includes(AGENT_TOOL));

function isListedInParent(d: AgentDefinition, started: SubagentStarted): boolean {
  if (started.template.source === "general") return d.subagents?.general !== false;
  if (started.template.source === "inline") {
    return (d.subagents?.inline ?? []).some((x) => x.name === started.agentType);
  }
  return (d.subagents?.templates ?? []).includes(started.template.id ?? "");
}

/**
 * The parent's selection a template child depends on: its turned-off tools and skills (every
 * `general`, `inline` and `plugin` child starts from them) and its roster entry.
 */
const parentSide = (d: AgentDefinition, started: SubagentStarted): string =>
  canonicalJson({
    disabledTools: canonicalDisabledTools(d.disabledTools ?? []),
    disabledSkills: canonicalDisabledSkills(d.disabledSkills ?? []),
    listed: isListedInParent(d, started),
  });

/**
 * Does a candidate change what a sub-agent (child) case would run (`subagent_changed`, spec
 * §15.1)? Pure, from the snapshot alone, comparing the model-visible parts of the effective
 * definition (instructions, turned-off skills, tools) with the logged one (`logged`, from its
 * `subagent_started`).
 * - the same agent version (`sameVersion`): the candidate is the logged definition with
 *   overrides (instructions, model, params), compared field by field;
 * - another version of the case's agent: for an org agent child (`source: "agent"`) that agent's
 *   version, as dispatch would use it (its own tools minus the child-removed ones); otherwise the
 *   parent's version: `general` takes its instructions and tools (its skills follow the parent's,
 *   `parentSide`), `inline` its template of the same name and the parent's turned-off tools and
 *   skills (`parentSide`; the template gone = changed), and a `plugin` template does not depend on the
 *   parent version (its own version is `ReconstructOptions.subagentTemplate`). Template
 *   narrowing that needs the database (inline and plugin tool allowlists, a plugin template's
 *   `disallowedSkills` and skill names) is not recomputed: those compare instructions only.
 * Models and params are not part of it: they are candidate axes of their own. Neither is the
 * candidate's `subagents` block as the child's own roster (allowlist, templates, limits; only a
 * template child's entry in its parent's roster counts, `parentSide`) nor whether it offers `Agent`:
 * whether a child has `Agent` follows its depth (`keepAgent` comes only from the logged child), and
 * what a nesting child dispatches is recorded as its `Agent` results, which replay reuses (agent
 * map spec §4.1, §8). A roster-only candidate therefore reports no `subagent_changed`.
 */
export function subagentChanged(
  started: SubagentStarted,
  logged: AgentDefinition,
  candidate: AgentDefinition,
  sameVersion: boolean,
  /** The parent's definition at the case's version (the snapshot's), for template children. */
  original?: AgentDefinition,
): boolean {
  const keepAgent = hasAgent(logged);
  const childTools = (d: AgentDefinition) => childToolsOf(d, keepAgent);
  const differs = (instructions: string, skills: string | null, tools: string | null): boolean =>
    instructions !== logged.instructions ||
    (skills !== null && skills !== skillsOf(logged)) ||
    (tools !== null && tools !== childTools(logged));
  if (sameVersion) {
    return differs(candidate.instructions, skillsOf(candidate), childTools(candidate));
  }
  switch (started.template.source) {
    case "agent":
      return differs(candidate.instructions, skillsOf(candidate), childTools(candidate));
    case "general":
      return (
        differs(candidate.instructions, null, childTools(candidate)) ||
        (original !== undefined && parentSide(original, started) !== parentSide(candidate, started))
      );
    case "inline": {
      const t = candidate.subagents?.inline?.find((x) => x.name === started.agentType);
      if (!t) return true;
      // The parent's turned-off tools and skills reach the child as they do a general one
      if (
        original !== undefined &&
        parentSide(original, started) !== parentSide(candidate, started)
      ) {
        return true;
      }
      // Conservative: any difference of the template between the two versions counts
      const o = original?.subagents?.inline?.find((x) => x.name === started.agentType);
      if (o !== undefined) return canonicalJson(o) !== canonicalJson(t);
      return differs(t.instructions ?? candidate.instructions, null, null);
    }
    case "plugin":
      return (
        original !== undefined && parentSide(original, started) !== parentSide(candidate, started)
      );
  }
}

/**
 * `subagent_changed` for a whole child case (full-run replay): the candidate (`definition` at
 * `agentVersion`, plus a plugin template's current version) against the case's logged sub-agent.
 * False for any other case and for an unchanged candidate.
 */
export function subagentCaseChanged(
  s: CaseSnapshot,
  c: {
    changed: boolean;
    definition: AgentDefinition;
    agentVersion: number;
    subagentTemplate?: SubagentTemplateRef;
    subagentVersion?: AgentDefinition;
  },
): boolean {
  const started = subagentStartedOf(toEvents(s));
  if (started === undefined || !c.changed) return false;
  if (c.subagentTemplate !== undefined && !sameTemplate(started.template, c.subagentTemplate)) {
    return true;
  }
  const logged = normalizeStoredDefinition(s.subagent?.definition ?? started.definition);
  const sameVersion = c.agentVersion === s.agentVersion;
  const candidate = sameVersion ? c.definition : (c.subagentVersion ?? c.definition);
  // An instructions override reaches every child, whatever the version (batch 14 m5): the
  // rendered definition is the logged one with the candidate's instructions
  if (!sameVersion && c.definition.instructions !== logged.instructions) return true;
  const original = s.definitions[String(s.agentVersion)];
  return subagentChanged(
    started,
    logged,
    candidate,
    sameVersion,
    original && normalizeStoredDefinition(original),
  );
}
