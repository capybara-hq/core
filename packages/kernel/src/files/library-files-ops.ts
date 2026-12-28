import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { EventLog } from "../conversations/event-log.js";
import type { LogContentBlock } from "../conversations/events.js";
import { ApiError } from "../errors.js";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { revokeSharesIn } from "../shares/revoke.js";
import {
  afterUploadForm,
  deferred,
  oweBlobDelete,
  oweFileRelease,
  oweStagingDelete,
  stagingObjectKey,
} from "./blob-objects.js";
import type { BlobsService } from "./blobs.service.js";
import {
  CLEANUP_BATCH,
  type FileView,
  fileContentBlock,
  notFound,
  type ReadUpload,
  UPLOAD_COLUMNS,
  type UploadPurpose,
  type UploadRow,
  viewOf,
} from "./library-files.types.js";

type BlobsDep = Pick<BlobsService, "writeVerified" | "settle" | "lockReady" | "ensureFromBytes">;
type OutboxDep = Pick<OutboxService, "add">;
type ConfigDep = Pick<KernelConfigService, "get">;
type EventLogDep = Pick<EventLog, "publishChanged">;

/**
 * Inserts a `ready` upload file on an already locked blob. Null when a deletion claimed the blob
 * (nothing written). Caller must hold a transaction.
 */
export async function insertReadyFile(
  db: KernelDb,
  blobs: BlobsDep,
  orgId: string,
  accountId: string,
  blobId: string,
  f: { name: string; contentType: string; size: number; sha256: string; pages: number | null },
): Promise<FileView | null> {
  const blob = await blobs.lockReady(orgId, blobId);
  if (!blob) return null;
  const id = randomUUID();
  await db.db
    .insertInto("files")
    .values({
      id,
      org_id: orgId,
      account_id: accountId,
      blob_id: blob.id,
      ref_key: blob.objectKey,
      ref_etag: blob.etag,
      name: f.name,
      content_type: f.contentType,
      size: f.size,
      pages: f.pages,
      origin: "upload",
      status: "ready",
      sha256: f.sha256,
      upload_purpose: "library",
      expires_at: null,
    })
    .execute();
  return { id, name: f.name, contentType: f.contentType, size: f.size, status: "ready" };
}

/**
 * Instant upload path: creates a new file on the blob of one of the caller's own files with this
 * sha256, or returns undefined. Caller must hold a transaction.
 */
export async function createFileOnOwnBlob(
  db: KernelDb,
  blobs: BlobsDep,
  config: ConfigDep,
  orgId: string,
  accountId: string,
  input: {
    name: string;
    contentType: string;
    size: number;
    sha256: string;
    purpose: UploadPurpose;
  },
): Promise<FileView | undefined> {
  const trx = db.db;
  const mine = await trx
    .selectFrom("files")
    .innerJoin("blobs", "blobs.id", "files.blob_id")
    .select(["files.blob_id", "files.pages"])
    .where("files.org_id", "=", orgId)
    .where("files.account_id", "=", accountId)
    .where("files.sha256", "=", input.sha256)
    .where("files.content_type", "=", input.contentType)
    .where("files.size", "=", String(input.size))
    .where((eb) =>
      eb.or([
        eb("files.status", "=", "ready"),
        eb.and([eb("files.status", "=", "draft"), eb("files.expires_at", ">", sql<Date>`now()`)]),
      ]),
    )
    .where("blobs.org_id", "=", orgId)
    .where("blobs.status", "=", "ready")
    .limit(1)
    .executeTakeFirst();
  if (!mine?.blob_id) return undefined;
  const blob = await blobs.lockReady(orgId, mine.blob_id);
  if (!blob) return undefined;
  const id = randomUUID();
  const draft = input.purpose === "composer";
  const ttlHours = config.get().attachments.unboundTtlHours;
  await trx
    .insertInto("files")
    .values({
      id,
      org_id: orgId,
      account_id: accountId,
      blob_id: blob.id,
      // the reference the model may see stays this blob's after a later merge
      ref_key: blob.objectKey,
      ref_etag: blob.etag,
      name: input.name,
      content_type: input.contentType,
      size: input.size,
      pages: mine.pages,
      origin: "upload",
      status: draft ? "draft" : "ready",
      sha256: input.sha256,
      upload_purpose: input.purpose,
      expires_at: draft ? sql<Date>`now() + make_interval(hours => ${ttlHours})` : null,
    })
    .execute();
  return {
    id,
    name: input.name,
    contentType: input.contentType,
    size: input.size,
    status: draft ? "draft" : "ready",
  };
}

