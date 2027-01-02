import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { normalizeStoredDefinition } from "../../agents/definition.js";
import type { SkillManifest } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { assertCustomAllowed } from "../../identity/settings.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { publishOrgAdminsInbox } from "../../invalidation/audiences.js";
import { invocationOf } from "../catalog.js";
import {
  appendConversationCatalog,
  type CancelledDrafts,
  cancelRequestIn,
} from "../conversation-catalog.js";
import type { SkillPackageFile, SkillPackageInput } from "../package.js";
import { agentSkills } from "../usable.js";
import {
  assertBelowAgentSkillCap,
  checkOwner,
  createAgentSkillVersion,
  isOrgAdmin,
  keyShareOrg,
  lockConversation,
  maintainedSkill,
  withVersion,
} from "./helpers.js";
import type { AgentSkillActor, AgentSkillsDeps, RegisterOutcome } from "./types.js";

/**
 * Whether registering `name` applies a version to a shared org skill at once: the actor, an org
 * admin, maintains a live org skill of that name and the agent has no own skill of it.
 */
export async function appliesToOrgSkill(
  db: KernelDb,
  actor: AgentSkillActor,
  name: string,
): Promise<boolean> {
  const own = await db
    .selectFrom("skills")
    .select("id")
    .where("org_id", "=", actor.orgId)
    .where("scope", "=", "agent")
    .where("agent_id", "=", actor.agentId)
    .where("name", "=", name)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (own) return false;
  if ((await maintainedSkill(db, actor, name, false)) === undefined) return false;
  return isOrgAdmin(db.db, actor.orgId, actor.accountId);
}

/**
 * Before applying an org version, runs inside the caller's transaction: re-checks the owner
 * (agent row lock) and that the actor still maintains the org skill of that name with no own skill
 * of it (skill row lock); cancels the skill's pending version proposals (an older one must not
 * overwrite this version later: reverting snapshots, drafts deleted after the commit) and runs
 * `inTransaction` (consuming the upload). Returns null, cancelling and consuming nothing, when the
 * skill no longer qualifies or a proposal appeared in a conversation that was not locked first (the
 * caller registers it the ordinary way).
 * Lock order org -> agent -> the proposals' conversations -> skill row -> request rows.
 */
export async function claimOrgSkillIn(
  deps: AgentSkillsDeps,
  actor: AgentSkillActor,
  name: string,
  inTransaction: (() => Promise<void>) | undefined,
): Promise<CancelledDrafts | null> {
  await keyShareOrg(deps.db, actor.orgId);
  await checkOwner(deps.db, actor.orgId, actor.agentId, actor.accountId, true);
  const seen = await maintainedSkill(deps.db, actor, name, false);
  if (seen === undefined) return null;
  const proposals = (skillId: string) =>
    deps.db
      .selectFrom("skill_change_requests")
      .selectAll()
      .where("org_id", "=", actor.orgId)
      .where("skill_id", "=", skillId)
      .where("kind", "=", "version")
      .where("status", "=", "pending");
  const convs = [
    ...new Set(
      (await proposals(seen.id).execute()).flatMap((r) =>
        r.requested_in_conversation === null ? [] : [r.requested_in_conversation],
      ),
    ),
  ].sort();
  if (convs.length > 0) {
    await deps.db
      .selectFrom("conversations")
      .select("id")
      .where("id", "in", convs)
      .where("org_id", "=", actor.orgId)
      .orderBy("id")
      .forUpdate()
      .execute();
  }
  const own = await deps.db
    .selectFrom("skills")
    .select("id")
    .where("org_id", "=", actor.orgId)
    .where("scope", "=", "agent")
    .where("agent_id", "=", actor.agentId)
    .where("name", "=", name)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  const shared = own ? undefined : await maintainedSkill(deps.db, actor, name, true);
  if (shared === undefined) return null;
  const pending = await proposals(shared.id).orderBy("created_at").forUpdate().execute();
  // A proposal committed after the conversations were locked: its revert would lock a
  // conversation after the skill row (reverse order). Back off to the ordinary register path
  const locked = new Set(convs);
  if (
    pending.some(
      (r) => r.requested_in_conversation !== null && !locked.has(r.requested_in_conversation),
    )
  ) {
    return null;
  }
  const out: CancelledDrafts = { prefixes: [], seqs: [] };
  for (const r of pending) {
    await cancelRequestIn(deps.catalogDeps, r, out, {
      actorAccountId: actor.accountId,
      ...(actor.actorTokenId !== undefined && { actorTokenId: actor.actorTokenId }),
      reason: "superseded",
    });
  }
  if (inTransaction !== undefined) await inTransaction();
  return out;
}

