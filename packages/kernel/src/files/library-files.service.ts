import { randomUUID } from "node:crypto";
import { MEDIA_LIMITS, type ObjectStore } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import {
  countPdfPages,
  normalizeContentType,
  sniffMatches,
} from "../conversations/attachments.service.js";
import { EventLog } from "../conversations/event-log.js";
import type { LogContentBlock } from "../conversations/events.js";
import { isImageContentType } from "../conversations/media-types.js";
import { ApiError } from "../errors.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { StorageService } from "../storage/storage.service.js";
import { FILE_UPLOAD_TTL_SECONDS, stagingObjectKey } from "./blob-objects.js";
import { BlobsService } from "./blobs.service.js";
import {
  ADD_BLOB_ATTEMPTS,
  type CreatedFile,
  FINALIZE_SLOTS,
  FileBlobClaimedError,
  type FileLimits,
  type FileView,
  LocalSlots,
  MAX_PENDING_FILES,
  notFound,
  type ReadUpload,
  readUploadStream,
  SNIFF_BYTES,
  UPLOAD_COLUMNS,
  type UploadPurpose,
  type UploadRow,
  viewOf,
} from "./library-files.types.js";
import {
  attachFilesForMessage,
  commitFinalizeUpload,
  createFileOnOwnBlob,
  deleteLibraryFile,
  discardFile,
  expireFileBatch,
  insertReadyFile,
  rejectUpload,
} from "./library-files-ops.js";

export type { FileOrigin, FileStatus } from "../db/kernel-schema.js";
export {
  type CreatedFile,
  FileBlobClaimedError,
  type FileLimits,
  type FileView,
  fileContentBlock,
  MAX_PENDING_FILES,
  type UploadPurpose,
} from "./library-files.types.js";

/**
 * The files of the file library (file library spec §2–§4 with the builder amendment of §3):
 * account-owned rows over blobs.
 *
 * Uploading: `create` admits the upload and, unless the caller already holds the same bytes in a
 * file of their own, inserts an `uploading` row (with the declared sha256 and the purpose) before
 * presigning `uploads/<fileId>`. `finalize` checks the staging object (size, type, signature, PDF
 * pages), reads it whole, compares its sha256 with the declared one, copies the verified bytes to a
 * kernel-owned blob (`blobs/<blobId>`, intent first) and settles that blob in one transaction
 * ({@link BlobsService.settle}); the staging object's deletion is always owed. No form can write a
 * blob's key, and every branch does the same work, so nothing the caller can observe depends on
 * whether another account stored the same bytes. `discard` drops a composer upload before it is
 * sent; expired uploads and drafts go with {@link expireBatch}.
 *
 * Sending: {@link attachForMessage} turns the sender's drafts into `ready` files and records the
 * conversation's reference, in the message's transaction. No process state.
 */
