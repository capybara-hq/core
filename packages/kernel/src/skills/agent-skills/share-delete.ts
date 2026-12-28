import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { assertCustomAllowed } from "../../identity/settings.js";
import { publishOrgAdminsInbox } from "../../invalidation/audiences.js";
import { type CancelledDrafts, cancelRequestIn } from "../conversation-catalog.js";
import { assertShareableName, checkOwner, keyShareOrg, shareSkillIn } from "./helpers.js";
import {
  type AgentSkillActor,
  type AgentSkillsDeps,
  type ShareOutcome,
  skillNotFound,
} from "./types.js";

/** Runs inside the caller's transaction for `AgentSkillsService.share` (lock order org -> agent -> skill row -> request rows). */
export async function shareAgentSkillIn(
  deps: AgentSkillsDeps,
  actor: AgentSkillActor,
  skillId: string,
  admin: boolean,
): Promise<ShareOutcome> {
  // An org admin changes the org's skill library: the org row lock re-checks the role live and
  // serializes it with every other org skill write (names stay unique)
  if (admin) await deps.orgLock.lockAndAuthorize(actor.orgId, actor.accountId, "skills.manage");
  else await keyShareOrg(deps.db, actor.orgId);
  await checkOwner(deps.db, actor.orgId, actor.agentId, actor.accountId, true);
  await assertCustomAllowed(deps.db.db, "customSkills");
  const skill = await deps.db
    .selectFrom("skills")
    .select(["id", "name", "current_version"])
    .where("id", "=", skillId)
    .where("org_id", "=", actor.orgId)
    .where("scope", "=", "agent")
    .where("agent_id", "=", actor.agentId)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!skill) throw skillNotFound();
  await assertShareableName(deps.db, actor.orgId, skill.name);
  const who = {
    actorAccountId: actor.accountId,
    ...(actor.actorTokenId !== undefined && { actorTokenId: actor.actorTokenId }),
    orgId: actor.orgId,
  };
  if (admin) {
    await shareSkillIn(deps.db, {
      skillId,
      agentId: actor.agentId,
      maintainerAccountId: actor.accountId,
    });
    await audit(deps.db.db, {
      ...who,
      action: "skill.shared",
      target: skillId,
      detail: {
        name: skill.name,
        agentId: actor.agentId,
        maintainer: actor.accountId,
        ...actor.auditDetail,
      },
    });
    return { kind: "shared", skillId };
  }
  const pending = await deps.db
    .selectFrom("skill_change_requests")
    .select("id")
    .where("org_id", "=", actor.orgId)
    .where("skill_id", "=", skillId)
    .where("kind", "=", "share")
    .where("status", "=", "pending")
    .forUpdate()
    .executeTakeFirst();
  if (pending) {
    throw new ApiError(
      "skill.share_pending",
      `Sharing the skill "${skill.name}" is already waiting for an org admin.`,
    );
  }
  const v = await deps.db
    .selectFrom("skill_versions")
    .select(["manifest", "object_prefix"])
    .where("skill_id", "=", skillId)
    .where("version", "=", skill.current_version)
    .executeTakeFirstOrThrow();
  const requestId = randomUUID();
  await deps.db
    .insertInto("skill_change_requests")
    .values({
      id: requestId,
      org_id: actor.orgId,
      agent_id: actor.agentId,
      skill_id: skillId,
      kind: "share",
      proposed_version: JSON.stringify({
        skillId,
        version: skill.current_version,
        manifest: v.manifest,
      }),
      // the version's own files: never deleted with the request
      object_prefix: v.object_prefix,
      requested_by_account: actor.accountId,
      requested_in_conversation: null,
    })
    .execute();
  publishOrgAdminsInbox(deps.hints, [actor.orgId]);
  await audit(deps.db.db, {
    ...who,
    action: "skill.share_requested",
    target: skillId,
    detail: {
      requestId,
      name: skill.name,
      version: skill.current_version,
      agentId: actor.agentId,
      ...actor.auditDetail,
    },
  });
  return { kind: "requested", requestId };
}

/** Runs inside the caller's transaction for `AgentSkillsService.deleteAgentSkill`. */
export async function deleteAgentSkillIn(
  deps: AgentSkillsDeps,
  orgId: string,
  agentId: string,
  skillId: string,
  accountId: string,
  actorTokenId: string | undefined,
  auditDetail?: Record<string, unknown>,
): Promise<CancelledDrafts> {
  await keyShareOrg(deps.db, orgId);
  await checkOwner(deps.db, orgId, agentId, accountId, true);
  const r = await deps.db
    .updateTable("skills")
    .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
    .where("id", "=", skillId)
    .where("org_id", "=", orgId)
    .where("scope", "=", "agent")
    .where("agent_id", "=", agentId)
    .where("deleted_at", "is", null)
    .returning(["name"])
    .executeTakeFirst();
  if (!r) throw skillNotFound();
  const out: CancelledDrafts = { prefixes: [], seqs: [] };
  const pend = await deps.db
    .selectFrom("skill_change_requests")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("agent_id", "=", agentId)
    .where("status", "=", "pending")
    .where(sql<string>`proposed_version -> 'manifest' ->> 'name'`, "=", r.name)
    .forUpdate()
    .execute();
  for (const p of pend) {
    await cancelRequestIn(deps.catalogDeps, p, out, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      reason: "skill_deleted",
    });
  }
  await audit(deps.db.db, {
    actorAccountId: accountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "skill.deleted",
    target: skillId,
    detail: { name: r.name, agentId, ...auditDetail },
  });
  return out;
}
