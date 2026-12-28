import type { AttachmentsService } from "../../conversations/attachments.service.js";
import type { EventLog } from "../../conversations/event-log.js";
import { ApiError } from "../../errors.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { KernelLogger } from "../../log.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { StorageService } from "../../storage/storage.service.js";
import type { ConversationCatalogDeps } from "../conversation-catalog.js";
import type { SkillsService } from "../skills.service.js";

/**
 * The cap on an agent's own skills (`scope = agent`). Far below the catalog snapshot's cap
 * (`SKILLS_CATALOG_MAX`), so normal use never truncates the catalog. Requests never add agent
 * skills (a share moves an existing one out, a version proposal targets an org skill), so they
 * do not count.
 */
export const AGENT_SKILLS_MAX = 50;

/** Who registers or deletes an agent's skill, and from where. */
export interface AgentSkillActor {
  orgId: string;
  agentId: string;
  /** The person acting (the run's trigger account for an agent). */
  accountId: string;
  /** The conversation that gets a catalog snapshot with the new version (agent registrations). */
  conversationId?: string;
  runId?: string | null;
  actorTokenId?: string;
  /** Merged into the audit detail (e.g. `viaAgent(...)`). */
  auditDetail?: Record<string, unknown>;
}

/** The result of {@link AgentSkillsService.register}. */
export type RegisterOutcome =
  | {
      kind: "version";
      skillId: string;
      name: string;
      version: number;
      created: boolean;
      /** The version is manual-only: not in the model's catalog. */
      manualOnly: boolean;
    }
  | {
      /** A version proposal on a shared org skill the actor maintains, for an org admin to decide. */
      kind: "proposed";
      requestId: string;
      skillId: string;
      name: string;
      version: number;
      manualOnly: boolean;
    };

/** The result of {@link AgentSkillsService.share}. */
export type ShareOutcome =
  | { kind: "shared"; skillId: string }
  | { kind: "requested"; requestId: string };

/** Shared dependencies passed from `AgentSkillsService` to its submodules. */
export interface AgentSkillsDeps {
  readonly db: KernelDb;
  readonly storage: StorageService;
  readonly eventLog: EventLog;
  readonly log: KernelLogger;
  readonly skills: SkillsService;
  readonly attachments: AttachmentsService;
  readonly orgLock: OrgLock;
  readonly hints: HintPublisher;
  readonly catalogDeps: ConversationCatalogDeps;
}

export const agentNotFound = () => new ApiError("agent.not_found", "Agent not found");
export const notOwner = () =>
  new ApiError("forbidden", "Only the agent's owner can change its skills.");
export const skillNotFound = () => new ApiError("skill.not_found", "Skill not found");
