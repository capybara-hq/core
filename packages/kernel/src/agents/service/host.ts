import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { EvalBudget } from "../../evals/budget.js";
import type { LifecycleHooks } from "../../extensions/lifecycle-hooks.js";
import type { WriteActor } from "../../identity/write-actor.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { ProviderRegistry } from "../../runtime/providers.js";
import type { SkillChangesService } from "../../skills/changes.service.js";
import type { CancelledDrafts } from "../../skills/conversation-catalog.js";
import type { ThemesService } from "../../themes/themes.service.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { AgentLookup, AgentView } from "../agent-lookup.js";
import type { PendingConnectorRequests } from "../pending-connector-requests.js";
import type { AgentAvatar, AvatarInput } from "../profile.js";
import type {
  CreateAgentInInput,
  LockedAgentRow,
  PlatformLockedAgent,
  TemplateProvenance,
  UpdateAgentRequest,
  WriteLockedAgent,
} from "./types.js";

/**
 * Live adapter exposing `AgentsService` dependencies and cross-module methods to submodules.
 * The `db` getter resolves dynamically against the active transaction context, and cross-method
 * calls route through `this` on the service instance so `@Transactional` boundaries and `vi.spyOn`
 * test seams stay intact.
 */
export interface AgentsHost {
  readonly db: KernelSchemaDb;
  readonly lookup: AgentLookup;
  readonly tools: Pick<ToolRegistry, "checkDisabled">;
  readonly skillChanges: Pick<SkillChangesService, "cancelPendingForAgent" | "finishCancel">;
  readonly orgLock: Pick<OrgLock, "lockAndAuthorize" | "tryLock">;
  readonly providers: Pick<ProviderRegistry, "resolve">;
  readonly evalBudget: Pick<EvalBudget, "cancelRuns">;
  readonly setupRequests: Pick<PendingConnectorRequests, "settleIn" | "retargetIn">;
  readonly lifecycle: Pick<LifecycleHooks, "recordIn">;
  readonly themes: Pick<ThemesService, "avatarPresets">;

  resolveAvatarInput(orgId: string, input: AvatarInput): Promise<NonNullable<AgentAvatar>>;
  randomAvatar(orgId: string): Promise<AgentAvatar>;
  createIn(
    orgId: string,
    actorAccountId: string,
    input: CreateAgentInInput,
    toolKeys: Set<string>,
    template: TemplateProvenance | null,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<{ agent: AgentView; role: OrgRole }>;
  lockForWrite(orgId: string, agentId: string, actorAccountId: string): Promise<WriteLockedAgent>;
  lockAgentRow(orgId: string, agentId: string): Promise<LockedAgentRow>;
  lockForPlatform(agentId: string): Promise<PlatformLockedAgent>;
  updateIn(
    orgId: string,
    agentId: string,
    actorAccountId: string,
    patch: UpdateAgentRequest,
    toolKeys: Set<string> | null,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<AgentView>;
  softDeleteIn(
    orgId: string,
    agentId: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<CancelledDrafts>;
  softDeleteAsPlatformIn(
    agentId: string,
    actor: WriteActor,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<{ orgId: string; cancelled: CancelledDrafts }>;
  softDeleteLocked(
    orgId: string,
    agentId: string,
    actor: WriteActor,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<CancelledDrafts>;
  reassignOwnerLocked(
    orgId: string,
    agentId: string,
    agent: { owner_account_id: string; needs_reassignment: boolean },
    newOwnerId: string,
    actor: WriteActor,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<AgentView>;
  withTemplateLinks<T extends AgentView>(orgId: string, views: T[]): Promise<T[]>;
  listVisible(orgId: string, viewerAccountId: string | null): Promise<AgentView[]>;
}