/**
 * Rejects an upload still in progress: expires it now and owes its staging object's deletion.
 * Caller must hold a transaction.
 */
export async function rejectUpload(
  db: KernelDb,
  outbox: OutboxDep,
  orgId: string,
  accountId: string,
  row: Pick<UploadRow, "id" | "staging_key" | "created_at">,
): Promise<void> {
  const trx = db.db;
  const locked = await trx
    .selectFrom("files")
    .select("status")
    .where("id", "=", row.id)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .forUpdate()
    .executeTakeFirst();
  if (locked?.status !== "uploading") return;
  await trx
    .updateTable("files")
    .set({ expires_at: sql<Date>`now()` })
    .where("id", "=", row.id)
    .where("org_id", "=", orgId)
    .execute();
  await oweStagingDelete(
    outbox,
    orgId,
    row.id,
    row.staging_key ?? stagingObjectKey(row.id),
    deferred(afterUploadForm(row.created_at)),
  );
}

/**
 * Commits finalize inside the caller's transaction: settles the new blob, updates the file row,
 * and owes the staging object's deletion; releases the blob if the upload is no longer in progress.
 */
export async function commitFinalizeUpload(
  db: KernelDb,
  blobs: BlobsDep,
  outbox: OutboxDep,
  config: ConfigDep,
  orgId: string,
  accountId: string,
  row: Pick<UploadRow, "id" | "staging_key" | "upload_purpose" | "created_at">,
  blobId: string,
  read: Pick<ReadUpload, "sha256" | "pages">,
): Promise<FileView | null> {
  const trx = db.db;
  const locked = await trx
    .selectFrom("files")
    .select(UPLOAD_COLUMNS)
    .select(sql<boolean>`expires_at IS NOT NULL AND expires_at <= now()`.as("expired"))
    .where("id", "=", row.id)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .forUpdate()
    .executeTakeFirst();
  if (locked?.status !== "uploading" || locked.expired) {
    await trx
      .updateTable("blobs")
      .set({ status: "deleting" })
      .where("id", "=", blobId)
      .where("org_id", "=", orgId)
      .where("status", "=", "pending")
      .execute();
    await oweBlobDelete(outbox, orgId, blobId, deferred());
    return locked && locked.status !== "uploading" && locked.status !== "deleted"
      ? viewOf(locked)
      : null;
  }
  const blob = await blobs.settle(orgId, blobId, read.sha256);
  const draft = (locked.upload_purpose ?? "composer") === "composer";
  const ttlHours = config.get().attachments.unboundTtlHours;
  await trx
    .updateTable("files")
    .set({
      blob_id: blob.id,
      ref_key: blob.objectKey,
      ref_etag: blob.etag,
      status: draft ? "draft" : "ready",
      sha256: read.sha256,
      pages: read.pages,
      expires_at: draft ? sql<Date>`now() + make_interval(hours => ${ttlHours})` : null,
    })
    .where("id", "=", row.id)
    .where("org_id", "=", orgId)
    .execute();
  await oweStagingDelete(
    outbox,
    orgId,
    row.id,
    locked.staging_key ?? stagingObjectKey(row.id),
    deferred(afterUploadForm(locked.created_at)),
  );
  return viewOf({ ...locked, status: draft ? "draft" : "ready" });
}

