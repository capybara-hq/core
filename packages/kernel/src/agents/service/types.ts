import type { AgentVisibility } from "../agent-lookup.js";
import type { AgentDefinition, DisabledSkillRef } from "../definition.js";
import type { AgentDefinitionInput } from "../instruction-files.js";
import type { AgentAvatar, ProfileInput } from "../profile.js";

export interface AgentVersion {
  version: number;
  definition: AgentDefinition;
  createdBy: string | null;
  createdAt: Date;
}

export type AgentVersionSummary = Omit<AgentVersion, "definition">;

/** Non-blocking create/update warning: `fallback_same_provider` = fallback uses main's provider (spec 4.5). */
export type AgentWarning = "fallback_same_provider";

/** Where an agent created from a template came from (ruling P4-8; set once, never versioned). */
export interface TemplateProvenance {
  id: string;
  version: number;
  name: string;
}

/** Why a `subagents` block is refused (`agent.subagents_invalid` details). */
export type SubagentsProblem =
  | "not_found"
  | "invalid_name"
  | "duplicate"
  | "tool_not_selected"
  | "skill_not_available"
  | "agent_not_available"
  | "self"
  | "too_many";

/** Input payload for creating an agent (direct or from a template). */
export interface CreateAgentRequest {
  definition: AgentDefinitionInput;
  visibility: AgentVisibility;
  memberIds?: string[];
  profile?: ProfileInput;
}

/** Prepared input passed into the transactional agent-creation step. */
export interface CreateAgentInInput {
  definition: AgentDefinition;
  visibility: AgentVisibility;
  memberIds?: string[];
  profile?: ProfileInput;
  /** The stored avatar (`resolveAvatarInput` / `randomAvatar`). */
  avatar: AgentAvatar;
  /** `disabledSkills` as given (before canonical form): error paths name the caller's index. */
  givenDisabledSkills?: readonly DisabledSkillRef[];
}

/** Patch payload for updating an agent. */
export interface UpdateAgentRequest {
  definition?: AgentDefinitionInput | undefined;
  visibility?: AgentVisibility | undefined;
  memberIds?: string[] | undefined;
  /**
   * When given and not equal to the current version -> `agent.version_conflict` (409), checked
   * under the lock. Only compares the definition version: changing only visibility or memberIds
   * does not create a new version, so concurrent visibility-only edits are overwritten.
   */
  expectedVersion?: number | undefined;
}

/** Row columns locked by `lockAgentRow`. */
export interface LockedAgentRow {
  owner_account_id: string;
  needs_reassignment: boolean;
  visibility: AgentVisibility;
  current_version: number;
}

/** Row summary returned by `lockForWrite`. */
export interface WriteLockedAgent {
  visibility: AgentVisibility;
  current_version: number;
}

/** Locked org and agent ownership summary returned by `lockForPlatform`. */
export interface PlatformLockedAgent {
  orgId: string;
  agent: { owner_account_id: string; needs_reassignment: boolean };
}
