import type { PresignedUpload } from "@capybara-hq/plugin-sdk";
import type { AttachmentPurpose } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { CacheService } from "../../infra/cache/cache.service.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { KernelLogger } from "../../log.js";
import type { StorageService } from "../../storage/storage.service.js";
import type { ConversationAccess } from "../access.js";

/** Presigned upload TTL (seconds). Kept short: forms can be reused while valid (etag checks guard replacement). */
export const ATTACHMENT_UPLOAD_TTL_SECONDS = 300;
/** Presigned download redirect TTL (seconds); not shorter than {@link ATTACHMENT_DOWNLOAD_CACHE_SECONDS}. */
export const ATTACHMENT_DOWNLOAD_TTL_SECONDS = 300;
/** Download 302 `Cache-Control: private, max-age=...` (seconds): thumbnails on the same page reuse the redirect. */
export const ATTACHMENT_DOWNLOAD_CACHE_SECONDS = 60;

/** Content type for skill package zips (always signed as this; finalize verifies the zip header). */
export const SKILL_PACKAGE_CONTENT_TYPE = "application/zip";
/** Size limit for skill package zips (bytes). */
export const SKILL_PACKAGE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** Max unfinalized skill package uploads per account in an org (counted apart from other uploads). */
export const MAX_PENDING_SKILL_PACKAGES = 5;
/**
 * Expiry of a skill package upload (hours): uploads unused by `POST /skills` are removed by cleanup;
 * `POST /skills` extends expiry by this amount while unpacking so cleanup does not remove it mid-flight.
 */
export const SKILL_PACKAGE_TTL_HOURS = 1;
/** The image types an agent avatar upload may have (cropped square in the browser). */
export const AGENT_AVATAR_CONTENT_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
/** The size limit of an agent avatar upload (bytes). */
export const AGENT_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
/** Unfinished avatar uploads one account may have in an org (counted apart from other uploads). */
export const MAX_PENDING_AGENT_AVATARS = 10;
/** An avatar upload not saved into a profile expires (and is cleaned up) after this many hours. */
export const AGENT_AVATAR_TTL_HOURS = 24;
/** Download redirect lifetime of an avatar (seconds); also its `Cache-Control` max-age. */
export const AGENT_AVATAR_DOWNLOAD_TTL_SECONDS = 300;

/**
 * Prefix under `kernel/<orgId>/` for unpacked skill files: keyed by upload id so retries are idempotent
 * and concurrent runs on the same upload never overwrite with different content (`skill_versions.object_prefix`).
 */
export const skillFilesPrefix = (uploadId: string) => `skills/${uploadId}/`;

/** Periodic job name: hourly cleanup of expired unbound attachments (`@LockedCron`). */
export const ATTACHMENT_CLEANUP_JOB = "attachment-cleanup";
/** Rows claimed per cleanup batch. */
export const CLEANUP_BATCH = 100;
/** The hourly purge of `read` copies whose conversation was deleted long enough ago. */
export const ATTACHMENT_READ_PURGE_JOB = "attachments-read-purge";
/** Rows one claim of the read purge takes. */
export const READ_PURGE_BATCH = 500;
/**
 * How many sub-agent levels below a deleted conversation the read purge walks (the bound of
 * `conversations/tree.ts`: far above `subagents.maxDepth`, so a corrupt chain cannot loop).
 */
export const READ_PURGE_TREE_LEVELS = 16;
/** Leading bytes read during finalize to verify the file signature. */
export const SNIFF_BYTES = 1024;

/**
 * The one purpose conversations read here: the `read` copies of the builtin Read and of tool
 * result images. ReferencedFiles reads uploads from the file library.
 */
export const READ_PURPOSE: AttachmentPurpose = "read";

/** The purposes registered through `AttachmentsService.create` (a presigned upload). */
export type UploadPurpose = "agent-avatar" | "skill-package";

/** `AttachmentsService.storeRead`'s result: the bound copy, or refused by the cap. */
export type StoreReadResult =
  | { ok: true; attachmentId: string; size: number }
  | { ok: false; reason: "cap" };

/** Attachment metadata returned by finalize. */
export interface AttachmentView {
  id: string;
  name: string;
  contentType: string;
  size: number;
}

/** Result of `AttachmentsService.openForConversation`. */
export interface OpenedAttachment {
  name: string;
  contentType: string;
  size: number;
  body: ReadableStream<Uint8Array>;
}

/** A ready `read` copy bound to a conversation (`AttachmentsService.boundRows`). */
export interface BoundAttachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
  objectKey: string;
  /** The etag recorded at finalize (null: none recorded). */
  etag: string | null;
  createdAt: Date;
}

/** Result of `POST /attachments`: the browser uploads directly via `upload`, then calls finalize. */
export interface CreatedAttachment {
  id: string;
  upload: PresignedUpload;
  /** Presigned upload expiry (ISO 8601). */
  expiresAt: string;
}