/** Discards an unreferenced composer upload (`uploading` or `draft`). Caller must hold a transaction. */
export async function discardFile(
  db: KernelDb,
  outbox: OutboxDep,
  orgId: string,
  accountId: string,
  fileId: string,
): Promise<void> {
  const trx = db.db;
  const row = await trx
    .selectFrom("files")
    .select(UPLOAD_COLUMNS)
    .where("id", "=", fileId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("status", "in", ["uploading", "draft"])
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw notFound();
  const referenced = await trx
    .selectFrom("conversation_files")
    .select("file_id")
    .where("org_id", "=", orgId)
    .where("file_id", "=", fileId)
    .limit(1)
    .executeTakeFirst();
  if (referenced) throw notFound();
  await trx
    .updateTable("files")
    .set({ status: "deleted", deleted_at: sql<Date>`now()`, expires_at: null })
    .where("id", "=", fileId)
    .where("org_id", "=", orgId)
    .execute();
  await oweFileRelease(outbox, orgId, fileId, deferred(afterUploadForm(row.created_at)));
}

/** Expires one batch of past-due `uploading` / `draft` files. Caller must hold a transaction. */
export async function expireFileBatch(
  db: KernelDb,
  outbox: OutboxDep,
  orgId: string,
): Promise<number> {
  const trx = db.db;
  const rows = await trx
    .selectFrom("files")
    .select(UPLOAD_COLUMNS)
    .where("org_id", "=", orgId)
    .where("status", "in", ["uploading", "draft"])
    .where("expires_at", "<", sql<Date>`now()`)
    .orderBy("expires_at")
    .limit(CLEANUP_BATCH)
    .forUpdate()
    .skipLocked()
    .execute();
  if (rows.length === 0) return 0;
  await trx
    .updateTable("files")
    .set({ status: "deleted", deleted_at: sql<Date>`now()`, expires_at: null })
    .where("org_id", "=", orgId)
    .where(
      "id",
      "in",
      rows.map((r) => r.id),
    )
    .execute();
  for (const r of rows) {
    await oweFileRelease(outbox, orgId, r.id, deferred(afterUploadForm(r.created_at)));
  }
  return rows.length;
}

/** Attaches validated unique file ids to a conversation message. Caller must hold a transaction. */
export async function attachFilesForMessage(
  db: KernelDb,
  orgId: string,
  conversationId: string,
  accountId: string,
  unique: readonly string[],
  firstSeq?: number,
): Promise<LogContentBlock[]> {
  const trx = db.db;
  const rows = await trx
    .selectFrom("files")
    .select([
      "id",
      "account_id",
      "name",
      "content_type",
      "size",
      "status",
      sql<boolean>`expires_at IS NOT NULL AND expires_at <= now()`.as("expired"),
    ])
    .where("org_id", "=", orgId)
    .where("id", "in", unique)
    .orderBy("id")
    .forUpdate()
    .execute();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const blocks: LogContentBlock[] = [];
  const drafts: string[] = [];
  for (const id of unique) {
    const r = byId.get(id);
    if (
      !r ||
      r.account_id !== accountId ||
      r.status === "deleted" ||
      (r.status !== "ready" && r.expired)
    ) {
      const message = `File ${id} not found or expired`;
      throw new ApiError("file.not_found", message, [{ path: "files", message, fileId: id }]);
    }
    if (r.status === "uploading") {
      const message = `File ${id} has not been finalized`;
      throw new ApiError("file.not_ready", message, [{ path: "files", message, fileId: id }]);
    }
    if (r.status === "draft") drafts.push(id);
    blocks.push(
      fileContentBlock({ id, name: r.name, contentType: r.content_type, size: Number(r.size) }),
    );
  }
  if (drafts.length > 0) {
    await trx
      .updateTable("files")
      .set({
        status: "ready",
        expires_at: null,
        source_conversation_id: sql<string>`coalesce(source_conversation_id, ${conversationId})`,
      })
      .where("org_id", "=", orgId)
      .where("id", "in", drafts)
      .execute();
  }
  await trx
    .insertInto("conversation_files")
    .values(
      unique.map((fileId) => ({
        conversation_id: conversationId,
        file_id: fileId,
        org_id: orgId,
        role: "attached" as const,
        first_seq: firstSeq ?? null,
      })),
    )
    // a file the conversation delivered and the person now sends into it becomes `attached`
    // (FetchAttachment copies only those); a repeated attachment keeps its first reference
    .onConflict((oc) =>
      oc
        .columns(["conversation_id", "file_id"])
        .doUpdateSet({ role: "attached" })
        .where("conversation_files.role", "=", "delivered"),
    )
    .execute();
  return blocks;
}

/** Deletes one of the account's ready files, revokes its shares, and notifies conversations. */
export async function deleteLibraryFile(
  db: KernelDb,
  eventLog: EventLogDep,
  orgId: string,
  accountId: string,
  fileId: string,
): Promise<void> {
  const trx = db.db;
  const row = await trx
    .selectFrom("files")
    .select("id")
    .where("id", "=", fileId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("status", "=", "ready")
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw notFound();
  await trx
    .updateTable("files")
    .set({ status: "deleted", deleted_at: sql<Date>`now()`, expires_at: null })
    .where("id", "=", fileId)
    .where("org_id", "=", orgId)
    .execute();
  await revokeSharesIn(trx, { orgId, fileIds: [fileId] }, "file_deleted");
  const refs = await trx
    .selectFrom("conversation_files")
    .select("conversation_id")
    .where("org_id", "=", orgId)
    .where("file_id", "=", fileId)
    .execute();
  for (const r of refs) {
    afterCommit(() => eventLog.publishChanged(r.conversation_id, "files"));
  }
}