/**
 * After applying an org version, runs inside the caller's transaction: appends a snapshot to the
 * conversation (of this org and agent) with the org skill's new version. A version served from the
 * platform row (a skill the org promoted) has no version row of the org: nothing is appended, the
 * next run start resolves it.
 */
export async function appendAppliedCatalogIn(
  deps: AgentSkillsDeps,
  actor: AgentSkillActor,
  conversationId: string,
  out: { skill: { id: string }; version: number },
  pkg: SkillPackageInput,
  forModel: boolean,
): Promise<number | null> {
  await keyShareOrg(deps.db, actor.orgId);
  await lockConversation(deps.db, actor, conversationId);
  const v = await deps.db
    .selectFrom("skill_versions")
    .select("object_prefix")
    .where("skill_id", "=", out.skill.id)
    .where("version", "=", out.version)
    .executeTakeFirst();
  if (!v) return null;
  return appendConversationCatalog(
    deps.catalogDeps,
    conversationId,
    (base) =>
      withVersion(base, {
        skillId: out.skill.id,
        name: pkg.name,
        description: pkg.description,
        version: out.version,
        source: v.object_prefix,
        forModel,
      }),
    `skills_catalog:register:${v.object_prefix}`,
    actor.runId,
  );
}

/** Runs inside the caller's transaction for `AgentSkillsService.register`. */
export async function registerSkillIn(
  deps: AgentSkillsDeps,
  actor: AgentSkillActor,
  pkg: { name: string; description: string; files: SkillPackageFile[] },
  manifest: SkillManifest,
  prefix: string,
  inTransaction: (() => Promise<void>) | undefined,
): Promise<{ outcome: RegisterOutcome; toSeq: number | null; superseded: string[] }> {
  await keyShareOrg(deps.db, actor.orgId);
  await checkOwner(deps.db, actor.orgId, actor.agentId, actor.accountId, true);
  // Then the conversation row, still after the agent row
  if (actor.conversationId !== undefined) {
    await lockConversation(deps.db, actor, actor.conversationId);
  }
  if (inTransaction !== undefined) await inTransaction();
  const existing = await deps.db
    .selectFrom("skills")
    .select(["id", "current_version"])
    .where("org_id", "=", actor.orgId)
    .where("scope", "=", "agent")
    .where("agent_id", "=", actor.agentId)
    .where("name", "=", pkg.name)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  const superseded: CancelledDrafts = { prefixes: [], seqs: [] };
  if (!existing) {
    const shared = await maintainedSkill(deps.db, actor, pkg.name, true);
    if (shared) return proposeVersionIn(deps, actor, pkg, manifest, prefix, shared);
    await assertNoUsedOrgSkillNamed(deps.db, actor, pkg.name);
    await assertBelowAgentSkillCap(deps.db, actor.orgId, actor.agentId);
  } else {
    // A pending share was for the version the admins review: a new version supersedes it (the
    // share's files are that version's own and stay)
    const shares = await deps.db
      .selectFrom("skill_change_requests")
      .selectAll()
      .where("org_id", "=", actor.orgId)
      .where("skill_id", "=", existing.id)
      .where("kind", "=", "share")
      .where("status", "=", "pending")
      .forUpdate()
      .execute();
    for (const r of shares) {
      await cancelRequestIn(deps.catalogDeps, r, superseded, {
        actorAccountId: actor.accountId,
        ...(actor.actorTokenId !== undefined && { actorTokenId: actor.actorTokenId }),
        reason: "superseded_by_new_version",
      });
    }
  }
  const version = (existing?.current_version ?? 0) + 1;
  const skillId = existing?.id ?? randomUUID();
  await createAgentSkillVersion(deps.db, {
    orgId: actor.orgId,
    agentId: actor.agentId,
    skillId,
    exists: existing !== undefined,
    version,
    manifest,
    prefix,
    createdBy: actor.accountId,
  });
  await audit(deps.db.db, {
    actorAccountId: actor.accountId,
    ...(actor.actorTokenId !== undefined && { actorTokenId: actor.actorTokenId }),
    orgId: actor.orgId,
    action: existing ? "skill.version_created" : "skill.created",
    target: skillId,
    detail: {
      name: pkg.name,
      version,
      files: manifest.files.length,
      agentId: actor.agentId,
      ...(actor.conversationId !== undefined && { conversationId: actor.conversationId }),
      ...actor.auditDetail,
    },
  });
  const forModel = invocationOf(manifest).model;
  let toSeq: number | null = null;
  if (actor.conversationId !== undefined) {
    // The conversation sees the new version at once: this skill replaced / added in its latest
    // snapshot (source = this version's prefix)
    toSeq = await appendConversationCatalog(
      deps.catalogDeps,
      actor.conversationId,
      (base) =>
        withVersion(base, {
          skillId,
          name: pkg.name,
          description: pkg.description,
          version,
          source: prefix,
          forModel,
        }),
      `skills_catalog:register:${prefix}`,
      actor.runId,
    );
  }
  return {
    outcome: {
      kind: "version",
      skillId,
      name: pkg.name,
      version,
      created: !existing,
      manualOnly: !forModel,
    },
    toSeq,
    superseded: superseded.prefixes,
  };
}

