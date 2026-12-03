import type { ObjectStore } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";
import { sql } from "kysely";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { StorageModule } from "../storage/storage.module.js";
import { StorageService } from "../storage/storage.service.js";

/**
 * Blob and staging objects of the file library (file library spec §1, §3 and its builder
 * amendment), all relative to the org's kernel prefix (`kernel/<orgId>/`): every blob the kernel
 * writes is `blobs/<blobId>` (a key no upload form can write; a delivery's bytes and a finalized
 * upload's verified copy alike), and an upload stages at `uploads/<fileId>` (a migrated upload kept
 * its old key in `files.staging_key`). A staging object is never a blob. Deleting either kind is
 * owed through the outbox by the transaction that stops using it; the handlers re-read the rows.
 */

/** The object key of a blob the kernel writes, relative to the org prefix. */
export const blobObjectKey = (blobId: string): string => `blobs/${blobId}`;

/** The staging key a new upload is presigned to, relative to the org prefix. */
export const stagingObjectKey = (fileId: string): string => `uploads/${fileId}`;

/**
 * How long a presigned upload form stays valid (seconds). Within it the uploader can write the
 * staging object again; finalize copies the verified bytes to a kernel-owned key, so that only
 * ever changes the uploader's own staging object.
 */
export const FILE_UPLOAD_TTL_SECONDS = 300;

/**
 * Slack added to a form's lifetime before an owed deletion of its staging object runs, so a form
 * used again just before it expires cannot leave an object behind the deletion.
 */
const FORM_SLACK_SECONDS = 60;

/** When an owed deletion of a file's staging object may run: after its upload form expired. */
export function afterUploadForm(fileCreatedAt: Date): Date | undefined {
  const at = fileCreatedAt.getTime() + (FILE_UPLOAD_TTL_SECONDS + FORM_SLACK_SECONDS) * 1000;
  return at > Date.now() ? new Date(at) : undefined;
}

/** The maintenance job that deletes one blob in `deleting` status (its object, then its row). */
export const BLOB_DELETE_JOB = "blob-delete";
/** The maintenance job that deletes one upload's staging object no blob adopted. */
export const FILE_STAGING_DELETE_JOB = "file-staging-delete";

/**
 * The maintenance job that releases what a dropped upload held (a discard, the draft cleanup): its
 * staging object, or its blob when nothing else points at it. Deferred and owed for every dropped
 * upload alike, so the request that drops it does the same work whatever the org holds.
 */
export const FILE_RELEASE_JOB = "file-release";

/** Deterministic outbox / BullMQ id of a dropped upload's release (no `:`). */
export const fileReleaseJobId = (fileId: string): string => `file-release-${fileId}`;

/**
 * How long after now a deferred job owed by a request runs: never due within the request, so no
 * outbox fast path runs while the caller waits (its timing would depend on what the job found).
 */
export const DEFERRED_JOB_DELAY_MS = 60_000;

/** The run time of a job a request owes: {@link DEFERRED_JOB_DELAY_MS} from now at the earliest. */
export function deferred(at?: Date): Date {
  const min = Date.now() + DEFERRED_JOB_DELAY_MS;
  return at !== undefined && at.getTime() > min ? at : new Date(min);
}

/** Deterministic outbox / BullMQ id of a blob's deletion (no `:`). */
export const blobDeleteJobId = (blobId: string): string => `blob-delete-${blobId}`;
/** Deterministic outbox / BullMQ id of a staging object's deletion (no `:`). */
export const fileStagingDeleteJobId = (fileId: string): string => `file-staging-delete-${fileId}`;

/** The data of a {@link BLOB_DELETE_JOB}. */
export interface BlobDeleteData {
  orgId: string;
  blobId: string;
}

/** The data of a {@link FILE_RELEASE_JOB}. */
export interface FileReleaseData {
  orgId: string;
  fileId: string;
}

/** The data of a {@link FILE_STAGING_DELETE_JOB}. */
export interface FileStagingDeleteData {
  orgId: string;
  fileId: string;
  objectKey: string;
}

/** Owes the deletion of a blob already set to `deleting`, in the caller's transaction. */
export async function oweBlobDelete(
  outbox: Pick<OutboxService, "add">,
  orgId: string,
  blobId: string,
  runAt?: Date,
): Promise<void> {
  const data: BlobDeleteData = { orgId, blobId };
  await outbox.add({
    queue: MAINTENANCE_QUEUE_NAME,
    name: BLOB_DELETE_JOB,
    jobId: blobDeleteJobId(blobId),
    data,
    orgId,
    ...(runAt !== undefined && { runAt }),
  });
}

/** Owes the deferred release of a dropped upload, in the caller's transaction. */
export async function oweFileRelease(
  outbox: Pick<OutboxService, "add">,
  orgId: string,
  fileId: string,
  runAt: Date,
): Promise<void> {
  const data: FileReleaseData = { orgId, fileId };
  await outbox.add({
    queue: MAINTENANCE_QUEUE_NAME,
    name: FILE_RELEASE_JOB,
    jobId: fileReleaseJobId(fileId),
    data,
    orgId,
    runAt,
  });
}

