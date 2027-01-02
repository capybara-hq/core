import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import type { WriteActor } from "../../identity/write-actor.js";
import { rejectAnonymousGuest } from "../../orgs/members.service.js";
import type { CancelledDrafts } from "../../skills/conversation-catalog.js";
import type { AgentView } from "../agent-lookup.js";
import type { AgentsHost } from "./host.js";

/** Soft-deletes an agent and cleans up cancelled skill change drafts after commit (T15). */
export async function softDelete(
  host: AgentsHost,
  orgId: string,
  agentId: string,
  actorAccountId: string,
  actorTokenId?: string,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  const cancelled = await host.softDeleteIn(
    orgId,
    agentId,
    actorAccountId,
    actorTokenId,
    auditDetail,
  );
  await host.skillChanges.finishCancel(orgId, cancelled);
}

/** Transactional body for org-scoped soft delete. */
export async function softDeleteIn(
  host: AgentsHost,
  orgId: string,
  agentId: string,
  actorAccountId: string,
  actorTokenId: string | undefined,
  auditDetail?: Record<string, unknown>,
): Promise<CancelledDrafts> {
  await host.lockForWrite(orgId, agentId, actorAccountId);
  return host.softDeleteLocked(
    orgId,
    agentId,
    { accountId: actorAccountId, ...(actorTokenId !== undefined && { tokenId: actorTokenId }) },
    auditDetail,
  );
}

/** Soft-deletes an agent via the platform super-admin path and cleans up drafts after commit. */
export async function softDeleteAsPlatform(
  host: AgentsHost,
  agentId: string,
  actor: WriteActor,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  const { orgId, cancelled } = await host.softDeleteAsPlatformIn(agentId, actor, auditDetail);
  await host.skillChanges.finishCancel(orgId, cancelled);
}

/** Transactional body for platform-path soft delete. */
export async function softDeleteAsPlatformIn(
  host: AgentsHost,
  agentId: string,
  actor: WriteActor,
  auditDetail: Record<string, unknown> | undefined,
): Promise<{ orgId: string; cancelled: CancelledDrafts }> {
  const { orgId } = await host.lockForPlatform(agentId);
  const cancelled = await host.softDeleteLocked(orgId, agentId, actor, {
    ...auditDetail,
    via: "platform",
  });
  return { orgId, cancelled };
}

/** Executes the soft delete while the caller holds the org row and agent row locks. */
export async function softDeleteLocked(
  host: AgentsHost,
  orgId: string,
  agentId: string,
  actor: WriteActor,
  auditDetail: Record<string, unknown> | undefined,
): Promise<CancelledDrafts> {
  const t = host.db;
  const { accountId: actorAccountId, tokenId: actorTokenId } = actor;
  await t
    .updateTable("agents")
    .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
    .where("id", "=", agentId)
    .where("org_id", "=", orgId)
    .execute();
  // Purge sidebar pins pointing to this deleted agent or to any of its conversations.
  await t
    .deleteFrom("sidebar_pins")
    .where("org_id", "=", orgId)
    .where((eb) =>
      eb.or([
        eb.and([eb("kind", "=", "bot"), eb("target_id", "=", agentId)]),
        eb.and([
          eb("kind", "=", "conversation"),
          eb(
            "target_id",
            "in",
            eb
              .selectFrom("conversations")
              .select("id")
              .where("org_id", "=", orgId)
              .where("agent_id", "=", agentId),
          ),
        ]),
      ]),
    )
    .execute();
  // the avatar upload is garbage now: the cleanup job deletes it (and its object) once expired
  await t
    .updateTable("attachments")
    .set({ expires_at: sql<Date>`now()` })
    .where("org_id", "=", orgId)
    .where("agent_id", "=", agentId)
    .where("purpose", "=", "agent-avatar")
    .execute();
  await audit(t, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "agent.deleted",
    target: agentId,
    ...(auditDetail !== undefined && { detail: auditDetail }),
  });
  // the agent row stays (soft delete), so its setup request is closed here (P4-T6-3)
  await host.setupRequests.settleIn({
    orgId,
    agentId,
    keys: [],
    close: "cancelled",
    actor: actorAccountId,
    actorTokenId,
  });
  // Stop spending on running eval runs once the agent is deleted: cancel explicitly with reason.
  await host.evalBudget.cancelRuns(
    { orgId, agentId },
    { accountId: actorAccountId, ...(actorTokenId !== undefined && { tokenId: actorTokenId }) },
    "agent_deleted",
  );
  // plugins learn of the delete durably: owed here, delivered by the outbox after the commit
  await host.lifecycle.recordIn("agent.deleted", { orgId, agentId });
  // joins this transaction (mandatory: it relies on the agent row lock taken above)
  return host.skillChanges.cancelPendingForAgent(
    orgId,
    agentId,
    actorAccountId,
    "agent_deleted",
    actorTokenId,
  );
}