@Injectable()
export class LibraryFilesService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(StorageService)
    private readonly storage: Pick<StorageService, "available" | "assertAvailable" | "kernel">,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(BlobsService)
    private readonly blobs: Pick<
      BlobsService,
      "writeVerified" | "settle" | "lockReady" | "ensureFromBytes"
    >,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    /** The `files` change of the conversations that referred to a deleted file. */
    @Inject(EventLog) private readonly eventLog: Pick<EventLog, "publishChanged">,
  ) {}

  /** This replica's bound on finalizes reading and copying at once ({@link LocalSlots}). */
  private readonly finalizeSlots = new LocalSlots(FINALIZE_SLOTS);

  /** The upload limits under the current config (needs no object store). */
  limits(): FileLimits {
    const cfg = this.config.get().attachments;
    return {
      types: [...cfg.allowedTypes],
      extensions: [...cfg.allowedExtensions],
      maxBytes: Math.min(cfg.maxBytes, MEDIA_LIMITS.documentBytes),
      imageMaxBytes: Math.min(cfg.maxBytes, MEDIA_LIMITS.imageBytes),
      maxPerMessage: cfg.maxPerMessage,
      requestMediaBytes: cfg.requestMediaBytes,
      available: this.storage.available,
    };
  }

  /** One file's size limit: the configured `maxBytes`, an image also `MEDIA_LIMITS.imageBytes`. */
  limitFor(contentType: string): number {
    return Math.min(
      this.config.get().attachments.maxBytes,
      isImageContentType(contentType) ? MEDIA_LIMITS.imageBytes : MEDIA_LIMITS.documentBytes,
    );
  }

  /**
   * Starts an upload. Admission: a type outside `attachments.allowedTypes` ->
   * `file.type_not_allowed`; over the size limit -> `file.too_large`; {@link MAX_PENDING_FILES}
   * unfinished files (`uploading` + `draft`) of the account in the org -> `file.too_many_pending`
   * (a soft cap); no object store -> `storage.unavailable`.
   */
  async create(
    orgId: string,
    accountId: string,
    input: {
      name: string;
      contentType: string;
      size: number;
      sha256: string;
      purpose: UploadPurpose;
    },
  ): Promise<CreatedFile> {
    this.storage.assertAvailable();
    const contentType = await this.admit(orgId, accountId, input);
    const instant = await this.createOnOwnBlob(orgId, accountId, { ...input, contentType });
    if (instant) return { file: instant, upload: null, expiresAt: null };
    const id = randomUUID();
    const ttlHours = this.config.get().attachments.unboundTtlHours;
    await this.db
      .insertInto("files")
      .values({
        id,
        org_id: orgId,
        account_id: accountId,
        blob_id: null,
        name: input.name,
        content_type: contentType,
        size: input.size,
        origin: "upload",
        status: "uploading",
        sha256: input.sha256,
        upload_purpose: input.purpose,
        expires_at: sql<Date>`now() + make_interval(hours => ${ttlHours})`,
      })
      .execute();
    const upload = await this.storage.kernel(orgId).presignPut(stagingObjectKey(id), {
      contentType,
      maxSize: input.size,
      ttlSeconds: FILE_UPLOAD_TTL_SECONDS,
    });
    return {
      file: { id, name: input.name, contentType, size: input.size, status: "uploading" },
      upload,
      expiresAt: new Date(Date.now() + FILE_UPLOAD_TTL_SECONDS * 1000).toISOString(),
    };
  }

  /** The admission checks of {@link create}; returns the normalized content type. */
  private async admit(
    orgId: string,
    accountId: string,
    input: { contentType: string; size: number },
  ): Promise<string> {
    const contentType = this.admitType(input);
    const pending = await this.db
      .selectFrom("files")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("status", "in", ["uploading", "draft"])
      .executeTakeFirst();
    if (Number(pending?.n ?? 0) >= MAX_PENDING_FILES) {
      throw new ApiError(
        "file.too_many_pending",
        `Too many unfinished uploads (at most ${MAX_PENDING_FILES}); send, remove or wait for them first`,
      );
    }
    return contentType;
  }

  /** The type and size checks of an upload; returns the normalized content type. */
  private admitType(input: { contentType: string; size: number }): string {
    const contentType = normalizeContentType(input.contentType);
    if (!this.config.get().attachments.allowedTypes.includes(contentType)) {
      throw new ApiError(
        "file.type_not_allowed",
        `File type ${JSON.stringify(contentType)} is not allowed`,
      );
    }
    const limit = this.limitFor(contentType);
    if (input.size > limit) {
      throw new ApiError(
        "file.too_large",
        `File is ${input.size} bytes, over the limit of ${limit} bytes`,
      );
    }
    return contentType;
  }

  /**
   * The owner of a library file of the org that is not deleted, or null (no such file: a `read`
   * copy, another org's id). A file has one owner (file library spec §2).
   */
  async ownerOf(orgId: string, fileId: string): Promise<string | null> {
    const row = await this.db
      .selectFrom("files")
      .select("account_id")
      .where("id", "=", fileId)
      .where("org_id", "=", orgId)
      .where("status", "<>", "deleted")
      .executeTakeFirst();
    return row?.account_id ?? null;
  }

  /**
   * Adds bytes the kernel already holds (a conversation file the `Platform` tool resolved, never
   * another account's library file: the caller refuses those) to the account's library as an
   * upload, `ready` at once.
   */
  async addFromBytes(
    orgId: string,
    accountId: string,
    input: {
      /** The id the bytes were referenced by. */
      referencedId?: string;
      /** The referenced file's name. */
      name: string;
      /** The name the new entry takes instead of {@link name}. */
      rename?: string;
      contentType: string;
      bytes: Uint8Array;
      sha256: string;
      signal?: AbortSignal;
    },
  ): Promise<FileView & { existing: boolean }> {
    const name = input.rename ?? input.name;
    const fromReferenced = await this.addFromOwnReferenced(orgId, accountId, name, input);
    if (fromReferenced) return fromReferenced;
    this.storage.assertAvailable();
    const size = input.bytes.byteLength;
    const contentType = this.admitType({ contentType: input.contentType, size });
    if (!sniffMatches(contentType, input.bytes.subarray(0, SNIFF_BYTES))) {
      throw new ApiError("file.type_not_allowed", `File content is not ${contentType}`);
    }
    // two concurrent calls may both miss this and insert one entry each: benign, both are valid
    // files of the account on the same blob (the person may delete one); no lock is worth it
    const same = await this.db
      .selectFrom("files")
      .select(["id", "name", "content_type", "size", "status"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("status", "=", "ready")
      .where("sha256", "=", input.sha256)
      .where("content_type", "=", contentType)
      .where("name", "=", name)
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    if (same) return { ...viewOf(same), existing: true };
    const pages = contentType === "application/pdf" ? countPdfPages(input.bytes) || null : null;
    for (let attempt = 1; attempt <= ADD_BLOB_ATTEMPTS; attempt++) {
      const blob = await this.blobs.ensureFromBytes(orgId, input.sha256, input.bytes, {
        contentType,
        ...(input.signal !== undefined && { signal: input.signal }),
      });
      const added = await this.insertReady(orgId, accountId, blob.id, {
        name,
        contentType,
        size,
        sha256: input.sha256,
        pages,
      });
      if (added !== null) return { ...added, existing: false };
    }
    throw new FileBlobClaimedError();
  }

  private async addFromOwnReferenced(
    orgId: string,
    accountId: string,
    name: string,
    input: { referencedId?: string; rename?: string; sha256: string },
  ): Promise<(FileView & { existing: boolean }) | undefined> {
    if (input.referencedId === undefined) return undefined;
    const own = await this.db
      .selectFrom("files")
      .select(["id", "name", "content_type", "size", "status", "blob_id", "sha256", "pages"])
      .where("id", "=", input.referencedId)
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("status", "=", "ready")
      .executeTakeFirst();
    if (own && (input.rename === undefined || input.rename === own.name)) {
      return { ...viewOf(own), existing: true };
    }
    if (own?.blob_id) {
      // a renamed copy of the account's own file: a new entry on the same blob, as `create`
      // does for bytes the caller already holds
      const copy = await this.insertReady(orgId, accountId, own.blob_id, {
        name,
        contentType: own.content_type,
        size: Number(own.size),
        sha256: own.sha256 ?? input.sha256,
        pages: own.pages,
      });
      if (copy !== null) return { ...copy, existing: false };
    }
    return undefined;
  }

  /**
   * The transaction of {@link addFromBytes}: the blob locked ready, then a `ready` upload file of
   * the account on it. Null when a deletion claimed the blob (nothing written).
   */
  @Transactional()
  private async insertReady(
    orgId: string,
    accountId: string,
    blobId: string,
    f: { name: string; contentType: string; size: number; sha256: string; pages: number | null },
  ): Promise<FileView | null> {
    return insertReadyFile(this.db, this.blobs, orgId, accountId, blobId, f);
  }

  /**
   * The instant path of {@link create}: a new file on the blob of one of the caller's own files
   * with this sha256, or undefined. The blob passes {@link BlobsService.lockReady}, so a deletion
   * claiming it concurrently either waits for this file or makes the caller upload.
   */
  @Transactional()
  private async createOnOwnBlob(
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
    return createFileOnOwnBlob(this.db, this.blobs, this.config, orgId, accountId, input);
  }

  /**
   * Finishes an upload (the uploader only; a file already `draft` or `ready` is answered as it
   * is; an expired upload is `file.not_found`).
   */
  async finalize(orgId: string, accountId: string, fileId: string): Promise<FileView> {
    this.storage.assertAvailable();
    const row = await this.db
      .selectFrom("files")
      .select(UPLOAD_COLUMNS)
      .select(sql<boolean>`expires_at IS NOT NULL AND expires_at <= now()`.as("expired"))
      .where("id", "=", fileId)
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("origin", "=", "upload")
      .where("status", "in", ["uploading", "draft", "ready"])
      .executeTakeFirst();
    if (!row) throw notFound();
    if (row.status !== "uploading") return viewOf(row);
    if (row.expired) throw notFound();
    const size = Number(row.size);
    const key = row.staging_key ?? stagingObjectKey(row.id);
    const store = this.storage.kernel(orgId);
    const head = await store.head(key);
    if (!head || head.size < size) {
      throw new ApiError(
        "file.not_ready",
        head
          ? `Uploaded file is ${head.size} bytes, but ${size} bytes were declared; upload it again`
          : "The file has not been uploaded yet",
      );
    }
    if (head.size > size) {
      await this.reject(orgId, accountId, row);
      throw new ApiError("file.too_large", "Uploaded file is larger than declared");
    }
    if (normalizeContentType(head.contentType) !== row.content_type) {
      await this.reject(orgId, accountId, row);
      throw new ApiError("file.type_not_allowed", "Uploaded file type does not match");
    }
    return this.finalizeSlots.run(() => this.verifyAndCopy(orgId, accountId, row, key, size));
  }

  /**
   * The bounded part of {@link finalize}: reads the staging object, checks its signature and hash,
   * copies the verified bytes to a new blob and commits.
   */
  private async verifyAndCopy(
    orgId: string,
    accountId: string,
    row: UploadRow,
    key: string,
    size: number,
  ): Promise<FileView> {
    const store = this.storage.kernel(orgId);
    const read = await this.readUpload(store, key, row.content_type, size);
    if (!read) {
      throw new ApiError(
        "file.not_ready",
        "The uploaded file changed while it was checked; upload it again",
      );
    }
    if (!read.sniffed) {
      await this.reject(orgId, accountId, row);
      throw new ApiError(
        "file.type_not_allowed",
        `Uploaded file content is not ${row.content_type}`,
      );
    }
    // a migrated upload declared no hash: the computed one stands
    if (row.sha256 !== null && read.sha256 !== row.sha256) {
      await this.reject(orgId, accountId, row);
      throw new ApiError(
        "file.hash_mismatch",
        "The uploaded bytes do not match the declared sha256; upload the file again",
      );
    }
    const own = await this.blobs.writeVerified(orgId, read.bytes, {
      contentType: row.content_type,
    });
    const done = await this.commitFinalize(orgId, accountId, row, own.id, read);
    if (done === null) throw notFound();
    return done;
  }

  /**
   * Streams the whole staging object once (bounded by the declared size and a timeout): its bytes,
   * sha256, leading bytes' signature check and, for a PDF, its page count. Null when the object
   * vanished or is not the declared size.
   */
  private async readUpload(
    store: ObjectStore,
    key: string,
    contentType: string,
    size: number,
  ): Promise<ReadUpload | null> {
    return readUploadStream(store, key, contentType, size);
  }

  /**
   * A rejected upload: under the file row's lock, an upload still in progress expires now and its
   * staging object's deletion is owed (the cleanup job then drops the row).
   */
  @Transactional()
  private async reject(
    orgId: string,
    accountId: string,
    row: Pick<UploadRow, "id" | "staging_key" | "created_at">,
  ): Promise<void> {
    return rejectUpload(this.db, this.outbox, orgId, accountId, row);
  }

  /**
   * The transaction of {@link finalize}: the file row locked and still an unexpired upload, the new
   * blob settled ({@link BlobsService.settle}), the file pointed at the result and set `draft` /
   * `ready` with the verified hash, the staging object's deletion owed.
   */
  @Transactional()
  private async commitFinalize(
    orgId: string,
    accountId: string,
    row: Pick<UploadRow, "id" | "staging_key" | "upload_purpose" | "created_at">,
    blobId: string,
    read: Pick<ReadUpload, "sha256" | "pages">,
  ): Promise<FileView | null> {
    return commitFinalizeUpload(
      this.db,
      this.blobs,
      this.outbox,
      this.config,
      orgId,
      accountId,
      row,
      blobId,
      read,
    );
  }

  /**
   * A composer upload removed before it was sent (the uploader only; an `uploading` or `draft`
   * file no conversation refers to, else `file.not_found`): `deleted`, with the deferred release of
   * what it held owed (`file-release`, run by `BlobObjects.releaseFile`).
   */
  @Transactional()
  async discard(orgId: string, accountId: string, fileId: string): Promise<void> {
    return discardFile(this.db, this.outbox, orgId, accountId, fileId);
  }

  /**
   * Expires one batch of the org's `uploading` / `draft` files past `expires_at` (`FOR UPDATE SKIP
   * LOCKED`, so concurrent runs never share a row): each becomes `deleted` with the deferred release
   * of what it held owed (`file-release`). Returns how many it took.
   */
  @Transactional()
  async expireBatch(orgId: string): Promise<number> {
    return expireFileBatch(this.db, this.outbox, orgId);
  }

  /**
   * The per-message file cap (`attachments.maxPerMessage`): more files -> `validation_failed`
   * (path `files`). {@link attachForMessage} checks it; a message with file tokens is checked
   * before its remote reads too.
   */
  checkMessageFileCount(count: number): void {
    const max = this.config.get().attachments.maxPerMessage;
    if (count > max) {
      throw new ApiError("validation_failed", "Request validation failed", [
        { path: "files", message: `At most ${max} files per message` },
      ]);
    }
  }

  /**
   * The names of the files in `ids` the sender owns and has not deleted (composer inline tokens
   * spec §3.2: the labels a message's file tokens and uploads get), read-only and outside any
   * transaction.
   */
  async labelsFor(
    orgId: string,
    accountId: string,
    ids: readonly string[],
  ): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .selectFrom("files")
      .select(["id", "name"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("id", "in", [...new Set(ids)])
      .where("status", "!=", "deleted")
      .execute();
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  /**
   * Attaches the sender's files to a message, in the message's transaction (rows `FOR UPDATE`, in
   * id order). Returns the content blocks the `user_message` carries (`ref`, in `ids` order).
   */
  @Transactional({ propagation: "mandatory" })
  async attachForMessage(
    orgId: string,
    conversationId: string,
    accountId: string,
    ids: readonly string[],
    firstSeq?: number,
  ): Promise<LogContentBlock[]> {
    const unique = [...new Set(ids)];
    this.checkMessageFileCount(ids.length);
    if (unique.length !== ids.length) {
      throw new ApiError("validation_failed", "Request validation failed", [
        { path: "files", message: "Each file may appear only once per message" },
      ]);
    }
    if (unique.length === 0) return [];
    return attachFilesForMessage(this.db, orgId, conversationId, accountId, unique, firstSeq);
  }

  /**
   * Deletes one of the account's ready files from the library (file library spec §6; the owner
   * only, else `file.not_found`): `deleted` with `deleted_at`, its shares revoked
   * (`file_deleted`) in the same transaction.
   */
  @Transactional()
  async delete(orgId: string, accountId: string, fileId: string): Promise<void> {
    return deleteLibraryFile(this.db, this.eventLog, orgId, accountId, fileId);
  }
}
