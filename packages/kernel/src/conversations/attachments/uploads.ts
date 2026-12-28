import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import {
  AGENT_AVATAR_CONTENT_TYPES,
  AGENT_AVATAR_MAX_BYTES,
  AGENT_AVATAR_TTL_HOURS,
  ATTACHMENT_UPLOAD_TTL_SECONDS,
  type AttachmentsDeps,
  type AttachmentView,
  type CreatedAttachment,
  countPdfPages,
  MAX_PENDING_AGENT_AVATARS,
  MAX_PENDING_SKILL_PACKAGES,
  normalizeContentType,
  notFound,
  objectKey,
  readAll,
  SKILL_PACKAGE_CONTENT_TYPE,
  SKILL_PACKAGE_TTL_HOURS,
  SKILL_PACKAGE_UPLOAD_MAX_BYTES,
  SNIFF_BYTES,
  sniffMatches,
  type UploadIntentInput,
  type UploadPurpose,
} from "./types.js";

/**
 * Checks for registering an upload of `purpose` (type, size, the account's unfinished uploads
 * of that purpose) and its expiry. `countStored`: uploads already stored but not yet used (ready,
 * still expiring, bound to no agent) count as unfinished too (`createFromBytes`'s rows do not
 * stay pending).
 */
export async function admitUpload(
  deps: Pick<AttachmentsDeps, "db">,
  orgId: string,
  accountId: string,
  purpose: UploadPurpose,
  input: { contentType: string; size: number },
  countStored: boolean,
): Promise<{ contentType: string; ttlHours: number }> {
  const contentType = normalizeContentType(input.contentType);
  const skill = purpose === "skill-package";
  if (
    skill
      ? contentType !== SKILL_PACKAGE_CONTENT_TYPE
      : !(AGENT_AVATAR_CONTENT_TYPES as readonly string[]).includes(contentType)
  ) {
    throw new ApiError(
      "attachment.type_not_allowed",
      `Attachment type ${JSON.stringify(contentType)} is not allowed`,
    );
  }
  const limit = skill ? SKILL_PACKAGE_UPLOAD_MAX_BYTES : AGENT_AVATAR_MAX_BYTES;
  if (input.size > limit) {
    throw new ApiError(
      "attachment.too_large",
      `Attachment is ${input.size} bytes, over the limit of ${limit} bytes`,
    );
  }
  const pending = await deps.db
    .selectFrom("attachments")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("purpose", "=", purpose)
    .where((eb) =>
      countStored
        ? eb.or([
            eb("status", "=", "pending"),
            eb.and([
              eb("status", "=", "ready"),
              eb("expires_at", "is not", null),
              eb("agent_id", "is", null),
            ]),
          ])
        : eb("status", "=", "pending"),
    )
    .executeTakeFirst();
  const maxPending = skill ? MAX_PENDING_SKILL_PACKAGES : MAX_PENDING_AGENT_AVATARS;
  if (Number(pending?.n ?? 0) >= maxPending) {
    throw new ApiError(
      "attachment.too_many_pending",
      `Too many unfinished uploads (at most ${maxPending}); finish or wait for them first`,
    );
  }
  const ttlHours = skill ? SKILL_PACKAGE_TTL_HOURS : AGENT_AVATAR_TTL_HOURS;
  return { contentType, ttlHours };
}

/** Registers a presigned upload (`pending`) for an agent avatar or skill package. */
export async function createUpload(
  deps: Pick<AttachmentsDeps, "db" | "storage">,
  orgId: string,
  accountId: string,
  input: { name: string; contentType: string; size: number },
  purpose: UploadPurpose,
): Promise<CreatedAttachment> {
  deps.storage.assertAvailable();
  const { contentType, ttlHours } = await admitUpload(
    deps,
    orgId,
    accountId,
    purpose,
    input,
    false,
  );
  const id = randomUUID();
  const key = objectKey(id, purpose);
  const upload = await deps.storage.kernel(orgId).presignPut(key, {
    contentType,
    maxSize: input.size,
    ttlSeconds: ATTACHMENT_UPLOAD_TTL_SECONDS,
  });
  await deps.db
    .insertInto("attachments")
    .values({
      id,
      org_id: orgId,
      account_id: accountId,
      name: input.name,
      content_type: contentType,
      size: input.size,
      object_key: key,
      status: "pending",
      purpose,
      expires_at: sql<Date>`now() + make_interval(hours => ${ttlHours})`,
    })
    .execute();
  return {
    id,
    upload,
    expiresAt: new Date(Date.now() + ATTACHMENT_UPLOAD_TTL_SECONDS * 1000).toISOString(),
  };
}

/**
 * Stores bytes the kernel already holds as an upload of `purpose`: commits the `pending` intent
 * row first, writes the object, then marks it `ready` with the stored size and etag.
 */
