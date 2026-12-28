import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { MediaBytes, MediaInfo } from "../../runtime/context/build.js";
import { isImageContentType } from "../media-types.js";
import {
  fitImageForModel,
  MODEL_IMAGE_CACHE_SECONDS,
  modelImageKey,
  parseModelImage,
  serializeModelImage,
} from "../model-image.js";
import {
  ATTACHMENT_DOWNLOAD_TTL_SECONDS,
  type AttachmentsDeps,
  type BoundAttachment,
  normalizeContentType,
  notFound,
  type OpenedAttachment,
  objectKey,
  READ_PURPOSE,
  type ReadIntentInput,
  readAll,
  type StoreReadResult,
  sameContent,
  storedMatches,
} from "./types.js";

/**
 * Returns the presigned download URL for a ready `read` copy, verifying conversation access and
 * stored object integrity. Only images and PDFs open `inline`.
 */
export async function downloadReadUrl(
  deps: Pick<AttachmentsDeps, "db" | "storage" | "access" | "log">,
  orgId: string,
  accountId: string,
  id: string,
): Promise<string> {
  deps.storage.assertAvailable();
  const row = await deps.db
    .selectFrom("attachments")
    .select(["account_id", "conversation_id", "name", "content_type", "object_key", "size", "etag"])
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("status", "=", "ready")
    .where("purpose", "=", READ_PURPOSE)
    .executeTakeFirst();
  if (!row) throw notFound();
  const allowed =
    row.conversation_id === null
      ? row.account_id === accountId
      : await deps.access.isAccessible(orgId, row.conversation_id, accountId);
  if (!allowed) throw notFound();
  const store = deps.storage.kernel(orgId);
  const head = await store.head(row.object_key);
  if (!storedMatches(deps.log, { id, size: Number(row.size), etag: row.etag }, head, { orgId })) {
    throw notFound();
  }
  const inline = isImageContentType(row.content_type) || row.content_type === "application/pdf";
  return store.presignGet(row.object_key, {
    ttlSeconds: ATTACHMENT_DOWNLOAD_TTL_SECONDS,
    downloadName: row.name,
    disposition: inline ? "inline" : "attachment",
    responseContentType: row.content_type,
  });
}

/** Lists ready `read` copies bound to a conversation, ordered by `created_at` then `id`. */
export async function listBoundReadRows(
  deps: Pick<AttachmentsDeps, "db">,
  orgId: string,
  conversationId: string,
  id?: string,
): Promise<BoundAttachment[]> {
  let q = deps.db
    .selectFrom("attachments")
    .select(["id", "name", "content_type", "size", "object_key", "etag", "created_at"])
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("purpose", "=", READ_PURPOSE)
    .where("status", "=", "ready");
  if (id !== undefined) q = q.where("id", "=", id);
  const rows = await q.orderBy("created_at").orderBy("id").execute();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    contentType: r.content_type,
    size: Number(r.size),
    objectKey: r.object_key,
    etag: r.etag,
    createdAt: r.created_at,
  }));
}

/** Opens a ready `read` copy bound to a conversation, returning `null` if missing or replaced. */
export async function openReadForConversation(
  deps: Pick<AttachmentsDeps, "db" | "storage" | "log">,
  orgId: string,
  conversationId: string,
  attachmentId: string,
  opts: {
    /** Read at most this many bytes (a range read; a store that ignores it serves the whole). */
    maxBytes?: number;
    signal?: AbortSignal;
  } = {},
): Promise<OpenedAttachment | null> {
  const [row] = await listBoundReadRows(deps, orgId, conversationId, attachmentId);
  if (!row) return null;
  const got = await deps.storage.kernel(orgId).get(row.objectKey, {
    ...(opts.signal !== undefined && { signal: opts.signal }),
    // only a larger object is ranged (a range on an empty object is unsatisfiable)
    ...(opts.maxBytes !== undefined &&
      row.size > opts.maxBytes && { range: { start: 0, end: opts.maxBytes - 1 } }),
  });
  if (!got) return null;
  if (!storedMatches(deps.log, row, got.head, { orgId, conversationId })) {
    await got.body.cancel().catch(() => {});
    return null;
  }
  return { name: row.name, contentType: row.contentType, size: row.size, body: got.body };
}

