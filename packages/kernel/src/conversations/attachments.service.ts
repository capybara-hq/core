import { Inject, Injectable } from "@nestjs/common";
import { CacheService } from "../infra/cache/cache.service.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import type { MediaBytes, MediaInfo } from "../runtime/context/build.js";
import { StorageService } from "../storage/storage.service.js";
import { ConversationAccess } from "./access.js";
import { deleteExpiredAttachments, purgeReadAttachments } from "./attachments/cleanup.js";
import {
  agentAvatarUrlFlow,
  consumeAgentAvatarTx,
  consumeSkillPackageTx,
  extendAgentAvatarTx,
  extendSkillPackageTx,
  prepareAgentAvatarFlow,
  readSkillPackageFlow,
} from "./attachments/purpose-flows.js";
import {
  bindReadTx,
  downloadReadUrl,
  fetchReadMedia,
  insertReadIntentTx,
  listBoundReadRows,
  loadMediaInfo,
  openReadForConversation,
  storeReadFlow,
} from "./attachments/read-media.js";
import {
  ATTACHMENT_CLEANUP_JOB,
  ATTACHMENT_READ_PURGE_JOB,
  type AttachmentsDeps,
  type AttachmentView,
  type BoundAttachment,
  type CreatedAttachment,
  storedMatches as checkStoredMatches,
  type OpenedAttachment,
  type ReadIntentInput,
  type StoreReadResult,
  type UploadIntentInput,
  type UploadPurpose,
} from "./attachments/types.js";
import {
  createUpload,
  createUploadFromBytes,
  discardUploadTx,
  finalizeUpload,
  insertUploadIntentTx,
  markStoredTx,
} from "./attachments/uploads.js";

export {
  AGENT_AVATAR_CONTENT_TYPES,
  AGENT_AVATAR_DOWNLOAD_TTL_SECONDS,
  AGENT_AVATAR_MAX_BYTES,
  AGENT_AVATAR_TTL_HOURS,
  ATTACHMENT_CLEANUP_JOB,
  ATTACHMENT_DOWNLOAD_CACHE_SECONDS,
  ATTACHMENT_DOWNLOAD_TTL_SECONDS,
  ATTACHMENT_READ_PURGE_JOB,
  ATTACHMENT_UPLOAD_TTL_SECONDS,
  type AttachmentView,
  attachmentContentMatches,
  type BoundAttachment,
  type CreatedAttachment,
  countPdfPages,
  MAX_PENDING_AGENT_AVATARS,
  MAX_PENDING_SKILL_PACKAGES,
  normalizeContentType,
  type OpenedAttachment,
  SKILL_PACKAGE_CONTENT_TYPE,
  SKILL_PACKAGE_TTL_HOURS,
  SKILL_PACKAGE_UPLOAD_MAX_BYTES,
  type StoreReadResult,
  skillFilesPrefix,
  sniffMatches,
  type UploadPurpose,
} from "./attachments/types.js";

/**
 * Uploads that are not a person's files (agent avatars, skill packages: register -> the browser
 * uploads with the presigned form -> finalize checks) and the `read` copies of images the agent was
 * shown (bound to their conversation; request building reads them through {@link fetchMedia}). A
 * person's files are the file library's (`LibraryFilesService`, `ReferencedFiles`). Bytes live only
 * in the object store; logs hold refs. No process state.
 */
