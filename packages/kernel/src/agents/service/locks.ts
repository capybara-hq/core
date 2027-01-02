import { ApiError } from "../../errors.js";
import { roleAtLeast } from "../../orgs/roles.js";
import { visibleTo } from "../agent-lookup.js";
import { notFound } from "./helpers.js";
import type { AgentsHost } from "./host.js";
import type { LockedAgentRow, PlatformLockedAgent, WriteLockedAgent } from "./types.js";

/**
 * Locks the org row and re-authorizes the actor, then locks the agent row: the actor must still
 * have `agents.create` (member or above) and be either the owner or an org admin; an agent
 * invisible to a non-admin actor -> `agent.not_found`, visible without write permission ->
 * `forbidden`.
 */
export async function lockForWrite(
  host: AgentsHost,
  orgId: string,
  agentId: string,
  actorAccountId: string,
): Promise<WriteLockedAgent> {
  const t = host.db;
  const { role } = await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "agents.create");
  const agent = await host.lockAgentRow(orgId, agentId);
  if (agent.owner_account_id === actorAccountId || roleAtLeast(role, "admin")) return agent;
  const visible = await t
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .select("id")
    .where("id", "=", agentId)
    .where("org_id", "=", orgId)
    .where(visibleTo(actorAccountId))
    .executeTakeFirst();
  if (!visible) throw notFound();
  throw new ApiError("forbidden", "Only the agent owner or an organization admin can modify it");
}

/**
 * Locks the live agent row of `orgId` (the caller holds the org row lock); missing or deleted ->
 * `agent.not_found`.
 */
export async function lockAgentRow(
  host: AgentsHost,
  orgId: string,
  agentId: string,
): Promise<LockedAgentRow> {
  // NO KEY UPDATE: a soft delete then appends revert snapshots to conversations; FOR UPDATE would
  // block the agent foreign key check of an append already holding one of them (40P01)
  const agent = await host.db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .select(["owner_account_id", "needs_reassignment", "visibility", "current_version"])
    .where("id", "=", agentId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!agent) throw notFound();
  return agent;
}

/**
 * The platform path's lock (a super admin who need not be a member of the org): finds the live
 * agent's org, locks the org row, then the agent row. A missing or deleted agent, or one of a
 * deleted org -> `agent.not_found`. The super admin check is the caller's (`@SuperAdmin()`).
 */
export async function lockForPlatform(
  host: AgentsHost,
  agentId: string,
): Promise<PlatformLockedAgent> {
  // org-filter: platform path (super admin, checked by the caller): finds the agent's org
  const found = await host.db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .select("org_id")
    .where("id", "=", agentId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!found) throw notFound();
  const orgId = found.org_id;
  if (!(await host.orgLock.tryLock(orgId))) throw notFound();
  return { orgId, agent: await host.lockAgentRow(orgId, agentId) };
}
