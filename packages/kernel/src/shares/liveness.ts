import type { ShareEmbedClaims } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module, Optional } from "@nestjs/common";
import { type ExpressionBuilder, sql } from "kysely";
import { accessibleTo } from "../conversations/access.js";
import type { KernelDatabase } from "../db/kernel-schema.js";
import { enabledExtensionsQuery } from "../extensions/enabled.js";
import type { BlobRef } from "../files/blobs.service.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { parseOrgSettings } from "../orgs/settings.service.js";
import { UUID_RE } from "../ui/registry.js";
import { effectiveExternalSharing, readExternalSharing } from "./settings.js";
import { SHARE_CODE_RE } from "./share-code.js";

/** A share that may be opened now ({@link ShareLiveness}). */
export interface LiveShare {
  id: string;
  orgId: string;
  code: string;
  audience: "internal" | "external";
  conversationId: string | null;
  createdBy: string;
  createdByName: string;
  name: string;
  contentType: string;
  size: number;
  /** The blob of the current generation, read through `BlobsService` (size and etag checked). */
  blob: BlobRef;
  generation: number;
  expiresAt: Date | null;
}

/**
 * Whether its creator may still have the share open (file sharing spec §1, file library spec §6).
 * A share taken from a conversation: the conversation predicate of `ConversationAccess.isAccessible`
 * with the share's `created_by` as the viewer, over the conversation of the share's org (so a row can
 * never reach another org's conversation). A share made from the library (no conversation): the
 * creator's account is active and still a member of the share's org.
 */
export const creatorStillHasAccess = (eb: ExpressionBuilder<KernelDatabase, "file_shares">) =>
  eb.or([
    eb.and([
      eb("file_shares.conversation_id", "is", null),
      eb.exists(
        eb
          .selectFrom("accounts")
          .select(sql`1`.as("one"))
          .whereRef("accounts.id", "=", "file_shares.created_by")
          .where("accounts.status", "=", "active"),
      ),
      eb.exists(
        eb
          .selectFrom("memberships")
          .select(sql`1`.as("one"))
          .whereRef("memberships.account_id", "=", "file_shares.created_by")
          .whereRef("memberships.org_id", "=", "file_shares.org_id"),
      ),
    ]),
    eb.exists(
      eb
        .selectFrom("conversations")
        .select(sql`1`.as("one"))
        .whereRef("conversations.id", "=", "file_shares.conversation_id")
        .whereRef("conversations.org_id", "=", "file_shares.org_id")
        .where((c) =>
          accessibleTo(sql.ref<string>("file_shares.created_by"))(
            c as unknown as ExpressionBuilder<KernelDatabase, "conversations">,
          ),
        ),
    ),
  ]);

/**
 * Whether the share's bytes may still be served (file library spec §6): it points at a blob of its
 * org that is `ready`, and the library file it was made from is not deleted and is still its
 * creator's. Only a conversation's share may name no file (`source_file_id` is set null when the
 * file row is purged; the conversation checks still hold it); a library share whose file row is
 * gone never serves again, whether or not its revoke landed.
 */
export const shareSourceOk = (eb: ExpressionBuilder<KernelDatabase, "file_shares">) =>
  eb.and([
    eb.exists(
      eb
        .selectFrom("blobs")
        .select(sql`1`.as("one"))
        .whereRef("blobs.id", "=", "file_shares.blob_id")
        .whereRef("blobs.org_id", "=", "file_shares.org_id")
        .where("blobs.status", "=", "ready"),
    ),
    eb.or([
      eb.and([
        eb("file_shares.source_file_id", "is", null),
        eb("file_shares.conversation_id", "is not", null),
      ]),
      eb.exists(
        eb
          .selectFrom("files")
          .select(sql`1`.as("one"))
          .whereRef("files.id", "=", "file_shares.source_file_id")
          .whereRef("files.org_id", "=", "file_shares.org_id")
          .whereRef("files.account_id", "=", "file_shares.created_by")
          .where("files.status", "<>", "deleted"),
      ),
    ]),
  ]);

/**
 * The live check of a share (file sharing spec §1, file library spec §6), the one the open routes,
 * the HTML document token and share-scoped embed tokens use: not revoked, not expired, its blob
 * `ready` and its source file not deleted and still the creator's ({@link shareSourceOk}), the org
 * not deleted, its creator passes {@link creatorStillHasAccess} (for a conversation's share
 * `ConversationAccess.isAccessible`'s predicates: active account, still a member, the conversation
 * and its tree root not deleted, the agent not deleted and still visible to the creator; for a
 * library share: active account, still a member), and for an external share the effective external
 * sharing switch allows it now. The public code or id first resolves its org. Liveness is checked in
 * that org on every open, so turning sharing back on can restore access to an unexpired share.
 */
