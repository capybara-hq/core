import { type ExpressionBuilder, sql } from "kysely";
import { FILE_VERSIONS_MAX } from "../conversations/files.js";
import type { KernelDatabase } from "../db/kernel-schema.js";
import type { BlobRef, BlobsService } from "../files/blobs.service.js";
import { avatarColumns, personAvatarUrl } from "../identity/account-avatar.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { creatorStillHasAccess, shareSourceOk } from "./liveness.js";
import type { ExternalSharingState } from "./settings.js";
import {
  iso,
  resolveShareState,
  SHARE_RECENT_DAYS,
  type ShareAnchor,
  type ShareSource,
  type ShareView,
} from "./shares-types.js";

/** The list query: shares of the org, live and recent (unless `all`), newest first. */
export function buildShareViewsQuery(db: KernelDb, orgId: string, opts: { all?: boolean } = {}) {
  let q = db
    .selectFrom("file_shares")
    .innerJoin("accounts as creator", "creator.id", "file_shares.created_by")
    .select((eb) => [
      "file_shares.id",
      "file_shares.code",
      "file_shares.audience",
      "file_shares.conversation_id",
      "file_shares.file_id",
      "file_shares.source_file_id",
      "file_shares.source_path",
      "file_shares.name",
      "file_shares.content_type",
      "file_shares.size",
      "file_shares.generation",
      "file_shares.created_by",
      "creator.display_name",
      ...avatarColumns(eb, "creator", "creator"),
      "file_shares.created_at",
      "file_shares.expires_at",
      "file_shares.last_opened_at",
      "file_shares.revoked_at",
      "file_shares.revoke_reason",
      sql<boolean>`file_shares.expires_at IS NOT NULL AND file_shares.expires_at <= now()`.as(
        "expired",
      ),
      creatorStillHasAccess(eb as unknown as ExpressionBuilder<KernelDatabase, "file_shares">).as(
        "creator_ok",
      ),
      shareSourceOk(eb as unknown as ExpressionBuilder<KernelDatabase, "file_shares">).as(
        "source_ok",
      ),
      // a newer ready version (its blob ready too, as refresh requires) of the snapshot's file,
      // the creator's (refresh offered): the group and order `findNextShareVersion` uses,
      // including its fallback when the current file row is gone (the share's conversation,
      // versions made after the share last moved)
      sql<boolean>`file_shares.source_path IS NOT NULL AND EXISTS (
        SELECT 1 FROM capybara.files later
        JOIN capybara.blobs b ON b.org_id = later.org_id AND b.id = later.blob_id
          AND b.status = 'ready'
        LEFT JOIN capybara.files cur
          ON cur.org_id = file_shares.org_id
         AND cur.id = coalesce(file_shares.source_file_id, file_shares.file_id)
        WHERE later.org_id = file_shares.org_id
          AND later.account_id = file_shares.created_by
          AND later.status = 'ready'
          AND later.origin <> 'upload'
          AND later.source_path = file_shares.source_path
          AND later.source_conversation_id = CASE WHEN cur.id IS NOT NULL
            THEN cur.source_conversation_id ELSE file_shares.conversation_id END
          AND CASE WHEN cur.id IS NOT NULL
            THEN (later.created_at, later.id) > (cur.created_at, cur.id)
            ELSE later.created_at > file_shares.updated_at END
      )`.as("newer_delivery"),
    ])
    .where("file_shares.org_id", "=", orgId)
    .orderBy("file_shares.created_at", "desc")
    .orderBy("file_shares.id", "desc");
  if (!opts.all) {
    const since = sql<Date>`now() - make_interval(days => ${SHARE_RECENT_DAYS})`;
    q = q.where((eb) =>
      eb.or([
        eb.and([
          eb("file_shares.revoked_at", "is", null),
          eb.or([
            eb("file_shares.expires_at", "is", null),
            eb("file_shares.expires_at", ">", since),
          ]),
        ]),
        eb("file_shares.revoked_at", ">", since),
      ]),
    );
  }
  return q;
}

/** One row of the share list query. */
export type ViewRow = Awaited<
  ReturnType<ReturnType<typeof buildShareViewsQuery>["executeTakeFirstOrThrow"]>
>;

