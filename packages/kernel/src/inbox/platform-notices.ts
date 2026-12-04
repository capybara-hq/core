// Platform notices (`platform_notices`, plugin scope phase 3, ruling P3-22): what the super admins
// are told, until any one of them dismisses it. Written in the caller's transaction.
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { OwnedRef } from "../catalog/ownership.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { PLATFORM_ADMINS_TOPIC } from "../invalidation/hints.js";

export type PlatformNoticeKind = "ownership_transferred" | "push_auth_failed";

/** The `detail` of each platform notice kind. */
export interface PlatformNoticeDetails {
  /** An org's item was transferred to the platform. */
  ownership_transferred: {
    ref: OwnedRef;
    name: string;
    fromOrg: { id: string; name: string };
    reason: "owner_deleted" | "org_deleted" | "extension_upload_retired";
    /** How many orgs still use it. */
    usedBy: number;
  };
  /**
   * A push provider's credentials were refused on a delivery (mobile app spec §9.2); at most one
   * open notice per plugin ({@link addPushAuthNotice}).
   */
  push_auth_failed: { plugin: string };
}

export async function addPlatformNotice<K extends PlatformNoticeKind>(
  db: KernelSchemaDb,
  hints: HintPublisher,
  kind: K,
  detail: PlatformNoticeDetails[K],
): Promise<void> {
  await db
    .insertInto("platform_notices")
    .values({ id: randomUUID(), kind, detail: JSON.stringify(detail) })
    .execute();
  hints.publishAfterCommit([PLATFORM_ADMINS_TOPIC], { kind: "platform-inbox" });
}

/**
 * Tells the super admins that `plugin`'s push credentials were refused, unless a notice of that
 * kind naming the plugin is still open. The partial unique index
 * `platform_notices_push_auth_open_idx` (migration 0173) keeps it at one open notice per plugin
 * even when deliveries on several replicas fail at once.
 */
export async function addPushAuthNotice(
  db: KernelSchemaDb,
  hints: HintPublisher,
  plugin: string,
): Promise<void> {
  const detail: PlatformNoticeDetails["push_auth_failed"] = { plugin };
  const inserted = await db
    .insertInto("platform_notices")
    .values({ id: randomUUID(), kind: "push_auth_failed", detail: JSON.stringify(detail) })
    .onConflict((oc) =>
      oc
        .expression(sql`(detail ->> 'plugin')`)
        // literals, not parameters: PostgreSQL matches the partial index's predicate textually
        .where("kind", "=", sql.lit("push_auth_failed"))
        .where("dismissed_at", "is", null)
        .doNothing(),
    )
    .returning("id")
    .executeTakeFirst();
  if (inserted !== undefined) {
    hints.publishAfterCommit([PLATFORM_ADMINS_TOPIC], { kind: "platform-inbox" });
  }
}
