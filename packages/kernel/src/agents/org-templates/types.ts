import type { AgentTemplate } from "@capybara-hq/plugin-sdk";
import type { Owner } from "../../catalog/ownership.js";
import type { AgentTemplateView } from "../templates/types.js";

/** A template with its definition, as `GET orgs/:orgId/agent-templates/:id` answers. */
export interface AgentTemplateDetail extends AgentTemplateView {
  /** The current definition (the served version). */
  definition: AgentTemplate;
  /** Who owns it: the platform, or the org that created it (P3-14's shape). */
  owner: Owner;
  /**
   * The org's own template (an org template, promoted or not; rulings P3-6, P4-12): its admins
   * edit, delete and set shareable on it. Always false for a plugin's template.
   */
  owned: boolean;
  /** Whether the template is shareable (only meaningful when `owned`). */
  shareable: boolean;
  /** Shared already: the platform row it was promoted to on share (ruling P3-3). */
  promoted: boolean;
  /**
   * In the org's usable set (agents can be created from it here). False only when the owner reads
   * its own template while it is not usable in its org (a promoted one switched off there).
   */
  usable: boolean;
}

/**
 * What "save as template" left out (ruling P4-10), listed to the person: `kind` names the part of
 * the agent, `name` the item (roster name, skill or connector name), `id` its id when it has one,
 * and `reason`:
 * - `org_agent`: an allowlisted org agent in the roster (an agent, not a template);
 * - `unavailable`: a skill, sub-agent template or connector the org can no longer use;
 * - `agent_skill`: one of the agent's own skills (not in the org library, so no other agent could
 *   resolve it);
 * - `no_endpoint`: a hand-configured connector without a URL to record (an inline OpenAPI document);
 * - `unsupported_protocol`: a hand-configured connector of a kind other than MCP or OpenAPI;
 * - `limit`: past a template limit (connectors 16, sub-agent types and inline 16, tools 200, a
 *   connector entry's tools and policy keys 200 together: kind `tool_policy`, `name` the tool,
 *   `id` the connector);
 * - `connector_tool`: a policy on a tool of a connector the template does not carry (kind
 *   `tool_policy`, `name` its key; carried connectors take their policies in `policies`), or a
 *   connector tool key in an inline sub-agent's allowlist (kind `subagent_inline`,
 *   `field: "tools"`, `name` the sub-agent): connector keys embed this org's connector slug;
 * - `unsupported_field`: a field of an inline sub-agent a template's inline entry cannot hold
 *   (kind `subagent_inline`, `field`: `disallowedTools`, `toolPolicies`, `effort` or `maxSteps`);
 * - `model_param`: a model parameter other than a valid `effort` (kind `model_param`, `name` its
 *   key): a template records only the effort (P4-10);
 * - `fallback`: the fallback model and its parameters (kind `fallback_model`, `name`
 *   `provider/model`): a template has no fallback;
 * - `empty_text`: whitespace-only text a template requires (kind `subagent_inline` with `field`
 *   `description` or `instructions`: the sub-agent is left out; kind `quick_action`, `name` its
 *   title: the quick action is left out).
 * An inline sub-agent's skills that are the agent's own (`agent_skill`), gone (`unavailable`) or
 * past the 3 a template holds (`limit`) are listed as kind `skill`.
 */
export interface SaveAsOmission {
  kind:
    | "subagent_agent"
    | "subagent_template"
    | "subagent_inline"
    | "skill"
    | "connector"
    | "tool"
    | "tool_policy"
    | "model_param"
    | "fallback_model"
    | "quick_action";
  name: string;
  id?: string;
  /** The field of an inline sub-agent left out (`connector_tool`, `unsupported_field`). */
  field?: string;
  reason:
    | "org_agent"
    | "unavailable"
    | "agent_skill"
    | "no_endpoint"
    | "unsupported_protocol"
    | "limit"
    | "connector_tool"
    | "unsupported_field"
    | "model_param"
    | "fallback"
    | "empty_text";
}

/**
 * Roster names no template may take (ruling T4-R15): `general-purpose`, always the roster's first
 * entry. Claude Code's other built-in types (`Explore`, `Plan`) are capitalized, which the
 * template name rule already refuses.
 */
export const RESERVED_TEMPLATE_NAMES: ReadonlySet<string> = new Set(["general-purpose"]);
