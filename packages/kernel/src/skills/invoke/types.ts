import { escapeSkillInvocationTags, SKILL_INVOCATION_LIMITS } from "@capybara-hq/plugin-sdk";
import { type AgentDefinition, builtinDisabled } from "../../agents/definition.js";
import type { EventPayload } from "../../conversations/events.js";
import { ApiError } from "../../errors.js";
import type { ResolvedSkill } from "../catalog.js";

/**
 * Where a `/` menu entry comes from (project root spec §4.6; the palette groups by it): the agent's
 * own skill, a plugin's, the org library or the platform (`platform`), or the conversation's
 * project.
 */
export type InvocableSource = "platform" | "plugin" | "agent" | "project";

/** One skill of the `/` menu (`GET …/agents/:agentId/invocable-skills`). */
export interface InvocableSkill {
  /** A project skill's is its callable name, `project:<name>` (it has no row). */
  id: string;
  /** The bare name; a project skill's callable name `project:<name>`. */
  name: string;
  source: InvocableSource;
  /** The plugin (catalog item) it came from. */
  plugin?: string;
  description: string;
  version: number;
  argumentHint?: string;
  arguments?: string[];
  /** Manual-only: not in the model's catalog. */
  manual: boolean;
  /** Runs as a sub-agent when a person invokes it. */
  fork: boolean;
}

/** The `skill` field of a `user_message`. */
export type InvocationRecord = NonNullable<EventPayload<"user_message">["skill"]>;

/** The result of {@link SkillInvoker.prepare}. */
export interface RenderedInvocation {
  /** The model-visible text of the person's message (`content[0]`). */
  text: string;
  skill: InvocationRecord;
  /**
   * Fork only: the rendered skill without the lead sentence (the sub-agent's task). Checks the
   * size at send time; the dispatch renders it again from the record ({@link SkillInvoker.renderTask}).
   */
  task?: string;
  /** Fork only: the requested sub-agent type did not resolve (recorded at dispatch, §6.2). */
  warning?: string;
}

/** A conversation's project binding: the device and the project's name and root. */
export interface ProjectBinding {
  deviceId: string;
  name: string;
  path: string;
}

/** A leading `/<name>` or `/<plugin>:<name>`, then whitespace or the end (spec §3.2). */
const SLASH_COMMAND_RE = /^\/([a-z0-9-]+(?::[a-z0-9-]+)?)(?:\s|$)/;

/** `/name args` at the very start of a message, or null (`/etc/hosts`, ` /x`, `/Upper`). */
export const parseSlashCommand = (text: string): { name: string; args: string } | null => {
  const m = SLASH_COMMAND_RE.exec(text);
  if (!m) return null;
  return { name: m[1] as string, args: text.slice(m[0].length).trim() };
};

/** A Claude Code style qualified name `<plugin>:<skill>`. */
const QUALIFIED_RE = /^([a-z0-9][a-z0-9-]{0,63}):(.+)$/;

/** The effective skill `name` names: exactly, or `<plugin>:<name>` for a plugin's skill. */
export function findSkill(all: readonly ResolvedSkill[], name: string): ResolvedSkill | undefined {
  const exact = all.find((r) => r.skill.name === name);
  if (exact) return exact;
  const m = QUALIFIED_RE.exec(name);
  if (!m) return undefined;
  return all.find((r) => r.skill.name === m[2] && r.skill.plugin === m[1]);
}

/** Why a person cannot invoke a skill (`skill.not_invocable` details). */
export type NotInvocableReason = "not_found" | "not_user_invocable";

export const notInvocable = (reason: NotInvocableReason, name: string) =>
  new ApiError(
    "skill.not_invocable",
    reason === "not_found"
      ? `Skill "${name}" is not one of this agent's skills`
      : `Skill "${name}" cannot be invoked by a person`,
    [{ reason }],
  );

/** Why a listed project skill cannot be used now (`skill.project_unavailable` details). */
export type ProjectUnavailableReason =
  | "gone"
  | "outside_mode"
  | "unreadable"
  | "unparsable"
  | "unsupported"
  | "removed"
  | "skill_tool_off";

/** A project skill the project lists but cannot be used now: the person is told why. */
export const projectUnavailable = (reason: ProjectUnavailableReason, message: string) =>
  new ApiError("skill.project_unavailable", message, [{ reason }]);

/** Where an effective skill comes from, for the `/` menu ({@link InvocableSource}). */
export const invocableSource = (r: {
  scope: ResolvedSkill["scope"];
  skill: { plugin?: string | undefined };
}): InvocableSource => {
  if (r.scope === "agent") return "agent";
  return r.skill.plugin !== undefined ? "plugin" : "platform";
};

/** The model-visible text of a fork invocation in the parent's log (spec §6.3, frozen). */
export const forkLeadText = (name: string, agentType: string, args: string): string =>
  escapeSkillInvocationTags(
    `The user ran the skill "${name}" in a sub-agent (${agentType}) with /${name}${args === "" ? "" : ` ${args}`}. The sub-agent gets the skill's instructions as its task; its report follows. Do not do the task yourself.`,
  );

/** The warning recorded when a forked skill's `agent` does not resolve (spec §6.2). */
export const forkAgentUnknownText = (name: string, agent: string): string =>
  `Skill "${name}" asked for sub-agent type "${agent}", which this agent does not have; it ran as general-purpose.`;

/**
 * Does the definition leave builtin `name` on (tools default-on spec §4): not turned off and not
 * removed by a sub-agent's key filter. Whether it can run now (a sandbox) is not checked.
 */
export const hasBuiltin = (
  agent: Pick<AgentDefinition, "disabledTools" | "subagentTools">,
  name: string,
): boolean =>
  !builtinDisabled(agent.disabledTools, name) &&
  !(agent.subagentTools?.deny ?? []).includes(name) &&
  (agent.subagentTools?.allow === undefined || agent.subagentTools.allow.includes(name));

/** The skill's own body over the rendered limit: a 400 on `skill` naming the skill. */
export function tooLarge(name: string, render: () => string): void {
  try {
    render();
  } catch (e) {
    if (e instanceof RangeError) {
      throw new ApiError("validation_failed", "Request validation failed", [
        {
          path: "skill",
          message: `the skill "${name}" is too large to invoke (its rendered text must be at most ${SKILL_INVOCATION_LIMITS.renderedMaxChars} characters)`,
        },
      ]);
    }
    throw e;
  }
}

/** Runs an SDK render; its `RangeError` (a size limit) becomes a 400 on `text`. */
export function rendered(render: () => string): string {
  try {
    return render();
  } catch (e) {
    if (e instanceof RangeError) {
      throw new ApiError("validation_failed", "Request validation failed", [
        { path: "text", message: `${e.message}; shorten the arguments` },
      ]);
    }
    throw e;
  }
}
