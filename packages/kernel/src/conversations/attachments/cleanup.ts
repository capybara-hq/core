import { sql } from "kysely";
import { asPlatform } from "../../infra/database/org-scope.js";
import {
  type AttachmentsDeps,
  CLEANUP_BATCH,
  READ_PURGE_BATCH,
  READ_PURGE_TREE_LEVELS,
  skillFilesPrefix,
} from "./types.js";

/**
 * Purges the `read` copies of conversations deleted more than `attachments.readPurgeAfterHours`
 * ago (read at run time), and of the sub-agent conversations below them (a sub-agent
 * conversation keeps `deleted_at` null when its root is deleted): claims up to
 * {@link READ_PURGE_BATCH} rows at a time as `deleting` (`FOR UPDATE SKIP LOCKED`, so concurrent
 * runs never share a row), deletes each object, then the row. A row whose object delete fails
 * stays `deleting` and is claimed again on the next run. Chat attachments of deleted conversations
 * are not touched. Does nothing without an object store. Returns the number of rows deleted.
 */
// org-filter: deployment-wide cleanup job across all orgs; each claimed row is deleted by its
// own id and handled in its own org (r.org_id)
export async function purgeReadAttachments(
  deps: Pick<AttachmentsDeps, "db" | "storage" | "config" | "log">,
): Promise<number> {
  return asPlatform("deployment-wide cleanup job across all orgs", async () => {
    if (!deps.storage.available) return 0;
    const hours = deps.config.get().attachments.readPurgeAfterHours;
    let deleted = 0;
    const failed: string[] = [];
    for (;;) {
      const claimed = await deps.db
        .updateTable("attachments")
        .set({ status: "deleting" })
        .where(
          "id",
          "in",
          deps.db
            .selectFrom("attachments")
            .select("id")
            .where("purpose", "=", "read")
            .where(
              "conversation_id",
              "in",
              sql<string>`(
                WITH RECURSIVE gone(id, level) AS (
                  SELECT c.id, 0 FROM capybara.conversations c
                  WHERE c.deleted_at < now() - make_interval(hours => ${hours})
                  UNION ALL
                  SELECT c.id, g.level + 1
                  FROM capybara.conversations c JOIN gone g ON c.parent_conversation_id = g.id
                  WHERE c.kind = 'subagent' AND g.level < ${READ_PURGE_TREE_LEVELS}
                )
                SELECT id FROM gone
              )`,
            )
            .$if(failed.length > 0, (q) => q.where("id", "not in", failed))
            .orderBy("created_at")
            .limit(READ_PURGE_BATCH)
            .forUpdate()
            .skipLocked(),
        )
        .returning(["id", "org_id", "object_key"])
        .execute();
      if (claimed.length === 0) return deleted;
      for (const r of claimed) {
        try {
          await deps.storage.kernel(r.org_id).delete(r.object_key);
          await deps.db
            .deleteFrom("attachments")
            .where("id", "=", r.id)
            .where("purpose", "=", "read")
            .execute();
          deleted++;
        } catch (err) {
          failed.push(r.id);
          deps.log.warn("cannot purge read attachment; will retry", {
            orgId: r.org_id,
            attachmentId: r.id,
            err,
          });
        }
      }
      if (claimed.length < READ_PURGE_BATCH) return deleted;
    }
  });
}

/**
 * Deletes expired (`expires_at < now()`) unbound attachments: claims rows as `deleting`
 * (`FOR UPDATE SKIP LOCKED`, so concurrent replicas never overlap), deletes each object, then
 * deletes the row. Rows whose object delete fails remain `deleting` and are retried next run.
 * For skill package uploads, unpacked files under `skills/<id>/` are removed only when no skill
 * version references that prefix. Does nothing without an object store. Returns the deleted count.
 */
// org-filter: deployment-wide cleanup job across all orgs; each claimed row is deleted by its
// own id and handled in its own org (r.org_id)
export async function deleteExpiredAttachments(
  deps: Pick<AttachmentsDeps, "db" | "storage" | "log">,
): Promise<number> {
  return asPlatform("deployment-wide cleanup job across all orgs", async () => {
    if (!deps.storage.available) return 0;
    let deleted = 0;
    const failed: string[] = [];
    for (;;) {
      const claimed = await deps.db
        .updateTable("attachments")
        .set({ status: "deleting" })
        .where(
          "id",
          "in",
          deps.db
            .selectFrom("attachments")
            .select("id")
            .where("conversation_id", "is", null)
            .where("purpose", "in", ["skill-package", "agent-avatar", "read"])
            .where("expires_at", "<", sql<Date>`now()`)
            .$if(failed.length > 0, (q) => q.where("id", "not in", failed))
            .orderBy("expires_at")
            .limit(CLEANUP_BATCH)
            .forUpdate()
            .skipLocked(),
        )
        .returning(["id", "org_id", "object_key", "purpose"])
        .execute();
      if (claimed.length === 0) return deleted;
      for (const r of claimed) {
        try {
          const store = deps.storage.kernel(r.org_id);
          await store.delete(r.object_key);
          if (r.purpose === "skill-package") {
            // delete the unpacked files only when no version references them (a failed or unused upload)
            const prefix = skillFilesPrefix(r.id);
            const used = await deps.db
              .selectFrom("skill_versions")
              .select("skill_id")
              .where("object_prefix", "=", prefix)
              .executeTakeFirst();
            if (!used) await store.deletePrefix(prefix);
          }
          await deps.db
            .deleteFrom("attachments")
            .where("id", "=", r.id)
            .where("conversation_id", "is", null)
            .execute();
          deleted++;
        } catch (err) {
          failed.push(r.id);
          deps.log.warn("cannot delete expired attachment; will retry", {
            orgId: r.org_id,
            attachmentId: r.id,
            err,
          });
        }
      }
      if (claimed.length < CLEANUP_BATCH) return deleted;
    }
  });
}
