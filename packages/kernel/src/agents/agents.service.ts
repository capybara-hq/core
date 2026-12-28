import { Inject, Injectable } from "@nestjs/common";
import { EvalBudget } from "../evals/budget.js";
import { LifecycleHooks } from "../extensions/lifecycle-hooks.js";
import type { WriteActor } from "../identity/write-actor.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { OrgRole } from "../orgs/roles.js";
import { ProviderRegistry } from "../runtime/providers.js";
import { SkillChangesService } from "../skills/changes.service.js";
import type { CancelledDrafts } from "../skills/conversation-catalog.js";
import { ThemesService } from "../themes/themes.service.js";
import { ToolRegistry } from "../tools/registry.js";
import { AgentLookup, type AgentView } from "./agent-lookup.js";
import { PendingConnectorRequests } from "./pending-connector-requests.js";
import type { AgentAvatar, AvatarInput } from "./profile.js";
import type { AgentsHost } from "./service/host.js";
import * as lifecycleOps from "./service/lifecycle.js";
import * as lockOps from "./service/locks.js";
import * as mutationOps from "./service/mutations.js";
import * as readOps from "./service/reads.js";
import type {
  AgentVersion,
  AgentVersionSummary,
  AgentWarning,
  CreateAgentInInput,
  CreateAgentRequest,
  LockedAgentRow,
  PlatformLockedAgent,
  TemplateProvenance,
  UpdateAgentRequest,
  WriteLockedAgent,
} from "./service/types.js";

export {
  AGENT_VISIBILITIES,
  type AgentView,
  type AgentVisibility,
  isAgentVisibleTo,
  visibleTo,
} from "./agent-lookup.js";
export { paramIssues, SUBAGENT_ROSTER_MAX } from "./definition.js";
export { assertProfileWritable, keepPendingConnectors } from "./service/helpers.js";
export type {
  AgentVersion,
  AgentVersionSummary,
  AgentWarning,
  SubagentsProblem,
  TemplateProvenance,
} from "./service/types.js";
export { assertSubagents } from "./service/validation.js";

/**
 * Agent definitions, versions, and visibility. Every write re-verifies the actor's role under the
 * org row lock (spec 3.6 R5); the service only takes the actor's account id. Any agent invisible
 * to the caller returns `agent.not_found`.
 */