/** Loads recorded metadata (size, PDF pages, etag, unsigned URI) for ready `read` copies. */
export async function loadMediaInfo(
  deps: Pick<AttachmentsDeps, "db" | "storage">,
  orgId: string,
  conversationId: string,
  ids: readonly string[],
): Promise<Map<string, MediaInfo>> {
  if (ids.length === 0) return new Map();
  const rows = await deps.db
    .selectFrom("attachments")
    .select(["id", "size", "pages", "etag", "object_key"])
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("purpose", "=", READ_PURPOSE)
    .where("status", "=", "ready")
    .where("id", "in", [...ids])
    .execute();
  const store = deps.storage.kernel(orgId);
  const result = new Map<string, MediaInfo>();
  for (const r of rows)
    result.set(r.id, {
      size: Number(r.size),
      pages: r.pages,
      etag: r.etag,
      uri: (await store.uri?.(r.object_key)) ?? `capybara://attachments/${r.id}`,
    });
  return result;
}

/** Fetches model-ready bytes for ready `read` copies bound to a conversation, with image caching. */
export async function fetchReadMedia(
  deps: Pick<AttachmentsDeps, "db" | "storage" | "log" | "cache">,
  orgId: string,
  conversationId: string,
  ids: readonly string[],
  caps?: ReadonlyMap<string, number>,
): Promise<Map<string, MediaBytes | null>> {
  const out = new Map<string, MediaBytes | null>();
  if (ids.length === 0) return out;
  const rows = await deps.db
    .selectFrom("attachments")
    .select(["id", "content_type", "object_key", "size", "etag"])
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("purpose", "=", READ_PURPOSE)
    .where("status", "=", "ready")
    .where("id", "in", [...ids])
    .execute();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const store = deps.storage.kernel(orgId);
  await Promise.all(
    ids.map(async (id) => {
      const r = byId.get(id);
      if (!r) return out.set(id, null);
      const cap = caps?.get(id);
      const where = { orgId, conversationId, attachmentId: id };
      // a whole image already scaled for the model: the cached copy, once the object checks out
      const cacheKey =
        cap === undefined && isImageContentType(r.content_type)
          ? modelImageKey(orgId, r)
          : undefined;
      const cached =
        cacheKey === undefined ? null : parseModelImage(await deps.cache.get(cacheKey));
      if (cached) {
        const head = await store.head(r.object_key);
        if (!head) return out.set(id, null);
        if (head.size !== Number(r.size) || !sameContent(deps.log, r.etag, head.etag, where)) {
          if (head.size !== Number(r.size)) {
            deps.log.warn(
              "attachment size changed after finalize; treating it as unavailable",
              where,
            );
          }
          return out.set(id, null);
        }
        return out.set(id, cached);
      }
      const want = cap !== undefined && cap < Number(r.size) ? Math.max(1, cap) : Number(r.size);
      const got = await store.get(
        r.object_key,
        want < Number(r.size) ? { range: { start: 0, end: want - 1 } } : undefined,
      );
      if (!got) return out.set(id, null);
      if (
        got.head.size !== Number(r.size) ||
        !sameContent(deps.log, r.etag, got.head.etag, where)
      ) {
        if (got.head.size !== Number(r.size)) {
          deps.log.warn(
            "attachment size changed after finalize; treating it as unavailable",
            where,
          );
        }
        await got.body.cancel().catch(() => {});
        return out.set(id, null);
      }
      // If the provider ignored the byte range and returned the whole object, slice to the cap.
      const all = await readAll(got.body);
      const data = all.byteLength === Number(r.size) ? all.subarray(0, want) : all;
      if (data.byteLength !== want) return out.set(id, null);
      const media = { mediaType: r.content_type, data };
      if (cacheKey === undefined) {
        return out.set(id, media);
      }
      // a whole image goes out as the model-sized copy (the stored object stays unchanged)
      const fitted = await fitImageForModel(media);
      if (fitted !== media) {
        await deps.cache.set(cacheKey, serializeModelImage(fitted), MODEL_IMAGE_CACHE_SECONDS);
      }
      out.set(id, fitted);
    }),
  );
  return out;
}