/** Owes the deletion of a file's staging object, in the caller's transaction. */
export async function oweStagingDelete(
  outbox: Pick<OutboxService, "add">,
  orgId: string,
  fileId: string,
  objectKey: string,
  runAt?: Date,
): Promise<void> {
  const data: FileStagingDeleteData = { orgId, fileId, objectKey };
  await outbox.add({
    queue: MAINTENANCE_QUEUE_NAME,
    name: FILE_STAGING_DELETE_JOB,
    jobId: fileStagingDeleteJobId(fileId),
    data,
    orgId,
    ...(runAt !== undefined && { runAt }),
  });
}

/**
 * Runs the {@link BLOB_DELETE_JOB} and {@link FILE_STAGING_DELETE_JOB} jobs (the maintenance
 * processor dispatches them here). Delivered twice, each is harmless: deleting a missing object is
 * a no-op and the rows are read again first.
 *
 * - A staging object is deleted only when the key is the file's own staging key, the file is no
 *   longer an upload in progress, and no blob of the org names that key (a blob adopted it).
 * - A blob is deleted only while its row is `deleting` and no file or share points at it, checked
 *   under `FOR UPDATE` on the blob row, which the same transaction sets `gone` (so nothing, the
 *   blob sweep's restore included, ever takes it for live bytes again); then its object goes, then
 *   its row. A retry after a failed object delete finds it `gone` and goes on (references checked
 *   again). The invariant that
 *   makes the check final: every transaction that inserts or moves a reference to a blob (a file
 *   row, a share, a repoint) first calls `BlobsService.lockReady`, which locks the blob `FOR SHARE`
 *   and requires `ready`, so once a `deleting` blob is seen unreferenced under the lock, nothing can
 *   point at it again. A blob still referenced is left alone and logged: nothing turns a
 *   referenced blob into `deleting`, so that is a bug to look at, never bytes to drop.
 */
