import { createHash } from "node:crypto";
import type { ObjectStore, PresignedUpload } from "@capybara-hq/plugin-sdk";
import { countPdfPages, sniffMatches } from "../conversations/attachments.service.js";
import type { LogContentBlock } from "../conversations/events.js";
import { isImageContentType, isMediaContentType } from "../conversations/media-types.js";
import type { FileStatus } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";

/** Unfinished uploads (`uploading` + `draft`) one account may have in an org. */
export const MAX_PENDING_FILES = 50;
/** Expired uploads and drafts one cleanup batch takes. */
export const CLEANUP_BATCH = 100;
/** How many leading bytes finalize checks against the declared type's signature. */
export const SNIFF_BYTES = 1024;
/** How often `LibraryFilesService.addFromBytes` ensures a blob a deletion claimed. */
export const ADD_BLOB_ATTEMPTS = 3;
/** How long finalize waits for the staging object's bytes before giving up (ms). */
export const READ_TIMEOUT_MS = 60_000;
/** Finalizes one replica reads and copies at once (each holds up to one upload in memory). */
export const FINALIZE_SLOTS = 4;

/**
 * `LibraryFilesService.addFromBytes` found the blob of these bytes claimed by a deletion
 * {@link ADD_BLOB_ATTEMPTS} times in a row (nothing written): a transient race, worth a retry.
 */
export class FileBlobClaimedError extends Error {
  constructor() {
    super("the stored bytes were being deleted while the file was added");
    this.name = "FileBlobClaimedError";
  }
}

/** Where an upload is made: the composer (a draft until sent) or the Files page (ready at once). */
export type UploadPurpose = "composer" | "library";

/** A file as the upload routes answer it. */
export interface FileView {
  id: string;
  name: string;
  contentType: string;
  size: number;
  status: Exclude<FileStatus, "deleted">;
}

/**
 * `POST /files`: `upload` is the presigned form to send the bytes with (then finalize), or null
 * when the caller already holds these bytes in one of their own files (the file is created at
 * once; nothing to upload or finalize). `expiresAt`: the form's expiry, null without a form.
 */
export interface CreatedFile {
  file: FileView;
  upload: PresignedUpload | null;
  expiresAt: string | null;
}

/** The upload limits (`GET /files/limits`): the web's pre-checks. */
export interface FileLimits {
  /** The accepted content types. */
  types: string[];
  /** The accepted extensions next to `types` (lower case, no dot). */
  extensions: string[];
  /** The size limit of a file that is not an image (bytes). */
  maxBytes: number;
  /** The size limit of an image (bytes; also bound by `MEDIA_LIMITS.imageBytes`). */
  imageMaxBytes: number;
  /** Files per message. */
  maxPerMessage: number;
  /** The media budget of one model request (raw bytes). */
  requestMediaBytes: number;
  /** Whether the deployment has an object store; uploads are unavailable without one. */
  available: boolean;
}

/** A logged image block (the narrowed media type the log carries). */
type ImageBlock = Extract<LogContentBlock, { type: "image" }>;
/** A logged document block. */
type DocumentBlock = Extract<LogContentBlock, { type: "document" }>;

/**
 * The content block a message carries for a file (a `ref` to its id, never bytes): images, PDFs
 * and text become blocks the model reads itself; every other accepted type a `file` block the
 * model only gets a reference to.
 */
export function fileContentBlock(f: {
  id: string;
  name: string;
  contentType: string;
  size: number;
}): LogContentBlock {
  const source = { kind: "ref" as const, fileId: f.id };
  if (isImageContentType(f.contentType)) {
    return {
      type: "image",
      mediaType: f.contentType as ImageBlock["mediaType"],
      source,
      name: f.name,
      size: f.size,
    };
  }
  const metadata = {
    source,
    name: f.name,
    size: f.size,
    ...(f.contentType.startsWith("text/") && { readByFileId: true as const }),
  };
  if (isMediaContentType(f.contentType)) {
    return {
      type: "document",
      mediaType: f.contentType as DocumentBlock["mediaType"],
      ...metadata,
    };
  }
  return { type: "file", mediaType: f.contentType, ...metadata };
}

export const notFound = () => new ApiError("file.not_found", "File not found");

/** The file row columns the upload paths read. */
export type UploadRow = {
  id: string;
  name: string;
  content_type: string;
  size: string | number;
  status: FileStatus;
  blob_id: string | null;
  staging_key: string | null;
  sha256: string | null;
  upload_purpose: UploadPurpose | null;
  created_at: Date;
};

export const UPLOAD_COLUMNS = [
  "id",
  "name",
  "content_type",
  "size",
  "status",
  "blob_id",
  "staging_key",
  "sha256",
  "upload_purpose",
  "created_at",
] as const;

export const viewOf = (r: Pick<UploadRow, "id" | "name" | "content_type" | "size" | "status">) => {
  if (r.status === "deleted") throw notFound();
  return {
    id: r.id,
    name: r.name,
    contentType: r.content_type,
    size: Number(r.size),
    status: r.status,
  } satisfies FileView;
};

/** What finalize read from the staging object. */
export interface ReadUpload {
  bytes: Uint8Array;
  sha256: string;
  pages: number | null;
  sniffed: boolean;
}

/**
 * A process-local counting semaphore. It bounds this replica's memory and bandwidth only: it is a
 * resource limit, not shared state (no answer depends on it, and each replica has its own), so it
 * does not break the rule that cross-request state lives in PG or Redis.
 */
export class LocalSlots {
  private free: number;
  private readonly waiting: (() => void)[] = [];

  constructor(size: number) {
    this.free = size;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}

/**
 * Streams the whole staging object once (bounded by the declared size and a timeout): its bytes,
 * sha256, leading bytes' signature check and, for a PDF, its page count. Null when the object
 * vanished or is not the declared size.
 */
export async function readUploadStream(
  store: ObjectStore,
  key: string,
  contentType: string,
  size: number,
): Promise<ReadUpload | null> {
  const got = await store.get(key, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  if (!got) return null;
  if (got.head.size !== size) {
    await got.body.cancel().catch(() => {});
    return null;
  }
  const hash = createHash("sha256");
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = got.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > size) {
      await reader.cancel().catch(() => {});
      return null;
    }
    hash.update(value);
    chunks.push(value);
  }
  if (total !== size) return null;
  const bytes = Buffer.concat(chunks, total);
  return {
    bytes,
    sha256: hash.digest("hex"),
    pages: contentType === "application/pdf" ? countPdfPages(bytes) || null : null,
    sniffed: sniffMatches(contentType, bytes.subarray(0, SNIFF_BYTES)),
  };
}