@Injectable()
export class ShareLiveness {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "fieldSource">,
    @Optional() @Inject(KERNEL_LOGGER) private readonly log?: KernelLogger,
  ) {}

  /** The live share with this code, or null (unknown, revoked, expired or not live). */
  async byCode(code: string): Promise<LiveShare | null> {
    if (!SHARE_CODE_RE.test(code)) return null;
    return this.findPublic("code", code);
  }

  /** The live share with this id (and generation, when given), or null. */
  async byId(shareId: string, generation?: number): Promise<LiveShare | null> {
    if (!UUID_RE.test(shareId)) return null;
    return this.findPublic("id", shareId, generation);
  }

  private async findPublic(column: "id" | "code", value: string, generation?: number) {
    // org-filter: deployment-wide lookup of a public share by its unique code or signed id
    const owner = await asPlatform("resolve the org of a public share link", () =>
      this.db
        .selectFrom("file_shares")
        .select(["id", "org_id"])
        .where(column, "=", value)
        .executeTakeFirst(),
    );
    if (!owner) return null;
    return withOrgScope(owner.org_id, () =>
      this.find({
        id: owner.id,
        orgId: owner.org_id,
        ...(column === "code" && { code: value }),
        ...(generation !== undefined && { generation }),
      }),
    );
  }

  /**
   * Whether a share-scoped embed token (file sharing spec §7) still holds, checked on every use:
   * the share is live at the token's generation, in the token's org, and `plugin` is enabled in
   * that org (`enabled.ts`: its switch, or always on). One query (plus the platform switch for an
   * external share).
   */
  async embedLive(plugin: string, c: ShareEmbedClaims): Promise<boolean> {
    if (!UUID_RE.test(c.shareId) || !UUID_RE.test(c.orgId)) return false;
    const share = await withOrgScope(c.orgId, () =>
      this.find({
        id: c.shareId,
        generation: c.generation,
        orgId: c.orgId,
        plugin,
      }),
    );
    return share !== null;
  }

  private async find(by: {
    code?: string;
    id: string;
    generation?: number;
    orgId: string;
    plugin?: string;
  }): Promise<LiveShare | null> {
    let q = this.db
      .selectFrom("file_shares")
      .innerJoin("orgs", "orgs.id", "file_shares.org_id")
      .innerJoin("accounts as creator", "creator.id", "file_shares.created_by")
      .innerJoin("blobs", (j) =>
        j
          .onRef("blobs.id", "=", "file_shares.blob_id")
          .onRef("blobs.org_id", "=", "file_shares.org_id"),
      )
      .select([
        "file_shares.id",
        "file_shares.org_id",
        "file_shares.code",
        "file_shares.audience",
        "file_shares.conversation_id",
        "file_shares.created_by",
        "creator.display_name",
        "file_shares.name",
        "file_shares.content_type",
        "file_shares.size",
        "file_shares.generation",
        "file_shares.expires_at",
        "orgs.settings",
        "blobs.id as blob_id",
        "blobs.object_key as blob_object_key",
        "blobs.size as blob_size",
        "blobs.etag as blob_etag",
      ])
      .where("orgs.deleted_at", "is", null)
      .where("file_shares.revoked_at", "is", null)
      .where((eb) =>
        eb.or([
          eb("file_shares.expires_at", "is", null),
          eb("file_shares.expires_at", ">", sql<Date>`now()`),
        ]),
      )
      .where((eb) =>
        creatorStillHasAccess(eb as unknown as ExpressionBuilder<KernelDatabase, "file_shares">),
      )
      .where((eb) =>
        shareSourceOk(eb as unknown as ExpressionBuilder<KernelDatabase, "file_shares">),
      );
    if (by.code !== undefined) q = q.where("file_shares.code", "=", by.code);
    q = q.where("file_shares.id", "=", by.id);
    if (by.generation !== undefined) q = q.where("file_shares.generation", "=", by.generation);
    q = q.where("file_shares.org_id", "=", by.orgId);
    const { orgId, plugin } = by;
    if (plugin !== undefined) {
      q = q.where((eb) =>
        eb.exists(
          eb
            .selectFrom(enabledExtensionsQuery(this.db.db, orgId).as("en"))
            .select("en.plugin")
            .where("en.plugin", "=", plugin),
        ),
      );
    }
    const row = await q.executeTakeFirst();
    if (!row) return null;
    if (row.audience === "external") {
      const platform = await readExternalSharing(this.db.db, this.config, this.log);
      const org = parseOrgSettings(row.settings).externalSharing;
      if (effectiveExternalSharing(platform.value, org) !== "allowed") return null;
    }
    return {
      id: row.id,
      orgId: row.org_id,
      code: row.code,
      audience: row.audience,
      conversationId: row.conversation_id,
      createdBy: row.created_by,
      createdByName: row.display_name,
      name: row.name,
      contentType: row.content_type,
      size: Number(row.size),
      blob: {
        id: row.blob_id,
        objectKey: row.blob_object_key,
        size: Number(row.blob_size),
        etag: row.blob_etag,
      },
      generation: row.generation,
      expiresAt: row.expires_at,
    };
  }
}

/** The one {@link ShareLiveness} (database and config only): the open routes and tokens use it. */
@Module({ providers: [ShareLiveness], exports: [ShareLiveness] })
export class ShareLivenessModule {}
