import type { ObjectStore } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { afterUploadForm, type BlobObjects, stagingObjectKey } from "../files/blob-objects.js";
import { blobUnreferenced } from "../files/blob-references.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";

export const accountFileIntentSchema = z.object({
  phase: z.enum(["staging", "release", "objects"]),
  orgId: z.string().min(1),
  kind: z.enum(["file", "share"]),
  id: z.string().min(1),
  inaccessibleAt: z.iso.datetime(),
  uploadUntil: z.iso.datetime().nullable(),
  stagingKey: z.string().min(1).nullable(),
  blob: z.object({ id: z.string().min(1), key: z.string().min(1) }).nullable(),
});
export type AccountFileIntent = z.infer<typeof accountFileIntentSchema>;
type Result = { done?: true; blocked?: string; intent?: AccountFileIntent; external?: true };
type Candidate = {
  id: string;
  blob_id: string | null;
  staging_key: string | null;
  file_origin: string | null;
  created_at: Date;
  inaccessible_at: Date | null;
  ref_key: string | null;
};

// Capture every object key before a revoked share or soft-deleted file becomes sweepable.
// An old deleted file may have already lost its blob. Never infer an exclusive key from its hash.
async function capture(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  disabledSince: Date,
): Promise<Result> {
  const share =
    await sql<Candidate>`SELECT id::text,blob_id,revoked_at AS inaccessible_at,created_at,
    NULL::text AS staging_key,NULL::text AS file_origin,NULL::text AS ref_key FROM capybara.file_shares
    WHERE org_id=${orgId} AND created_by=${accountId} ORDER BY id LIMIT 1 FOR UPDATE`.execute(db);
  const kind = share.rows.length ? "share" : "file";
  const item =
    share.rows[0] ??
    (
      await sql<Candidate>`SELECT id,blob_id,deleted_at AS inaccessible_at,created_at,
    staging_key,origin AS file_origin,ref_key FROM capybara.files
    WHERE org_id=${orgId} AND account_id=${accountId} ORDER BY id LIMIT 1 FOR UPDATE`.execute(db)
    ).rows[0];
  if (!item) return { done: true };
  const blob =
    item.blob_id === null
      ? null
      : await db
          .selectFrom("blobs")
          .select(["id", "object_key"])
          .where("org_id", "=", orgId)
          .where("id", "=", item.blob_id)
          .forUpdate()
          .executeTakeFirst();
  if (item.blob_id !== null && !blob) return { blocked: "account-file-blob-owner" };
  if (item.ref_key && item.ref_key !== blob?.object_key)
    return { blocked: "account-file-historical-object" };
  const now = new Date();
  if (kind === "file") {
    await db
      .updateTable("files")
      .set({ status: "deleted", deleted_at: item.inaccessible_at ?? now })
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("id", "=", item.id)
      .execute();
  } else {
    await sql`UPDATE capybara.file_shares SET revoked_at=coalesce(revoked_at,${now}),
      revoke_reason=coalesce(revoke_reason,'member_offboarded'),updated_at=now()
      WHERE org_id=${orgId} AND id=${item.id} AND created_by=${accountId}`.execute(db);
  }
  const stagingKey =
    item.file_origin === "upload" ? (item.staging_key ?? stagingObjectKey(item.id)) : null;
  return {
    intent: {
      orgId,
      id: item.id,
      kind,
      phase: stagingKey ? "staging" : "release",
      // Share opens recheck the creator's active account on every request. A library file
      // also becomes inaccessible to the disabled owner, even before we set its tombstone.
      inaccessibleAt: new Date(
        Math.max(
          item.created_at.getTime(),
          Math.min(disabledSince.getTime(), (item.inaccessible_at ?? now).getTime()),
        ),
      ).toISOString(),
      uploadUntil: stagingKey ? (afterUploadForm(item.created_at)?.toISOString() ?? null) : null,
      stagingKey,
      blob: blob ? { id: blob.id, key: blob.object_key } : null,
    },
  };
}

async function releaseAccountFileRecord(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  prior: AccountFileIntent,
): Promise<Result | null> {
  const blob = prior.blob;
  const before = await db
    .selectFrom("files")
    .select(["id", "account_id", "status", "blob_id"])
    .where("org_id", "=", orgId)
    .where("id", "=", prior.id)
    .forUpdate()
    .executeTakeFirst();
  if (
    before &&
    (before.account_id !== accountId ||
      before.status !== "deleted" ||
      (before.blob_id !== null && before.blob_id !== blob?.id))
  )
    return { blocked: "account-file-changed" };
  // org-filter: deployment-wide reads protect detached associations and cross-org foreign keys
  const refs = await asPlatform("verify incoming account file references", () =>
    sql<{ conversation: boolean; share: boolean }>`
      SELECT EXISTS(SELECT FROM capybara.conversation_files WHERE file_id=${prior.id}) AS conversation,
        EXISTS(SELECT FROM capybara.file_shares WHERE source_file_id=${prior.id}) AS share`.execute(
      db,
    ),
  );
  if (refs.rows[0]?.conversation) return { blocked: "account-file-conversations" };
  if (refs.rows[0]?.share) {
    // A snapshot owns its own blob. Detaching its source pointer preserves the recipient's copy.
    // A different org or a share without an intact snapshot needs a separate disposition.
    const result = await sql`UPDATE capybara.file_shares SET source_file_id=NULL WHERE id IN (
        SELECT s.id FROM capybara.file_shares s JOIN capybara.blobs b ON b.id=s.blob_id AND b.org_id=s.org_id
        WHERE s.org_id=${orgId} AND s.source_file_id=${prior.id} AND s.created_by<>${accountId}
          AND b.status='ready' ORDER BY s.id LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE OF s)`.execute(
      db,
    );
    if (result.numAffectedRows) return { intent: prior };
    return { blocked: "account-file-surviving-share" };
  }
  await db
    .deleteFrom("files")
    .where("org_id", "=", orgId)
    .where("id", "=", prior.id)
    .where("account_id", "=", accountId)
    .where("status", "=", "deleted")
    .execute();
  return null;
}