@Injectable()
export class BlobObjects {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(StorageService)
    private readonly storage: Pick<StorageService, "kernel" | "verifyErasureObjects">,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
  ) {}

  /**
   * Releases what a dropped (`deleted`) upload held: without a blob, its staging object (as
   * {@link deleteStaging} does); with one, the blob when no other file or share points at it,
   * checked under `FOR UPDATE` on the blob (a new reference passes `BlobsService.lockReady`, so it
   * either committed first and is seen, or finds the blob `deleting`): the file lets go of it, the
   * blob becomes `deleting` and its deletion is owed. A file not `deleted` is left alone.
   */
  async releaseFile(data: FileReleaseData): Promise<void> {
    const staging = await this.releaseBlob(data);
    if (staging !== null) {
      await this.deleteStaging({ orgId: data.orgId, fileId: data.fileId, objectKey: staging });
    }
  }

  /**
   * The transaction of {@link releaseFile}: the staging key to delete when the file has no blob,
   * else null (the blob released, or kept because something else points at it).
   */
  @Transactional()
  async releaseBlob(data: FileReleaseData): Promise<string | null> {
    const trx = this.db.db;
    const file = await trx
      .selectFrom("files")
      .select(["status", "blob_id", "staging_key"])
      .where("id", "=", data.fileId)
      .where("org_id", "=", data.orgId)
      .forUpdate()
      .executeTakeFirst();
    if (file?.status !== "deleted") return null;
    if (file.blob_id === null) return file.staging_key ?? stagingObjectKey(data.fileId);
    const blob = await trx
      .selectFrom("blobs")
      .select(["id", "status"])
      .where("id", "=", file.blob_id)
      .where("org_id", "=", data.orgId)
      .forUpdate()
      .executeTakeFirst();
    if (blob?.status !== "ready") return null;
    const otherFile = await trx
      .selectFrom("files")
      .select("id")
      .where("org_id", "=", data.orgId)
      .where("blob_id", "=", blob.id)
      .where("id", "<>", data.fileId)
      .limit(1)
      .executeTakeFirst();
    const share = await trx
      .selectFrom("file_shares")
      .select("id")
      .where("org_id", "=", data.orgId)
      .where("blob_id", "=", blob.id)
      .limit(1)
      .executeTakeFirst();
    if (otherFile || share) return null;
    await trx
      .updateTable("files")
      .set({ blob_id: null })
      .where("id", "=", data.fileId)
      .where("org_id", "=", data.orgId)
      .execute();
    await trx
      .updateTable("blobs")
      .set({ status: "deleting" })
      .where("id", "=", blob.id)
      .where("org_id", "=", data.orgId)
      .execute();
    await oweBlobDelete(this.outbox, data.orgId, blob.id);
    return null;
  }

  /** Deletes one staging object; see the class comment. */
  async deleteStaging(
    data: FileStagingDeleteData,
    store?: Pick<ObjectStore, "delete">,
  ): Promise<void> {
    const file = await this.db
      .selectFrom("files")
      .select([
        "status",
        "staging_key",
        sql<boolean>`expires_at IS NOT NULL AND expires_at <= now()`.as("expired"),
      ])
      .where("id", "=", data.fileId)
      .where("org_id", "=", data.orgId)
      .executeTakeFirst();
    const ownKey =
      data.objectKey === stagingObjectKey(data.fileId) ||
      (file !== undefined && file.staging_key === data.objectKey);
    if (!ownKey) {
      // never delete anything outside the file's own staging key, whatever the job data says
      throw new Error(`file-staging-delete: unexpected object key for file ${data.fileId}`);
    }
    // an upload still in progress may yet be finalized
    if (file?.status === "uploading" && !file.expired) return;
    // a backstop, not a path: finalize never adopts a staging object, and migrated blobs keep keys
    // no staging row names; still, a key some blob uses is never deleted from here
    const adopted = await this.db
      .selectFrom("blobs")
      .select("id")
      .where("org_id", "=", data.orgId)
      .where("object_key", "=", data.objectKey)
      .executeTakeFirst();
    if (adopted) return;
    await this.deleteObject(data.orgId, data.objectKey, store);
  }

  /** Deletes one `deleting` blob, its object first; see the class comment. */
  async deleteBlob(data: BlobDeleteData, store?: Pick<ObjectStore, "delete">): Promise<void> {
    const key = await this.claimUnreferenced(data);
    if (key === null) return;
    await this.deleteObject(data.orgId, key, store);
    await this.dropRow(data);
  }

  private async deleteObject(orgId: string, key: string, store?: Pick<ObjectStore, "delete">) {
    if (store) return store.delete(key);
    const { erasureEnabled, destructiveEnabled } = this.config.get().retention;
    if (erasureEnabled && destructiveEnabled) {
      const fenced = await this.db
        .selectFrom("orgs")
        .leftJoin("data_erasure_requests", (join) =>
          join
            .onRef("data_erasure_requests.org_id", "=", "orgs.id")
            .on("data_erasure_requests.kind", "=", "org")
            .on("data_erasure_requests.stage", "!=", "done"),
        )
        .select(
          sql<string | null>`data_erasure_requests.progress ->> 'storageIdentity'`.as("identity"),
        )
        .where("orgs.id", "=", orgId)
        .where("orgs.deleted_at", "is not", null)
        .executeTakeFirst();
      if (fenced) {
        if (!fenced.identity) throw new Error("Object storage provider is unverified for erasure");
        return this.storage.verifyErasureObjects(orgId, fenced.identity, (target) =>
          target.delete(key),
        );
      }
    }
    return this.storage.kernel(orgId).delete(key);
  }

  /**
   * Under `FOR UPDATE` on the blob: when it is `deleting` (or `gone`: a retry) and nothing points
   * at it, sets it `gone` and returns its object key; else null (logged when it is still
   * referenced).
   */
  @Transactional()
  async claimUnreferenced(data: BlobDeleteData): Promise<string | null> {
    const trx = this.db.db;
    const blob = await trx
      .selectFrom("blobs")
      .select(["status", "object_key"])
      .where("id", "=", data.blobId)
      .where("org_id", "=", data.orgId)
      .forUpdate()
      .executeTakeFirst();
    if (blob?.status !== "deleting" && blob?.status !== "gone") return null;
    // org-filter: deployment-wide a legacy foreign reference can point at this globally unique id.
    const referenced = await asPlatform(
      "check all orgs before deleting a shared blob's bytes",
      () =>
        sql`SELECT FROM capybara.files WHERE blob_id = ${data.blobId}
        UNION ALL SELECT FROM capybara.file_shares WHERE blob_id = ${data.blobId} LIMIT 1`.execute(
          trx,
        ),
    );
    if (referenced.rows.length) {
      this.log.warn("a blob marked for deletion is still referenced; keeping it", { ...data });
      return null;
    }
    await trx
      .updateTable("blobs")
      .set({ status: "gone" })
      .where("id", "=", data.blobId)
      .where("org_id", "=", data.orgId)
      .execute();
    return blob.object_key;
  }

  /** The last step of {@link deleteBlob}: the row, while it is `gone` and nothing points at it. */
  @Transactional()
  async dropRow(data: BlobDeleteData): Promise<void> {
    await this.db.db
      .deleteFrom("blobs")
      .where("id", "=", data.blobId)
      .where("org_id", "=", data.orgId)
      .where("status", "=", "gone")
      .where((eb) =>
        eb.and([
          eb.not(
            eb.exists(
              eb
                .selectFrom("files")
                .select("files.id")
                .where("files.org_id", "=", data.orgId)
                .whereRef("files.blob_id", "=", "blobs.id"),
            ),
          ),
          eb.not(
            eb.exists(
              eb
                .selectFrom("file_shares")
                .select("file_shares.id")
                .where("file_shares.org_id", "=", data.orgId)
                .whereRef("file_shares.blob_id", "=", "blobs.id"),
            ),
          ),
        ]),
      )
      .execute();
  }
}

/** {@link BlobObjects} for the maintenance worker (storage and the database only). */
@Module({ imports: [StorageModule], providers: [BlobObjects], exports: [BlobObjects] })
export class BlobObjectsModule {}