/** Reassigns an agent's owner under the org row lock (`agents.manage`, admin). */
export async function reassignOwner(
  host: AgentsHost,
  orgId: string,
  agentId: string,
  newOwnerId: string,
  actorAccountId: string,
  actorTokenId?: string,
): Promise<AgentView> {
  await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "agents.manage");
  const agent = await host.lockAgentRow(orgId, agentId);
  return host.reassignOwnerLocked(
    orgId,
    agentId,
    agent,
    newOwnerId,
    { accountId: actorAccountId, ...(actorTokenId !== undefined && { tokenId: actorTokenId }) },
    undefined,
  );
}

/** Reassigns an agent's owner via the platform super-admin path. */
export async function reassignOwnerAsPlatform(
  host: AgentsHost,
  agentId: string,
  newOwnerId: string,
  actor: WriteActor,
): Promise<AgentView> {
  const { orgId, agent } = await host.lockForPlatform(agentId);
  return host.reassignOwnerLocked(orgId, agentId, agent, newOwnerId, actor, { via: "platform" });
}

/** Executes the owner transfer while the caller holds the org row and agent row locks. */
export async function reassignOwnerLocked(
  host: AgentsHost,
  orgId: string,
  agentId: string,
  agent: { owner_account_id: string; needs_reassignment: boolean },
  newOwnerId: string,
  actor: WriteActor,
  auditDetail: Record<string, unknown> | undefined,
): Promise<AgentView> {
  const t = host.db;
  const member = await t
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", orgId)
    .where("account_id", "=", newOwnerId)
    .executeTakeFirst();
  if (!member) throw new ApiError("member.not_found", "Member not found");
  await rejectAnonymousGuest(t, newOwnerId);
  await t
    .updateTable("agents")
    .set({ owner_account_id: newOwnerId, needs_reassignment: false, updated_at: sql`now()` })
    .where("id", "=", agentId)
    .where("org_id", "=", orgId)
    .execute();
  // the new owner hears about the agent's connector setup request (P4-T6-4)
  await host.setupRequests.retargetIn([agentId], newOwnerId, agent.owner_account_id);
  // the previous owner's asks to share the agent's skills lapse (the new owner did not ask);
  // a share request has no draft or trial, so nothing is left to clean up after the commit
  await host.skillChanges.cancelPendingForAgent(
    orgId,
    agentId,
    actor.accountId,
    "owner_changed",
    actor.tokenId,
    ["share"],
  );
  await audit(t, {
    actorAccountId: actor.accountId,
    ...(actor.tokenId !== undefined && { actorTokenId: actor.tokenId }),
    orgId,
    action: "agent.owner_changed",
    target: agentId,
    detail: {
      from: agent.owner_account_id,
      to: newOwnerId,
      neededReassignment: agent.needs_reassignment,
      ...auditDetail,
    },
  });
  return host.lookup.view(agentId);
}