@Injectable()
export class AgentsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(AgentLookup) private readonly lookup: AgentLookup,
    @Inject(ToolRegistry) private readonly tools: Pick<ToolRegistry, "checkDisabled">,
    /**
     * Cancels the agent's pending skill requests: all of them when it is deleted, share requests
     * when its owner changes.
     */
    @Inject(SkillChangesService)
    private readonly skillChanges: Pick<
      SkillChangesService,
      "cancelPendingForAgent" | "finishCancel"
    >,
    /** The org row lock (orgs/org-lock.ts): joins the caller's transaction. */
    @Inject(OrgLock) private readonly orgLock: Pick<OrgLock, "lockAndAuthorize" | "tryLock">,
    /** Resolves the agent's models (and their parameter declarations) when it is saved. */
    @Inject(ProviderRegistry) private readonly providers: Pick<ProviderRegistry, "resolve">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** Cancels the deleted agent's running eval runs (in the delete's transaction). */
    @Inject(EvalBudget) private readonly evalBudget: Pick<EvalBudget, "cancelRuns">,
    /** Settles the agent's connector setup request when its pending connectors change (P4-7). */
    @Inject(PendingConnectorRequests)
    private readonly setupRequests: Pick<PendingConnectorRequests, "settleIn" | "retargetIn">,
    /** Records `agent.deleted` for the subscribing plugins in the delete's transaction. */
    @Inject(LifecycleHooks)
    private readonly lifecycle: Pick<LifecycleHooks, "recordIn">,
    /** The avatar presets of the org's effective default theme (theme brand coverage spec §4). */
    @Inject(ThemesService) private readonly themes: Pick<ThemesService, "avatarPresets">,
  ) {}

  /** Live adapter for submodules; resolves `db` lazily and routes calls through `this`. */
  private host(): AgentsHost {
    const self = this;
    return {
      get db() {
        return self.db.db;
      },
      get lookup() {
        return self.lookup;
      },
      get tools() {
        return self.tools;
      },
      get skillChanges() {
        return self.skillChanges;
      },
      get orgLock() {
        return self.orgLock;
      },
      get providers() {
        return self.providers;
      },
      get evalBudget() {
        return self.evalBudget;
      },
      get setupRequests() {
        return self.setupRequests;
      },
      get lifecycle() {
        return self.lifecycle;
      },
      get themes() {
        return self.themes;
      },
      resolveAvatarInput: (...a) => self.resolveAvatarInput(...a),
      randomAvatar: (...a) => self.randomAvatar(...a),
      createIn: (...a) => self.createIn(...a),
      lockForWrite: (...a) => self.lockForWrite(...a),
      lockAgentRow: (...a) => self.lockAgentRow(...a),
      lockForPlatform: (...a) => self.lockForPlatform(...a),
      updateIn: (...a) => self.updateIn(...a),
      softDeleteIn: (...a) => self.softDeleteIn(...a),
      softDeleteAsPlatformIn: (...a) => self.softDeleteAsPlatformIn(...a),
      softDeleteLocked: (...a) => self.softDeleteLocked(...a),
      reassignOwnerLocked: (...a) => self.reassignOwnerLocked(...a),
      withTemplateLinks: (...a) => self.withTemplateLinks(...a),
      listVisible: (...a) => self.listVisible(...a),
    };
  }

  /**
   * The stored value of an avatar input (theme brand coverage spec §4): a built-in preset id is
   * always accepted, also while the theme hides it (hidden only means "not offered"); a theme
   * preset key only while it is a preset of `orgId`'s effective default theme, stored pinned to
   * that theme version; else 400 `agent.avatar_unavailable`. The key is looked up among the writing
   * org's presets only, never across themes, so no org can pick another org's theme preset. An
   * upload passes through (its own checks bind it). A read: call it before the write's
   * transaction.
   */
  async resolveAvatarInput(orgId: string, input: AvatarInput): Promise<NonNullable<AgentAvatar>> {
    return readOps.resolveAvatarInput(this.host(), orgId, input);
  }

  /**
   * The avatar of an agent created without one (theme brand coverage spec §4): uniform over the
   * built-ins the org's effective default theme does not hide plus that theme's presets (pinned);
   * null (no avatar: the initial) when none is visible. A read, before the create's transaction.
   */
  async randomAvatar(orgId: string): Promise<AgentAvatar> {
    return readOps.randomAvatar(this.host(), orgId);
  }

  /**
   * Creates an agent (version 1): authorizes `agents.create` under the org row lock; both main and
   * fallback models must resolve (`agent.model_unavailable`); a fallback on the same provider as
   * the main model returns a `fallback_same_provider` warning.
   */
  async create(
    orgId: string,
    actorAccountId: string,
    request: CreateAgentRequest,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<{ agent: AgentView; warnings: AgentWarning[] }> {
    const { agent, warnings } = await mutationOps.createChecked(
      this.host(),
      orgId,
      actorAccountId,
      request,
      null,
      actorTokenId,
      auditDetail,
    );
    return { agent, warnings };
  }

  /**
   * Creates an agent from a planned template definition (rulings P4-3, P4-8): {@link create}'s
   * checks, plus, under the org row lock, 403 `agent.visibility_forbidden` when the visibility is
   * not `private` and the creator lacks `agents.manage`; the provenance columns are written once.
   * Returns the creator's role read under the lock (the caller decides on the pending connector
   * request after the commit).
   */
  createFromTemplate(
    orgId: string,
    actorAccountId: string,
    request: CreateAgentRequest,
    template: TemplateProvenance,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<{ agent: AgentView; warnings: AgentWarning[]; role: OrgRole }> {
    return mutationOps.createChecked(
      this.host(),
      orgId,
      actorAccountId,
      request,
      template,
      actorTokenId,
      auditDetail,
    );
  }

  @Transactional()
  private async createIn(
    orgId: string,
    actorAccountId: string,
    input: CreateAgentInInput,
    toolKeys: Set<string>,
    template: TemplateProvenance | null,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<{ agent: AgentView; role: OrgRole }> {
    return mutationOps.createIn(
      this.host(),
      orgId,
      actorAccountId,
      input,
      toolKeys,
      template,
      actorTokenId,
      auditDetail,
    );
  }

  /**
   * Locks the org row and re-authorizes the actor, then locks the agent row: the actor must still
   * have `agents.create` (member or above) and be the owner or an org admin; an agent invisible to
   * a non-admin actor -> `agent.not_found`, visible without permission -> `forbidden`.
   */
  @Transactional({ propagation: "mandatory" })
  async lockForWrite(
    orgId: string,
    agentId: string,
    actorAccountId: string,
  ): Promise<WriteLockedAgent> {
    return lockOps.lockForWrite(this.host(), orgId, agentId, actorAccountId);
  }

  /**
   * Locks the live agent row of `orgId` (the caller holds the org row lock); missing or deleted ->
   * `agent.not_found`.
   */
  @Transactional({ propagation: "mandatory" })
  private async lockAgentRow(orgId: string, agentId: string): Promise<LockedAgentRow> {
    return lockOps.lockAgentRow(this.host(), orgId, agentId);
  }

  /**
   * The platform path's lock (a super admin who need not be a member of the org): finds the live
   * agent's org, locks the org row, then the agent row. A missing or deleted agent, or one of a
   * deleted org -> `agent.not_found`. The super admin check is the caller's (`@SuperAdmin()`).
   */
  @Transactional({ propagation: "mandatory" })
  private async lockForPlatform(agentId: string): Promise<PlatformLockedAgent> {
    return lockOps.lockForPlatform(this.host(), agentId);
  }

  /**
   * Updates an agent: writes a new version (`current_version + 1`) when `definition` changes;
   * changing only visibility or memberIds does not bump the version. Only the owner or an org
   * admin may update, re-verified under the org row lock.
   */
  async update(
    orgId: string,
    agentId: string,
    actorAccountId: string,
    request: UpdateAgentRequest,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<{ agent: AgentView; warnings: AgentWarning[] }> {
    return mutationOps.updateAgent(
      this.host(),
      orgId,
      agentId,
      actorAccountId,
      request,
      actorTokenId,
      auditDetail,
    );
  }

  @Transactional()
  private async updateIn(
    orgId: string,
    agentId: string,
    actorAccountId: string,
    patch: UpdateAgentRequest,
    toolKeys: Set<string> | null,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<AgentView> {
    return mutationOps.updateIn(
      this.host(),
      orgId,
      agentId,
      actorAccountId,
      patch,
      toolKeys,
      actorTokenId,
      auditDetail,
    );
  }

  /**
   * Soft-deletes an agent (same permissions as `update`): cancels pending skill changes and active
   * eval runs on the agent's eval sets, then deletes drafts after commit (T15).
   */
  async softDelete(
    orgId: string,
    agentId: string,
    actorAccountId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return lifecycleOps.softDelete(
      this.host(),
      orgId,
      agentId,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
  }

  @Transactional()
  private async softDeleteIn(
    orgId: string,
    agentId: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail?: Record<string, unknown>,
  ): Promise<CancelledDrafts> {
    return lifecycleOps.softDeleteIn(
      this.host(),
      orgId,
      agentId,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
  }

  /**
   * The platform's delete (a super admin who need not be a member of the agent's org): the same
   * effects as {@link softDelete}, under the org row lock, audited `agent.deleted` with
   * `detail.via = "platform"`. A missing or deleted agent, or one of a deleted org ->
   * `agent.not_found`. `auditDetail` (a Platform tool write's `viaAgent`) is merged into the
   * detail; `via` stays `"platform"`.
   */
  async softDeleteAsPlatform(
    agentId: string,
    actor: WriteActor,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return lifecycleOps.softDeleteAsPlatform(this.host(), agentId, actor, auditDetail);
  }

  @Transactional()
  private async softDeleteAsPlatformIn(
    agentId: string,
    actor: WriteActor,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<{ orgId: string; cancelled: CancelledDrafts }> {
    return lifecycleOps.softDeleteAsPlatformIn(this.host(), agentId, actor, auditDetail);
  }

  /** The delete itself; the caller holds the org row and agent row locks. */
  @Transactional({ propagation: "mandatory" })
  private async softDeleteLocked(
    orgId: string,
    agentId: string,
    actor: WriteActor,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<CancelledDrafts> {
    return lifecycleOps.softDeleteLocked(this.host(), orgId, agentId, actor, auditDetail);
  }

  /**
   * Reassigns the agent owner (`agents.manage`, admin) under the org row lock: missing or deleted
   * agent -> `agent.not_found`; non-member target -> `member.not_found`; anonymous guest ->
   * `member.anonymous_guest`. Clears `needs_reassignment` and audits `agent.owner_changed`.
   */
  @Transactional()
  async reassignOwner(
    orgId: string,
    agentId: string,
    newOwnerId: string,
    actorAccountId: string,
    actorTokenId?: string,
  ): Promise<AgentView> {
    return lifecycleOps.reassignOwner(
      this.host(),
      orgId,
      agentId,
      newOwnerId,
      actorAccountId,
      actorTokenId,
    );
  }

  /**
   * The platform's owner transfer (a super admin who need not be a member of the agent's org):
   * the same checks and effects as {@link reassignOwner} (the new owner is a member of the agent's
   * org and not its anonymous guest), audited with `detail.via = "platform"`. A missing or deleted
   * agent, or one of a deleted org -> `agent.not_found`.
   */
  @Transactional()
  async reassignOwnerAsPlatform(
    agentId: string,
    newOwnerId: string,
    actor: WriteActor,
  ): Promise<AgentView> {
    return lifecycleOps.reassignOwnerAsPlatform(this.host(), agentId, newOwnerId, actor);
  }

  /** The owner transfer itself; the caller holds the org row and agent row locks. */
  @Transactional({ propagation: "mandatory" })
  private async reassignOwnerLocked(
    orgId: string,
    agentId: string,
    agent: { owner_account_id: string; needs_reassignment: boolean },
    newOwnerId: string,
    actor: WriteActor,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<AgentView> {
    return lifecycleOps.reassignOwnerLocked(
      this.host(),
      orgId,
      agentId,
      agent,
      newOwnerId,
      actor,
      auditDetail,
    );
  }

  /**
   * `views` with `createdFrom.available` set (ruling P4-8): whether each recorded template is
   * still usable in the org. One template read for all of them; only the agents API calls it.
   */
  async withTemplateLinks<T extends AgentView>(orgId: string, views: T[]): Promise<T[]> {
    return readOps.withTemplateLinks(this.host(), orgId, views);
  }

  /** Gets an agent visible to the viewer (`viewerAccountId = null` for org service tokens); invisible -> `agent.not_found`. */
  get(orgId: string, agentId: string, viewerAccountId: string | null): Promise<AgentView> {
    return this.lookup.get(orgId, agentId, viewerAccountId);
  }

  /** Lists all agents in the org visible to the viewer (ordered by creation time). */
  listVisible(orgId: string, viewerAccountId: string | null): Promise<AgentView[]> {
    return this.lookup.listVisible(orgId, viewerAccountId);
  }

  /** One read transaction for the HTTP list and its template availability. */
  @Transactional({ accessMode: "read only" })
  async listVisibleWithTemplateLinks(
    orgId: string,
    viewerAccountId: string | null,
  ): Promise<AgentView[]> {
    return readOps.listVisibleWithTemplateLinks(this.host(), orgId, viewerAccountId);
  }

  /** Reads a version without visibility checks (caller's responsibility); missing -> `agent.not_found`. */
  async getVersion(agentId: string, version: number): Promise<AgentVersion> {
    return readOps.getVersion(this.host(), agentId, version);
  }

  /** Lists versions, newest first (without visibility checks; caller's responsibility). */
  async listVersions(agentId: string): Promise<AgentVersionSummary[]> {
    return readOps.listVersions(this.host(), agentId);
  }
}