/** Dependencies passed from `AttachmentsService` to its internal domain helpers. */
export interface AttachmentsDeps {
  readonly db: KernelDb;
  readonly storage: Pick<StorageService, "available" | "assertAvailable" | "kernel">;
  readonly config: Pick<KernelConfigService, "get">;
  readonly access: Pick<ConversationAccess, "isAccessible">;
  readonly log: Pick<KernelLogger, "info" | "warn">;
  readonly cache: Pick<CacheService, "get" | "set">;
}

/** Upload intent row inserted before writing object bytes. */
export interface UploadIntentInput {
  id: string;
  orgId: string;
  accountId: string;
  name: string;
  contentType: string;
  size: number;
  key: string;
  purpose: AttachmentPurpose;
  ttlHours: number;
}

/** Read-copy intent row inserted before writing object bytes. */
export interface ReadIntentInput {
  id: string;
  key: string;
  name: string;
  contentType: string;
  size: number;
}

export const notFound = () => new ApiError("attachment.not_found", "Attachment not found");

/**
 * Whether a stored object is still the attachment finalize checked: the same size, and the same
 * etag when one was recorded. Anything else is treated as no longer available.
 */
export function attachmentContentMatches(
  recorded: { size: number; etag: string | null },
  head: { size: number; etag?: string | undefined },
): boolean {
  return head.size === recorded.size && (recorded.etag === null || recorded.etag === head.etag);
}

/** Strip parameters and lowercase: `Text/Plain; charset=utf-8` -> `text/plain`. */
export const normalizeContentType = (ct: string): string =>
  (ct.split(";")[0] ?? "").trim().toLowerCase();

/**
 * The object key: the attachment id only (the user's file name never goes into a key), under one
 * prefix per purpose.
 */
export function objectKey(id: string, purpose: UploadPurpose | "read"): string {
  switch (purpose) {
    case "agent-avatar":
      return `agent-avatars/${id}`;
    case "read":
      return `read-images/${id}`;
    case "skill-package":
      return `skill-packages/${id}`;
  }
}

const startsWith = (b: Uint8Array, sig: readonly number[], at = 0) =>
  sig.every((x, i) => b[at + i] === x);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/**
 * Whether the head of the file matches the declared content type. Images, a PDF, a zip and the
 * Office formats (which are zips themselves) are checked by signature; text and JSON must not
 * contain a NUL byte. Any other accepted type has no signature to check, so it passes (its bytes are
 * never rendered: only images and a PDF are served inline).
 */
export function sniffMatches(contentType: string, head: Uint8Array): boolean {
  switch (contentType) {
    case "image/png":
      return startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return startsWith(head, [0xff, 0xd8, 0xff]);
    case "image/gif":
      return startsWith(head, ascii("GIF87a")) || startsWith(head, ascii("GIF89a"));
    case "image/webp":
      return startsWith(head, ascii("RIFF")) && startsWith(head, ascii("WEBP"), 8);
    case "application/pdf":
      return Buffer.from(head.buffer, head.byteOffset, head.byteLength).includes("%PDF-");
    case "application/zip":
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      // the local file header, or an empty zip's end of central directory (OOXML files are zips)
      return (
        startsWith(head, [0x50, 0x4b, 0x03, 0x04]) || startsWith(head, [0x50, 0x4b, 0x05, 0x06])
      );
    case "application/json":
      return !head.includes(0);
    default:
      return contentType.startsWith("text/") ? !head.includes(0) : true;
  }
}

/**
 * PDF page count: counts uncompressed page objects (`/Type /Page`, excluding `/Pages`).
 * Returns 0 when page objects live inside compressed object streams.
 */
export function countPdfPages(bytes: Uint8Array): number {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  return text.match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? 0;
}

export async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/**
 * Checks the etag recorded at finalize against the current object: a mismatch means the content
 * was replaced (logged as a warning). When no etag was recorded, the check passes.
 */
export function sameContent(
  log: Pick<KernelLogger, "warn">,
  recorded: string | null,
  current: string | undefined,
  where: { orgId: string; attachmentId: string; conversationId?: string },
): boolean {
  if (recorded === null || recorded === (current ?? null)) return true;
  log.warn("attachment content changed after finalize; treating it as unavailable", where);
  return false;
}

/**
 * {@link attachmentContentMatches} for a bound attachment's stored object (`null`: gone), with
 * the warning logged when the content was replaced after finalize.
 */
export function storedMatches(
  log: Pick<KernelLogger, "warn">,
  a: Pick<BoundAttachment, "id" | "size" | "etag">,
  head: { size: number; etag?: string | undefined } | null,
  where: { orgId: string; conversationId?: string },
): boolean {
  if (!head) return false;
  if (attachmentContentMatches(a, head)) return true;
  log.warn("attachment content changed after finalize; treating it as unavailable", {
    ...where,
    attachmentId: a.id,
  });
  return false;
}