/**
 * Spec §5.2: an agent's own skill may not take the name of an org skill the agent uses (one it
 * has on: every org skill its current definition does not turn off, skills default-on spec §3,
 * and the ones it shared) unless the actor maintains it (then the registration is a version of
 * it): 409 `skill.name_exists`.
 */
async function assertNoUsedOrgSkillNamed(
  db: KernelDb,
  actor: AgentSkillActor,
  name: string,
): Promise<void> {
  const def = await db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .innerJoin("agent_versions", (j) =>
      j
        .onRef("agent_versions.agent_id", "=", "agents.id")
        .onRef("agent_versions.version", "=", "agents.current_version"),
    )
    .select("agent_versions.definition")
    .where("agents.id", "=", actor.agentId)
    .where("agents.org_id", "=", actor.orgId)
    .executeTakeFirst();
  const disabledSkills =
    def === undefined ? [] : (normalizeStoredDefinition(def.definition).disabledSkills ?? []);
  const used = (
    await agentSkills(db.db, {
      orgId: actor.orgId,
      agentId: actor.agentId,
      disabledSkills,
    })
  ).find(
    (r) =>
      r.scope === "org" &&
      r.name === name &&
      // an org skill, or the org's copy linked to a platform skill (listed under the copy's id);
      // a platform skill itself is not the org's to clash with
      (r.origin === "org" || (r.platformSkillId !== undefined && r.id !== r.platformSkillId)),
  );
  if (used) {
    throw new ApiError(
      "skill.name_exists",
      `This agent uses the org skill "${name}", which only its maintainer can update; register the package under another name, or ask the skill's maintainer.`,
    );
  }
}

/**
 * In {@link registerSkillIn} (the org skill row locked): a version proposal on the shared skill.
 * The pending proposals of that skill (and any pending request of this agent with the name) are
 * locked: one from another conversation refuses, ones from this conversation are superseded.
 * The trial applies only in the proposing conversation (the catalog overlay reads pending
 * `version` requests by conversation).
 */