async function releaseAccountShareRecord(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  prior: AccountFileIntent,
): Promise<Result | null> {
  const blob = prior.blob;
  const before = await db
    .selectFrom("file_shares")
    .select(["created_by", "blob_id", "revoked_at"])
    .where("id", "=", prior.id)
    .where("org_id", "=", orgId)
    .forUpdate()
    .executeTakeFirst();
  if (
    before &&
    (before.created_by !== accountId ||
      !before.revoked_at ||
      (before.blob_id !== null && before.blob_id !== blob?.id))
  )
    return { blocked: "account-share-changed" };
  await db
    .deleteFrom("file_shares")
    .where("org_id", "=", orgId)
    .where("id", "=", prior.id)
    .where("created_by", "=", accountId)
    .where("revoked_at", "is not", null)
    .execute();
  return null;
}

export async function accountFileBatch(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  cutoff: Date,
  prior?: AccountFileIntent,
): Promise<Result> {
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId || (prior && prior.orgId !== orgId))
    return { blocked: "account-file-scope" };
  const fenced = await db
    .selectFrom("accounts")
    .select(["id", "updated_at"])
    .where("id", "=", accountId)
    .where("status", "=", "disabled")
    .where("erasure_requested", "=", true)
    .forUpdate()
    .executeTakeFirst();
  if (!fenced) return { blocked: "account-fence" };
  if (!prior) return capture(db, orgId, accountId, fenced.updated_at);
  if (new Date(prior.inaccessibleAt) > cutoff) return { blocked: "account-file-recovery-hold" };
  if (prior.uploadUntil && Date.parse(prior.uploadUntil) > Date.now())
    return { blocked: "account-file-upload-window" };
  if (prior.phase !== "release") return { intent: prior, external: true };
  const blob = prior.blob;
  const record =
    blob &&
    (await db
      .selectFrom("blobs")
      .select(["id", "org_id", "object_key", "status"])
      .where("org_id", "=", orgId)
      .where("id", "=", blob.id)
      .forUpdate()
      .executeTakeFirst());
  if (record && (record.object_key !== blob?.key || record.status === "pending"))
    return { blocked: "account-file-blob-state" };
  const released =
    prior.kind === "file"
      ? await releaseAccountFileRecord(db, orgId, accountId, prior)
      : await releaseAccountShareRecord(db, orgId, accountId, prior);
  if (released) return released;
  if (!blob) return { intent: { ...prior, phase: "objects", blob: null }, external: true };
  // org-filter: deployment-wide verification of incoming blob FKs before releasing exclusive bytes
  const invalid = await asPlatform("verify blob references belong to the same org", () =>
    sql`
    SELECT FROM capybara.files WHERE org_id<>${orgId} AND blob_id=${blob.id}
    UNION ALL SELECT FROM capybara.file_shares WHERE org_id<>${orgId} AND blob_id=${blob.id} LIMIT 1`.execute(
      db,
    ),
  );
  if (invalid.rows.length) return { blocked: "account-file-cross-org-blob" };
  if (record) {
    const exclusive = await db
      .selectFrom("blobs")
      .select("id")
      .where("id", "=", blob.id)
      .where("org_id", "=", orgId)
      .where(blobUnreferenced(orgId))
      .executeTakeFirst();
    if (!exclusive) return { intent: { ...prior, phase: "objects", blob: null }, external: true };
    if (record.status === "ready")
      await db
        .updateTable("blobs")
        .set({ status: "deleting" })
        .where("id", "=", blob.id)
        .where("org_id", "=", orgId)
        .execute();
  }
  return { intent: { ...prior, phase: "objects" }, external: true };
}

// Run only for a committed intent. Storage calls stay outside the progress transaction.
export async function verifyAccountFileObjects(
  store: Pick<ObjectStore, "head" | "delete">,
  objects: Pick<BlobObjects, "deleteBlob" | "deleteStaging">,
  intent: AccountFileIntent,
): Promise<void> {
  if (intent.phase === "staging" && intent.stagingKey) {
    if (intent.uploadUntil && Date.parse(intent.uploadUntil) > Date.now())
      throw new Error("File upload window is open");
    if (await store.head(intent.stagingKey)) {
      await objects.deleteStaging(
        {
          orgId: intent.orgId,
          fileId: intent.id,
          objectKey: intent.stagingKey,
        },
        store,
      );
      if (await store.head(intent.stagingKey))
        throw new Error("File staging cleanup remains unverified");
    }
    return;
  }
  if (intent.phase !== "objects")
    throw new Error("Account file intent is not ready for object verification");
  if (intent.blob) {
    await objects.deleteBlob({ orgId: intent.orgId, blobId: intent.blob.id }, store);
    if (await store.head(intent.blob.key))
      throw new Error("Exclusive file blob cleanup remains unverified");
  }
}