export async function createUploadFromBytes(
  deps: Pick<AttachmentsDeps, "db" | "storage">,
  orgId: string,
  accountId: string,
  purpose: UploadPurpose,
  file: { name: string; contentType: string; bytes: Uint8Array },
  hooks: {
    insertUploadIntent: (r: UploadIntentInput) => Promise<void>;
    markStored: (orgId: string, id: string, size: number, etag: string | null) => Promise<void>;
  },
): Promise<{ id: string }> {
  deps.storage.assertAvailable();
  const size = file.bytes.byteLength;
  const { contentType, ttlHours } = await admitUpload(
    deps,
    orgId,
    accountId,
    purpose,
    { contentType: file.contentType, size },
    true,
  );
  const id = randomUUID();
  const key = objectKey(id, purpose);
  await hooks.insertUploadIntent({
    id,
    orgId,
    accountId,
    name: file.name,
    contentType,
    size,
    key,
    purpose,
    ttlHours,
  });
  const head = await deps.storage.kernel(orgId).put(key, file.bytes, { contentType, size });
  await hooks.markStored(orgId, id, head.size, head.etag ?? null);
  return { id };
}

/** Marks an unused `ready` upload of the account as `deleting` expiring now. */
export async function discardUploadTx(
  db: KernelDb,
  orgId: string,
  accountId: string,
  id: string,
): Promise<void> {
  await db.db
    .updateTable("attachments")
    .set({ status: "deleting", expires_at: sql<Date>`now()` })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("purpose", "in", ["agent-avatar", "skill-package"])
    .where("status", "=", "ready")
    .where("agent_id", "is", null)
    .execute();
}

/** Marks a `pending` byte-uploaded attachment as `ready` with its stored size and etag. */
export async function markStoredTx(
  db: KernelDb,
  orgId: string,
  id: string,
  size: number,
  etag: string | null,
): Promise<void> {
  await db.db
    .updateTable("attachments")
    .set({ status: "ready", size, etag })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("status", "=", "pending")
    .execute();
}

/** Inserts the `pending` intent row before writing bytes to object storage. */
export async function insertUploadIntentTx(db: KernelDb, r: UploadIntentInput): Promise<void> {
  await db.db
    .insertInto("attachments")
    .values({
      id: r.id,
      org_id: r.orgId,
      account_id: r.accountId,
      name: r.name,
      content_type: r.contentType,
      size: r.size,
      object_key: r.key,
      status: "pending",
      purpose: r.purpose,
      expires_at: sql<Date>`now() + make_interval(hours => ${r.ttlHours})`,
    })
    .execute();
}

/**
 * Verifies an uploaded object and marks the attachment `ready` (uploader only; returns directly
 * when already `ready`):
 * - missing object -> `attachment.not_ready`;
 * - size mismatch -> deletes object, larger -> `attachment.too_large`, smaller -> `attachment.not_ready`;
 * - content type or leading signature mismatch -> deletes object, `attachment.type_not_allowed`.
 */
export async function finalizeUpload(
  deps: Pick<AttachmentsDeps, "db" | "storage">,
  orgId: string,
  accountId: string,
  id: string,
): Promise<AttachmentView> {
  deps.storage.assertAvailable();
  const row = await deps.db
    .selectFrom("attachments")
    .select(["id", "name", "content_type", "size", "object_key", "status"])
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("status", "in", ["pending", "ready"])
    // read copies are the kernel's own (storeRead binds them); a person's files are finalized
    // by the file library
    .where("purpose", "in", ["agent-avatar", "skill-package"])
    .executeTakeFirst();
  if (!row) throw notFound();
  const view: AttachmentView = {
    id: row.id,
    name: row.name,
    contentType: row.content_type,
    size: Number(row.size),
  };
  if (row.status === "ready") return view;
  const store = deps.storage.kernel(orgId);
  const head = await store.head(row.object_key);
  if (!head) {
    throw new ApiError("attachment.not_ready", "The file has not been uploaded yet");
  }
  const reject = async (err: ApiError): Promise<never> => {
    await store.delete(row.object_key);
    throw err;
  };
  if (head.size !== view.size) {
    await reject(
      head.size > view.size
        ? new ApiError("attachment.too_large", "Uploaded file is larger than declared")
        : new ApiError(
            "attachment.not_ready",
            `Uploaded file is ${head.size} bytes, but ${view.size} bytes were declared; upload it again`,
          ),
    );
  }
  if (normalizeContentType(head.contentType) !== view.contentType) {
    await reject(new ApiError("attachment.type_not_allowed", "Uploaded file type does not match"));
  }
  // Read full PDF to count pages for token estimation; other types only read leading bytes for sniffing.
  const pdf = view.contentType === "application/pdf";
  const got = await store.get(
    row.object_key,
    pdf ? {} : { range: { start: 0, end: Math.max(0, Math.min(view.size, SNIFF_BYTES) - 1) } },
  );
  const data = got ? await readAll(got.body) : new Uint8Array();
  const pages = pdf ? countPdfPages(data) || null : null;
  if (!sniffMatches(view.contentType, data.subarray(0, SNIFF_BYTES))) {
    await reject(
      new ApiError(
        "attachment.type_not_allowed",
        `Uploaded file content is not ${view.contentType}`,
      ),
    );
  }
  await deps.db
    .updateTable("attachments")
    .set({ status: "ready", etag: got?.head.etag ?? head.etag ?? null, pages })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("status", "=", "pending")
    .execute();
  return view;
}