export function toShareView(
  r: ViewRow,
  external: ExternalSharingState,
  publicUrl: string | undefined,
): ShareView {
  const state = resolveShareState(r, external);
  return {
    id: r.id,
    code: r.code,
    url: publicUrl ? `${publicUrl.replace(/\/+$/, "")}/s/${r.code}` : null,
    audience: r.audience,
    conversationId: r.conversation_id,
    fileId: r.file_id,
    sourcePath: r.source_path,
    name: r.name,
    contentType: r.content_type,
    size: Number(r.size),
    generation: r.generation,
    createdBy: {
      id: r.created_by,
      displayName: r.display_name,
      avatarUrl: personAvatarUrl(r, "creator", r.created_by),
    },
    createdAt: r.created_at.toISOString(),
    expiresAt: iso(r.expires_at),
    lastOpenedAt: iso(r.last_opened_at),
    state,
    revokedAt: iso(r.revoked_at),
    revokeReason: r.revoke_reason,
    newerVersion: Boolean(r.newer_delivery) && state !== "revoked",
  };
}

/**
 * In the caller's transaction: locks the file row `FOR SHARE` while it is the account's, `ready`
 * and still on `blobId` (the blob the caller then locks; a hashing merge that moved the file
 * meanwhile refuses), so a delete waits for the caller, then revokes what it wrote; false
 * otherwise.
 */
export async function lockShareFile(
  db: KernelDb,
  orgId: string,
  accountId: string,
  fileId: string,
  blobId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom("files")
    .select("id")
    .where("id", "=", fileId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("status", "=", "ready")
    .where("blob_id", "=", blobId)
    .forShare()
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * The creator's newest ready version of a share's file made after the current one (the same
 * source conversation and source path; file library spec §6) whose bytes are still stored, or
 * null. The current file is the share's `source_file_id` (else `file_id`); when it no longer
 * exists, the group is the share's conversation and versions made after the share last moved.
 * At most {@link FILE_VERSIONS_MAX} candidates are looked at. Reads storage: no transaction open.
 */
export async function findNextShareVersion(
  db: KernelDb,
  blobs: Pick<BlobsService, "head">,
  orgId: string,
  s: ShareAnchor,
): Promise<ShareSource | null> {
  if (s.source_path === null) return null;
  const cur = await db
    .selectFrom("files")
    .select(["id", "source_conversation_id"])
    .where("org_id", "=", orgId)
    .where("id", "=", s.source_file_id ?? s.file_id)
    .executeTakeFirst();
  const group = cur ? cur.source_conversation_id : s.conversation_id;
  if (group === null) return null;
  const rows = await db
    .selectFrom("files as f")
    .innerJoin("blobs as b", (j) => j.onRef("b.id", "=", "f.blob_id").on("b.org_id", "=", orgId))
    .select([
      "f.id",
      "f.name",
      "f.content_type",
      "b.id as blob_id",
      "b.object_key",
      "b.size",
      "b.etag",
    ])
    .where("f.org_id", "=", orgId)
    .where("f.account_id", "=", s.created_by)
    .where("f.status", "=", "ready")
    .where("f.origin", "<>", "upload")
    .where("f.source_conversation_id", "=", group)
    .where("f.source_path", "=", s.source_path)
    .where("b.status", "=", "ready")
    // compared in SQL: a JS Date would drop the microseconds of the stored time
    .where((eb) =>
      cur
        ? eb(
            sql`(f.created_at, f.id)`,
            ">",
            sql`(SELECT c.created_at, c.id FROM capybara.files c
              WHERE c.org_id = ${orgId} AND c.id = ${cur.id})`,
          )
        : eb(
            "f.created_at",
            ">",
            sql<Date>`(SELECT sh.updated_at FROM capybara.file_shares sh
              WHERE sh.org_id = ${orgId} AND sh.id = ${s.id})`,
          ),
    )
    .orderBy("f.created_at", "desc")
    .orderBy("f.id", "desc")
    .limit(FILE_VERSIONS_MAX)
    .execute();
  for (const r of rows) {
    const blob: BlobRef = {
      id: r.blob_id,
      objectKey: r.object_key,
      size: Number(r.size),
      etag: r.etag,
    };
    if ((await blobs.head(orgId, blob)) === null) continue;
    return {
      id: r.id,
      name: r.name,
      contentType: r.content_type,
      sourcePath: s.source_path,
      blob,
    };
  }
  return null;
}
