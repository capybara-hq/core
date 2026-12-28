import { sql } from "kysely";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import {
  AGENT_AVATAR_CONTENT_TYPES,
  AGENT_AVATAR_DOWNLOAD_TTL_SECONDS,
  AGENT_AVATAR_TTL_HOURS,
  type AttachmentsDeps,
  type AttachmentView,
  notFound,
  readAll,
  SKILL_PACKAGE_TTL_HOURS,
  sameContent,
} from "./types.js";

/**
 * Reads a skill package upload's bytes for `POST /skills` unpacking (uploader only, `skill-package`
 * purpose only): finalizes first if still `pending`, extends expiry by {@link SKILL_PACKAGE_TTL_HOURS}
 * hours so cleanup does not remove it during processing, and verifies stored size and etag.
 */
export async function readSkillPackageFlow(
  deps: Pick<AttachmentsDeps, "db" | "storage" | "log">,
  orgId: string,
  accountId: string,
  id: string,
  hooks: {
    finalize: (orgId: string, accountId: string, id: string) => Promise<AttachmentView>;
    extendSkillPackage: (
      orgId: string,
      id: string,
    ) => Promise<{ object_key: string; size: string | number; etag: string | null } | undefined>;
  },
): Promise<Uint8Array> {
  deps.storage.assertAvailable();
  const row = await deps.db
    .selectFrom("attachments")
    .select(["status", "purpose", sql<boolean>`expires_at <= now()`.as("expired")])
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  if (row?.purpose !== "skill-package" || row.status === "deleting" || row.expired) {
    throw notFound();
  }
  if (row.status === "pending") await hooks.finalize(orgId, accountId, id);
  const live = await hooks.extendSkillPackage(orgId, id);
  if (!live) throw notFound();
  const got = await deps.storage.kernel(orgId).get(live.object_key);
  if (!got) throw notFound();
  if (
    got.head.size !== Number(live.size) ||
    !sameContent(deps.log, live.etag, got.head.etag, { orgId, attachmentId: id })
  ) {
    await got.body.cancel().catch(() => {});
    throw notFound();
  }
  return readAll(got.body);
}

/** Extends the expiry of a `ready` skill package upload and returns its storage metadata. */
export async function extendSkillPackageTx(db: KernelDb, orgId: string, id: string) {
  return db
    .updateTable("attachments")
    .set({ expires_at: sql<Date>`now() + make_interval(hours => ${SKILL_PACKAGE_TTL_HOURS})` })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("status", "=", "ready")
    .where("purpose", "=", "skill-package")
    .returning(["object_key", "size", "etag"])
    .executeTakeFirst();
}

/**
 * Marks a skill package upload as consumed inside the caller's transaction (row-locked; cleanup
 * deletes the zip later while unpacked files referenced by a skill version stay).
 */
export async function consumeSkillPackageTx(
  db: KernelDb,
  orgId: string,
  accountId: string,
  id: string,
): Promise<void> {
  const trx = db.db;
  const row = await trx
    .selectFrom("attachments")
    .select("status")
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("purpose", "=", "skill-package")
    .forUpdate()
    .executeTakeFirst();
  if (row?.status !== "ready") throw notFound();
  await trx
    .updateTable("attachments")
    .set({ status: "deleting", expires_at: sql<Date>`now()` })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .execute();
}

/**
 * Prepares an agent avatar upload to be saved into a profile (outside any transaction): verifies
 * uploader, `agent-avatar` purpose, image type, expiry, and agent ownership, finalizes if `pending`,
 * and extends expiry before consumption.
 */
export async function prepareAgentAvatarFlow(
  deps: Pick<AttachmentsDeps, "db" | "storage">,
  orgId: string,
  accountId: string,
  id: string,
  agentId: string,
  hooks: {
    finalize: (orgId: string, accountId: string, id: string) => Promise<AttachmentView>;
    extendAgentAvatar: (orgId: string, id: string) => Promise<void>;
  },
): Promise<void> {
  deps.storage.assertAvailable();
  const row = await deps.db
    .selectFrom("attachments")
    .select([
      "status",
      "purpose",
      "content_type",
      "agent_id",
      sql<boolean>`expires_at is not null and expires_at <= now()`.as("expired"),
    ])
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  if (
    row?.purpose !== "agent-avatar" ||
    row.status === "deleting" ||
    row.expired ||
    (row.agent_id !== null && row.agent_id !== agentId) ||
    !(AGENT_AVATAR_CONTENT_TYPES as readonly string[]).includes(row.content_type)
  ) {
    throw notFound();
  }
  if (row.status === "pending") await hooks.finalize(orgId, accountId, id);
  await hooks.extendAgentAvatar(orgId, id);
}

/** Extends the expiry of an unbound `ready` agent avatar upload. */
export async function extendAgentAvatarTx(db: KernelDb, orgId: string, id: string): Promise<void> {
  await db
    .updateTable("attachments")
    .set({ expires_at: sql<Date>`now() + make_interval(hours => ${AGENT_AVATAR_TTL_HOURS})` })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("status", "=", "ready")
    .where("agent_id", "is", null)
    .where("expires_at", "is not", null)
    .execute();
}

/**
 * Binds a ready avatar upload to `agentId` inside the caller's transaction (row-locked; clears
 * expiry so cleanup keeps it while the profile uses it).
 */
export async function consumeAgentAvatarTx(
  db: KernelDb,
  orgId: string,
  accountId: string,
  id: string,
  agentId: string,
): Promise<void> {
  const trx = db.db;
  const row = await trx
    .selectFrom("attachments")
    .select(["status", "agent_id"])
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("purpose", "=", "agent-avatar")
    .forUpdate()
    .executeTakeFirst();
  if (row?.status !== "ready" || (row.agent_id !== null && row.agent_id !== agentId)) {
    throw notFound();
  }
  await trx
    .updateTable("attachments")
    .set({ agent_id: agentId, expires_at: null })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .execute();
}

/**
 * Returns a short-lived presigned inline GET URL for the avatar upload bound to `agentId`, or
 * `null` when missing or replaced after finalize.
 */
export async function agentAvatarUrlFlow(
  deps: Pick<AttachmentsDeps, "db" | "storage" | "log">,
  orgId: string,
  agentId: string,
  id: string,
): Promise<string | null> {
  deps.storage.assertAvailable();
  const row = await deps.db
    .selectFrom("attachments")
    .select(["content_type", "object_key", "etag"])
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("agent_id", "=", agentId)
    .where("purpose", "=", "agent-avatar")
    .where("status", "=", "ready")
    .executeTakeFirst();
  if (!row) return null;
  const store = deps.storage.kernel(orgId);
  const head = await store.head(row.object_key);
  if (!head || !sameContent(deps.log, row.etag, head.etag, { orgId, attachmentId: id })) {
    return null;
  }
  return store.presignGet(row.object_key, {
    ttlSeconds: AGENT_AVATAR_DOWNLOAD_TTL_SECONDS,
    disposition: "inline",
    responseContentType: row.content_type,
  });
}