@Injectable()
export class AttachmentsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(StorageService)
    private readonly storage: Pick<StorageService, "available" | "assertAvailable" | "kernel">,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    /** Whether a viewer can access a conversation (same rule as the conversation stream). */
    @Inject(ConversationAccess) private readonly access: Pick<ConversationAccess, "isAccessible">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "info" | "warn">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** Where the model-sized copies of images are kept between steps ({@link fetchMedia}). */
    @Inject(CacheService) private readonly cache: Pick<CacheService, "get" | "set">,
  ) {}

  private get deps(): AttachmentsDeps {
    return {
      db: this.db,
      storage: this.storage,
      config: this.config,
      access: this.access,
      log: this.log,
      cache: this.cache,
    };
  }

  /**
   * Registers an agent avatar or skill package upload (`pending`) and returns its presigned form;
   * the store enforces the declared size and type.
   */
  async create(
    orgId: string,
    accountId: string,
    input: { name: string; contentType: string; size: number },
    purpose: UploadPurpose,
  ): Promise<CreatedAttachment> {
    return createUpload(this.deps, orgId, accountId, input, purpose);
  }

  /**
   * Stores bytes the kernel already holds as an upload of `purpose`, committing the `pending`
   * intent row first, then putting object bytes and marking it `ready`.
   */
  async createFromBytes(
    orgId: string,
    accountId: string,
    purpose: "agent-avatar" | "skill-package",
    file: { name: string; contentType: string; bytes: Uint8Array },
  ): Promise<{ id: string }> {
    return createUploadFromBytes(this.deps, orgId, accountId, purpose, file, {
      insertUploadIntent: (r) => this.insertUploadIntent(r),
      markStored: (o, id, size, etag) => this.markStored(o, id, size, etag),
    });
  }

  /**
   * Gives up an unused `ready` upload stored by {@link createFromBytes} so it no longer counts
   * toward the cap and cleanup deletes it with its object.
   */
  @Transactional()
  async discardUpload(orgId: string, accountId: string, id: string): Promise<void> {
    return discardUploadTx(this.db, orgId, accountId, id);
  }

  /** The last step of {@link createFromBytes}: the stored object's size and etag, `ready`. */
  @Transactional()
  private async markStored(
    orgId: string,
    id: string,
    size: number,
    etag: string | null,
  ): Promise<void> {
    return markStoredTx(this.db, orgId, id, size, etag);
  }

  /** The `pending` row of {@link createFromBytes}, committed on its own before the put. */
  @Transactional({ propagation: "requires_new" })
  private async insertUploadIntent(r: UploadIntentInput): Promise<void> {
    return insertUploadIntentTx(this.db, r);
  }

  /** Verifies an uploaded object and marks the attachment `ready` (uploader only). */
  async finalize(orgId: string, accountId: string, id: string): Promise<AttachmentView> {
    return finalizeUpload(this.deps, orgId, accountId, id);
  }

  /** Returns the presigned download URL for a `read` copy, verifying conversation access. */
  async downloadUrl(orgId: string, accountId: string, id: string): Promise<string> {
    return downloadReadUrl(this.deps, orgId, accountId, id);
  }

  /** Lists ready `read` copies bound to the conversation in this org, oldest first then id. */
  async boundRows(orgId: string, conversationId: string, id?: string): Promise<BoundAttachment[]> {
    return listBoundReadRows(this.deps, orgId, conversationId, id);
  }

  /**
   * {@link attachmentContentMatches} for a bound attachment's stored object (`null`: gone), with
   * the warning logged when the content was replaced after finalize.
   */
  storedMatches(
    a: Pick<BoundAttachment, "id" | "size" | "etag">,
    head: { size: number; etag?: string | undefined } | null,
    where: { orgId: string; conversationId?: string },
  ): boolean {
    return checkStoredMatches(this.log, a, head, where);
  }

  /** Opens a ready `read` copy bound to the conversation, returning `null` if unavailable. */
  async openForConversation(
    orgId: string,
    conversationId: string,
    attachmentId: string,
    opts: {
      /** Read at most this many bytes (a range read; a store that ignores it serves the whole). */
      maxBytes?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<OpenedAttachment | null> {
    return openReadForConversation(this.deps, orgId, conversationId, attachmentId, opts);
  }

  /** Loads recorded metadata (size, PDF page count, etag, unsigned URI) for ready `read` copies. */
  async mediaInfo(
    orgId: string,
    conversationId: string,
    ids: readonly string[],
  ): Promise<Map<string, MediaInfo>> {
    return loadMediaInfo(this.deps, orgId, conversationId, ids);
  }

  /** Fetches model-ready bytes for ready `read` copies bound to this conversation. */
  async fetchMedia(
    orgId: string,
    conversationId: string,
    ids: readonly string[],
    caps?: ReadonlyMap<string, number>,
  ): Promise<Map<string, MediaBytes | null>> {
    return fetchReadMedia(this.deps, orgId, conversationId, ids, caps);
  }

  /** Reads a skill package upload's bytes for `POST /skills` unpacking. */
  async readSkillPackage(orgId: string, accountId: string, id: string): Promise<Uint8Array> {
    return readSkillPackageFlow(this.deps, orgId, accountId, id, {
      finalize: (o, a, i) => this.finalize(o, a, i),
      extendSkillPackage: (o, i) => this.extendSkillPackage(o, i),
    });
  }

  @Transactional()
  private async extendSkillPackage(orgId: string, id: string) {
    return extendSkillPackageTx(this.db, orgId, id);
  }

  /** Marks a skill package upload as consumed inside the caller's transaction (row-locked). */
  @Transactional({ propagation: "mandatory" })
  async consumeSkillPackage(orgId: string, accountId: string, id: string): Promise<void> {
    return consumeSkillPackageTx(this.db, orgId, accountId, id);
  }

  /** Makes an agent avatar upload ready to be saved into a profile (outside any transaction). */
  async prepareAgentAvatar(
    orgId: string,
    accountId: string,
    id: string,
    agentId: string,
  ): Promise<void> {
    return prepareAgentAvatarFlow(this.deps, orgId, accountId, id, agentId, {
      finalize: (o, a, i) => this.finalize(o, a, i),
      extendAgentAvatar: (o, i) => this.extendAgentAvatar(o, i),
    });
  }

  @Transactional()
  private async extendAgentAvatar(orgId: string, id: string): Promise<void> {
    return extendAgentAvatarTx(this.db, orgId, id);
  }

  /** Binds a ready avatar upload to `agentId` inside the caller's transaction (row-locked). */
  @Transactional({ propagation: "mandatory" })
  async consumeAgentAvatar(
    orgId: string,
    accountId: string,
    id: string,
    agentId: string,
  ): Promise<void> {
    return consumeAgentAvatarTx(this.db, orgId, accountId, id, agentId);
  }

  /** Returns a short-lived presigned inline GET URL for the avatar bound to `agentId`. */
  async agentAvatarUrl(orgId: string, agentId: string, id: string): Promise<string | null> {
    return agentAvatarUrlFlow(this.deps, orgId, agentId, id);
  }

  /** Stores a `read` copy bound to the calling conversation, intent first. */
  async storeRead(
    orgId: string,
    conversationId: string,
    accountId: string | null,
    file: { name: string; contentType: string; data: Uint8Array },
  ): Promise<StoreReadResult> {
    return storeReadFlow(this.deps, orgId, conversationId, accountId, file, {
      insertReadIntent: (o, c, a, r) => this.insertReadIntent(o, c, a, r),
      bindRead: (o, i, c, s, e) => this.bindRead(o, i, c, s, e),
    });
  }

  /** Step 2 of {@link storeRead}: inserts the unbound intent row in its own transaction. */
  @Transactional({ propagation: "requires_new" })
  private async insertReadIntent(
    orgId: string,
    conversationId: string,
    accountId: string | null,
    r: ReadIntentInput,
  ): Promise<void> {
    return insertReadIntentTx(this.deps, orgId, conversationId, accountId, r);
  }

  /** Step 4 of {@link storeRead}: binds the unbound row in one transaction. */
  @Transactional()
  private async bindRead(
    orgId: string,
    id: string,
    conversationId: string,
    size: number,
    etag: string | null,
  ): Promise<void> {
    return bindReadTx(this.db, orgId, id, conversationId, size, etag);
  }

  /** Purges `read` copies of conversations deleted past `attachments.readPurgeAfterHours`. */
  async purgeRead(): Promise<number> {
    return purgeReadAttachments(this.deps);
  }

  /** Deletes expired unbound attachments and their objects across all orgs. */
  async deleteExpired(): Promise<number> {
    return deleteExpiredAttachments(this.deps);
  }
}

/**
 * The hourly attachment jobs, each once per tick across replicas (provided only under
 * `WorkerModule`): the cleanup of expired unbound attachments and the purge of `read` copies of
 * deleted conversations.
 */
@Injectable()
export class AttachmentCleanupJob {
  constructor(
    @Inject(AttachmentsService)
    private readonly attachments: Pick<AttachmentsService, "deleteExpired" | "purgeRead">,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("0 * * * *", { name: ATTACHMENT_CLEANUP_JOB })
  async run(): Promise<void> {
    const n = await this.attachments.deleteExpired();
    if (n > 0) this.log.info("expired attachments deleted", { count: n });
  }

  @LockedCron("0 * * * *", { name: ATTACHMENT_READ_PURGE_JOB })
  async purgeRead(): Promise<void> {
    const n = await this.attachments.purgeRead();
    if (n > 0) this.log.info("read attachments of deleted conversations purged", { count: n });
  }
}