/**
 * Stores a `read` copy bound to the calling conversation, enforcing the per-conversation byte cap
 * and writing the unbound `pending` intent row before putting object bytes and binding the row.
 */
export async function storeReadFlow(
  deps: Pick<AttachmentsDeps, "db" | "storage" | "config">,
  orgId: string,
  conversationId: string,
  accountId: string | null,
  file: { name: string; contentType: string; data: Uint8Array },
  hooks: {
    insertReadIntent: (
      orgId: string,
      conversationId: string,
      accountId: string | null,
      r: ReadIntentInput,
    ) => Promise<void>;
    bindRead: (
      orgId: string,
      id: string,
      conversationId: string,
      size: number,
      etag: string | null,
    ) => Promise<void>;
  },
): Promise<StoreReadResult> {
  deps.storage.assertAvailable();
  const size = file.data.byteLength;
  const cap = deps.config.get().attachments.readMaxBytesPerConversation;
  if (cap === 0) return { ok: false, reason: "cap" };
  const used = await deps.db
    .selectFrom("attachments")
    .select(sql<string>`coalesce(sum(size), 0)`.as("n"))
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("purpose", "=", "read")
    .executeTakeFirst();
  if (Number(used?.n ?? 0) + size > cap) return { ok: false, reason: "cap" };

  const id = randomUUID();
  const key = objectKey(id, "read");
  const contentType = normalizeContentType(file.contentType);
  await hooks.insertReadIntent(orgId, conversationId, accountId, {
    id,
    key,
    name: file.name,
    contentType,
    size,
  });
  const head = await deps.storage
    .kernel(orgId)
    .put(key, file.data, { contentType: contentType || "application/octet-stream" });
  await hooks.bindRead(orgId, id, conversationId, head.size, head.etag ?? null);
  return { ok: true, attachmentId: id, size: head.size };
}

/** Inserts the unbound `pending` `read` intent row in its own transaction. */
export async function insertReadIntentTx(
  deps: Pick<AttachmentsDeps, "db" | "config">,
  orgId: string,
  conversationId: string,
  accountId: string | null,
  r: ReadIntentInput,
): Promise<void> {
  const { unboundTtlHours } = deps.config.get().attachments;
  const inserted = await deps.db.db
    .insertInto("attachments")
    .columns([
      "id",
      "org_id",
      "account_id",
      "name",
      "content_type",
      "size",
      "object_key",
      "status",
      "purpose",
      "expires_at",
    ])
    .expression((eb) =>
      eb
        .selectFrom("conversations")
        .select([
          sql.val(r.id).as("id"),
          "org_id",
          accountId === null ? "account_id" : sql.val(accountId).as("account_id"),
          sql.val(r.name).as("name"),
          sql.val(r.contentType).as("content_type"),
          sql.val(r.size).as("size"),
          sql.val(r.key).as("object_key"),
          sql.lit("pending").as("status"),
          sql.lit("read").as("purpose"),
          sql<Date>`now() + make_interval(hours => ${unboundTtlHours})`.as("expires_at"),
        ])
        .where("id", "=", conversationId)
        .where("org_id", "=", orgId),
    )
    .executeTakeFirst();
  if (Number(inserted.numInsertedOrUpdatedRows ?? 0) !== 1) {
    throw new Error(`conversation ${conversationId} not found in org ${orgId}`);
  }
}

/** Binds a `pending` `read` attachment to its conversation and marks it `ready`. */
export async function bindReadTx(
  db: KernelDb,
  orgId: string,
  id: string,
  conversationId: string,
  size: number,
  etag: string | null,
): Promise<void> {
  const bound = await db.db
    .updateTable("attachments")
    .set({ conversation_id: conversationId, status: "ready", expires_at: null, size, etag })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("purpose", "=", "read")
    .where("status", "=", "pending")
    .where("conversation_id", "is", null)
    .executeTakeFirst();
  if (Number(bound.numUpdatedRows) !== 1) {
    throw new Error(`read attachment ${id} is no longer pending; cannot bind it`);
  }
}
