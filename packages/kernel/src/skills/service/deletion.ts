import { sql } from "kysely";
import { audit } from "../../identity/audit.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import { type CancelledDrafts, cancelRequestIn } from "../conversation-catalog.js";
import type { SkillsHost } from "./host.js";
import { notFound } from "./queries.js";

/**
 * Soft-deletes an org skill inside the caller's transaction (plugin install rollback and
 * uninstall). Audits `skill.deleted` with the reason; returns false when already deleted or
 * missing.
 */
export async function softDeleteIn(
  host: SkillsHost,
  orgId: string,
  skillId: string,
  actorAccountId: string | null,
  reason: string,
): Promise<boolean> {
  const db = host.db;
  const r = await db
    .updateTable("skills")
    .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
    .where("id", "=", skillId)
    .where("org_id", "=", orgId)
    .where("scope", "=", "org")
    .where("deleted_at", "is", null)
    .returning(["name"])
    .executeTakeFirst();
  if (!r) return false;
  await audit(db, {
    actorAccountId,
    orgId,
    action: "skill.deleted",
    target: skillId,
    detail: { name: r.name, reason },
  });
  return true;
}

/** Soft-deletes an org skill under the org row lock after verifying `skills.manage`. */
export async function softDelete(
  host: SkillsHost,
  orgId: string,
  skillId: string,
  actorAccountId: string,
  actorTokenId?: string,
): Promise<void> {
  await host.softDeleteTx(orgId, skillId, actorAccountId, actorTokenId);
}

/** Transaction body for {@link softDelete}. */
export async function softDeleteTx(
  host: SkillsHost,
  orgId: string,
  skillId: string,
  actorAccountId: string,
  actorTokenId: string | undefined,
): Promise<void> {
  await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "skills.manage");
  await host.deleteOrgSkillIn(orgId, skillId, actorAccountId, actorTokenId);
}

/**
 * Soft-deletes an org-scope skill inside the caller's transaction, cancels its pending version
 * proposals (reverting trials and scheduling post-commit event notifications and draft cleanup),
 * and records `skill.deleted`.
 */
export async function deleteOrgSkillIn(
  host: SkillsHost,
  orgId: string,
  skillId: string,
  actorAccountId: string,
  actorTokenId: string | undefined,
  auditDetail?: Record<string, unknown>,
): Promise<void> {
  const db = host.db;
  const r = await db
    .updateTable("skills")
    .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
    .where("id", "=", skillId)
    .where("org_id", "=", orgId)
    .where("scope", "=", "org")
    .where("deleted_at", "is", null)
    .returning(["name"])
    .executeTakeFirst();
  if (!r) throw notFound();
  // its pending version proposals go with it: cancelled, their trials reverted; after the
  // commit the events are published and the drafts deleted (a share request has no draft)
  const pending = await db
    .selectFrom("skill_change_requests")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("skill_id", "=", skillId)
    .where("kind", "=", "version")
    .where("status", "=", "pending")
    .orderBy("created_at")
    .forUpdate()
    .execute();
  const cancelled: CancelledDrafts = { prefixes: [], seqs: [] };
  for (const p of pending) {
    await cancelRequestIn(host.catalogDeps, p, cancelled, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      reason: "skill_deleted",
    });
  }
  await audit(db, {
    actorAccountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    orgId,
    action: "skill.deleted",
    target: skillId,
    detail: { name: r.name, ...auditDetail },
  });
  if (pending.length > 0) {
    afterCommit(async () => {
      for (const [conv, seq] of cancelled.seqs) await host.eventLog.notify(conv, seq);
      for (const prefix of cancelled.prefixes) {
        try {
          await host.storage.kernel(orgId).deletePrefix(prefix);
        } catch (err) {
          host.log.warn("skill draft cleanup failed", { orgId, prefix, err });
        }
      }
    });
  }
}