async function proposeVersionIn(
  deps: AgentSkillsDeps,
  actor: AgentSkillActor,
  pkg: { name: string; description: string; files: SkillPackageFile[] },
  manifest: SkillManifest,
  prefix: string,
  shared: { id: string; current_version: number },
): Promise<{ outcome: RegisterOutcome; toSeq: number | null; superseded: string[] }> {
  // A shared skill is an org skill: refused while custom org skills are denied
  await assertCustomAllowed(deps.db.db, "customSkills");
  const here = actor.conversationId ?? null;
  const pending = await deps.db
    .selectFrom("skill_change_requests")
    .selectAll()
    .where("org_id", "=", actor.orgId)
    .where("status", "=", "pending")
    .where((eb) =>
      eb.or([
        eb.and([eb("skill_id", "=", shared.id), eb("kind", "=", "version")]),
        eb.and([
          eb("agent_id", "=", actor.agentId),
          eb(sql<string>`proposed_version -> 'manifest' ->> 'name'`, "=", pkg.name),
        ]),
      ]),
    )
    .orderBy("created_at")
    .forUpdate()
    .execute();
  if (
    pending.some(
      (p) =>
        p.kind !== "version" ||
        p.agent_id !== actor.agentId ||
        p.requested_in_conversation !== here,
    )
  ) {
    throw new ApiError(
      "skill.proposal_pending_elsewhere",
      `A proposed version of the skill "${pkg.name}" from another conversation is waiting for an org admin; wait for that decision, or continue in that conversation.`,
    );
  }
  const superseded: CancelledDrafts = { prefixes: [], seqs: [] };
  for (const p of pending) {
    await cancelRequestIn(deps.catalogDeps, p, superseded, {
      actorAccountId: actor.accountId,
      ...(actor.actorTokenId !== undefined && { actorTokenId: actor.actorTokenId }),
      reason: "superseded",
      // the new snapshot below replaces the draft: no reverting snapshot in between
      revert: false,
    });
  }
  const version = shared.current_version + 1;
  const requestId = randomUUID();
  await deps.db
    .insertInto("skill_change_requests")
    .values({
      id: requestId,
      org_id: actor.orgId,
      agent_id: actor.agentId,
      skill_id: shared.id,
      kind: "version",
      proposed_version: JSON.stringify({ skillId: shared.id, version, manifest }),
      object_prefix: prefix,
      requested_by_account: actor.accountId,
      requested_in_conversation: here,
    })
    .execute();
  publishOrgAdminsInbox(deps.hints, [actor.orgId]);
  await audit(deps.db.db, {
    actorAccountId: actor.accountId,
    ...(actor.actorTokenId !== undefined && { actorTokenId: actor.actorTokenId }),
    orgId: actor.orgId,
    action: "skill.change_requested",
    target: requestId,
    detail: {
      kind: "version",
      skillId: shared.id,
      name: pkg.name,
      version,
      files: manifest.files.length,
      agentId: actor.agentId,
      ...(here !== null && { conversationId: here }),
      ...actor.auditDetail,
    },
  });
  const forModel = invocationOf(manifest).model;
  let toSeq: number | null = null;
  if (actor.conversationId !== undefined) {
    toSeq = await appendConversationCatalog(
      deps.catalogDeps,
      actor.conversationId,
      (base) =>
        withVersion(base, {
          skillId: shared.id,
          name: pkg.name,
          description: pkg.description,
          version,
          source: prefix,
          forModel,
        }),
      `skills_catalog:propose:${prefix}`,
      actor.runId,
    );
  }
  return {
    outcome: {
      kind: "proposed",
      requestId,
      skillId: shared.id,
      name: pkg.name,
      version,
      manualOnly: !forModel,
    },
    toSeq,
    superseded: superseded.prefixes,
  };
}
