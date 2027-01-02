import { sql } from "kysely";
import { visibleTo } from "../../agents/agent-lookup.js";
import { offeredNamed } from "../../catalog/component-state.js";
import type { KernelSchemaDb, SkillManifest } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { KernelLogger } from "../../log.js";
import { roleAtLeast } from "../../orgs/roles.js";
import type { SkillsSnapshot } from "../../runtime/context/skills.js";
import type { StorageService } from "../../storage/storage.service.js";
import type { SkillPackageFile } from "../package.js";
import { AGENT_SKILLS_MAX, type AgentSkillActor, agentNotFound, notOwner } from "./types.js";

/** How many skill files are written at once. */
const PUT_CONCURRENCY = 4;

/** Whether the account is an admin (or owner) of the org, read live. */
export async function isOrgAdmin(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
): Promise<boolean> {
  const m = await db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  return m !== undefined && roleAtLeast(m.role, "admin");
}

/**
 * In the caller's transaction, refuses sharing a skill named `name` when the org already has a
 * live org skill of that name or a platform skill of that name is offered to the org (409
 * `skill.name_exists`): skill names are unique in an org.
 */
export async function assertShareableName(
  db: KernelDb,
  orgId: string,
  name: string,
): Promise<void> {
  const taken = await db
    .selectFrom("skills")
    .select("id")
    .where("org_id", "=", orgId)
    .where("scope", "=", "org")
    .where("name", "=", name)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  const offered = taken ? [] : await offeredNamed(db.db, orgId, "skill", name);
  if (taken || offered.length > 0) {
    throw new ApiError(
      "skill.name_exists",
      `The organization already has a skill named "${name}"; rename this skill (register it again under another name) before sharing it.`,
    );
  }
}

/**
 * In the caller's transaction (the skill row locked), turns an agent skill into an org skill: the
 * org owns it, `agent_id` is cleared, the agent it came from and its maintainer are recorded.
 * Its versions stay.
 */
// org-filter: skillId is the skill row the caller read with its org filter and locked FOR UPDATE
// in this same transaction (AgentSkillsService.shareIn, SkillChangesService.decideIn)
export async function shareSkillIn(
  db: KernelDb,
  v: { skillId: string; agentId: string; maintainerAccountId: string },
): Promise<void> {
  await db
    .updateTable("skills")
    .set({
      scope: "org",
      agent_id: null,
      origin_agent_id: v.agentId,
      maintainer_account_id: v.maintainerAccountId,
      updated_at: sql`now()`,
    })
    .where("id", "=", v.skillId)
    .execute();
}

/**
 * The catalog snapshot `base` with skill `name` replaced by the version just written or proposed
 * (`source` = its prefix), or removed when that version is manual-only.
 */
export function withVersion(
  base: SkillsSnapshot,
  v: {
    skillId: string;
    name: string;
    description: string;
    version: number;
    source: string;
    forModel: boolean;
  },
): SkillsSnapshot {
  return {
    ...base,
    skills: [
      ...base.skills.filter((s) => s.name !== v.name),
      ...(v.forModel
        ? [
            {
              id: v.skillId,
              name: v.name,
              description: v.description,
              version: v.version,
              source: v.source,
            },
          ]
        : []),
    ],
  };
}

/**
 * Takes a KEY SHARE lock on the org row before the agent row is locked: the order `AgentsService`
 * uses (org row FOR UPDATE -> agent row). Without it, a transaction holding the agent row that
 * inserts a row referencing the org (the foreign key takes KEY SHARE) can deadlock with it (40P01).
 */
export async function keyShareOrg(db: KernelDb, orgId: string): Promise<void> {
  await db.selectFrom("orgs").select("id").where("id", "=", orgId).forKeyShare().executeTakeFirst();
}

/**
 * The cap on new agent skills: at {@link AGENT_SKILLS_MAX} live own skills -> 409
 * `skill.agent_cap`. Runs in the caller's transaction.
 */
export async function assertBelowAgentSkillCap(
  db: KernelDb,
  orgId: string,
  agentId: string,
): Promise<void> {
  const skills = await db
    .selectFrom("skills")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("org_id", "=", orgId)
    .where("scope", "=", "agent")
    .where("agent_id", "=", agentId)
    .where("deleted_at", "is", null)
    .executeTakeFirstOrThrow();
  if (Number(skills.n) >= AGENT_SKILLS_MAX) {
    throw new ApiError(
      "skill.agent_cap",
      `This agent already has ${AGENT_SKILLS_MAX} skills, the maximum; register a new version of an existing skill (same name) instead, or ask the agent's owner to delete one of its skills.`,
    );
  }
}

/** Writes a version of an agent skill and points `current_version` at it (creating the skill). */
export async function createAgentSkillVersion(
  db: KernelDb,
  v: {
    orgId: string;
    agentId: string;
    skillId: string;
    exists: boolean;
    version: number;
    manifest: SkillManifest;
    prefix: string;
    createdBy: string;
  },
): Promise<void> {
  if (v.exists) {
    await db
      .updateTable("skills")
      .set({
        current_version: v.version,
        description: v.manifest.description,
        updated_at: sql`now()`,
      })
      .where("id", "=", v.skillId)
      .where("org_id", "=", v.orgId)
      .execute();
  } else {
    await db
      .insertInto("skills")
      .values({
        id: v.skillId,
        org_id: v.orgId,
        scope: "agent",
        agent_id: v.agentId,
        name: v.manifest.name,
        description: v.manifest.description,
        current_version: v.version,
        created_by: v.createdBy,
      })
      .execute();
  }
  await db
    .insertInto("skill_versions")
    .values({
      skill_id: v.skillId,
      version: v.version,
      manifest: JSON.stringify(v.manifest),
      object_prefix: v.prefix,
      created_by: v.createdBy,
    })
    .execute();
}

/** Reads the agent row (locked FOR NO KEY UPDATE when `lock`) and applies the owner check. */
export async function checkOwner(
  db: KernelDb,
  orgId: string,
  agentId: string,
  accountId: string,
  lock: boolean,
): Promise<void> {
  // NO KEY UPDATE, not UPDATE: it serializes the skill writes of one agent but not the foreign
  // key check (FOR KEY SHARE) of a transaction already holding the conversation row locked later
  let q = db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .select(["owner_account_id", "deleted_at"])
    .where("id", "=", agentId)
    .where("org_id", "=", orgId);
  if (lock) q = q.forNoKeyUpdate();
  const agent = await q.executeTakeFirst();
  if (!agent || agent.deleted_at !== null) throw agentNotFound();
  if (agent.owner_account_id === accountId) return;
  // As AgentsService: an agent the actor cannot see -> 404, visible but not owned -> 403
  const visible = await db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .select("id")
    .where("id", "=", agentId)
    .where("org_id", "=", orgId)
    .where(visibleTo(accountId))
    .executeTakeFirst();
  if (!visible) throw agentNotFound();
  throw notOwner();
}

/**
 * The live shared org skill named `name` that `accountId` maintains, when the agent has no own
 * skill of that name (locked FOR UPDATE when `lock`, after the own skill row was looked at).
 */
export async function maintainedSkill(
  db: KernelDb,
  actor: Pick<AgentSkillActor, "orgId" | "agentId" | "accountId">,
  name: string,
  lock: boolean,
): Promise<{ id: string; current_version: number } | undefined> {
  let q = db
    .selectFrom("skills")
    .select(["id", "current_version"])
    .where("org_id", "=", actor.orgId)
    .where("scope", "=", "org")
    .where("name", "=", name)
    .where("maintainer_account_id", "=", actor.accountId)
    .where("deleted_at", "is", null);
  if (lock) q = q.forUpdate();
  return q.executeTakeFirst();
}

/**
 * Locks the conversation row (the snapshot append's lock): a conversation of this org with this
 * agent only (defense in depth: callers pass the run's own), else `conversation.not_found`.
 */
export async function lockConversation(
  db: KernelDb,
  actor: AgentSkillActor,
  conversationId: string,
): Promise<void> {
  const conv = await db
    .selectFrom("conversations")
    .select("agent_id")
    .where("id", "=", conversationId)
    .where("org_id", "=", actor.orgId)
    .forUpdate()
    .executeTakeFirst();
  if (conv?.agent_id !== actor.agentId) {
    throw new ApiError("conversation.not_found", "Conversation not found");
  }
}

/** Writes the files under `prefix` in the org's kernel space, a few at a time. */
export async function putSkillFiles(
  storage: StorageService,
  orgId: string,
  prefix: string,
  files: SkillPackageFile[],
): Promise<void> {
  const store = storage.kernel(orgId);
  const queue = [...files];
  await Promise.all(
    Array.from({ length: Math.min(PUT_CONCURRENCY, queue.length) }, async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        await store.put(`${prefix}${f.path}`, f.data, {
          contentType: "application/octet-stream",
          size: f.size,
        });
      }
    }),
  );
}

/** Deletes objects best effort (a failure is only logged: org data cleanup removes orphans). */
export async function deleteSkillPrefix(
  storage: StorageService,
  log: KernelLogger,
  orgId: string,
  prefix: string,
): Promise<void> {
  try {
    await storage.kernel(orgId).deletePrefix(prefix);
  } catch (err) {
    log.warn("skill files cleanup failed", { orgId, prefix, err });
  }
}
