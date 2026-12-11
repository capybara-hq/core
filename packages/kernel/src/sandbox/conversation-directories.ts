import { randomUUID } from "node:crypto";
import { validateSandboxPathShape } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { PermissionAuthorityEpochStore } from "./permission-authority-epochs.js";
import { assertAuthorityWriteHeld, PermissionAuthorityLock } from "./permission-authority-lock.js";

/** How long an approved directory stays writable for its conversation (spec §5.2: like `/add-dir`). */
export const CONVERSATION_DIRECTORY_TTL_HOURS = 24;

/** A live approved directory of a conversation tree on a device. */
export interface ConversationDirectory {
  id: string;
  path: string;
  expiresAt: Date;
}

/**
 * The live approved directories of the conversation tree rooted at `rootConversationId` on
 * `deviceId` (not revoked, not expired at `now`). The one read of these rows: the owner rules
 * (`OperationRulesService`) and {@link ConversationDirectories} both use it.
 */
export async function liveConversationDirectories(
  db: KernelSchemaDb,
  input: { orgId: string; rootConversationId: string; deviceId: string; now: Date },
): Promise<ConversationDirectory[]> {
  const rows = await db
    .selectFrom("conversation_device_directories")
    .select(["id", "path", "expires_at"])
    .where("org_id", "=", input.orgId)
    .where("root_conversation_id", "=", input.rootConversationId)
    .where("device_id", "=", input.deviceId)
    .where("revoked_at", "is", null)
    .where("expires_at", ">", input.now)
    .orderBy("path")
    .execute();
  return rows.map((r) => ({ id: r.id, path: r.path, expiresAt: r.expires_at }));
}

/**
 * The directories a conversation may write on a device with an owner beyond its project, approved
 * in the conversation (device model simplification design, §5.2 "Extra writable directory"): valid
 * for that conversation tree only, for {@link CONVERSATION_DIRECTORY_TTL_HOURS} hours, never a
 * project and never remembered on the device. A grant or a revoke bumps the tree's root authority
 * epoch in the same transaction, so admissions and pending asks of that tree see it at once; the
 * owner rules read the rows under the same locks ({@link liveConversationDirectories}).
 */
@Injectable()
export class ConversationDirectories {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(PermissionAuthorityEpochStore) private readonly epochs: PermissionAuthorityEpochStore,
  ) {}

  /**
   * Grants `path` to the tree rooted at `rootConversationId` on `deviceId` until 24 h from now
   * (an existing live row of the same path is renewed), audits `device.directory_granted` and
   * bumps the root epoch. The caller holds the root write lock of the subject. `grantedBy` is the
   * person who decided: only the device's owner, whom the ask was addressed to (anything else is
   * refused, so no other account's id is ever stored on the owner's rows).
   */
  @Transactional({ propagation: "mandatory" })
  async grantLocked(input: {
    orgId: string;
    rootConversationId: string;
    deviceId: string;
    path: string;
    approvalId: string | null;
    grantedBy: string;
  }): Promise<ConversationDirectory> {
    const { orgId, rootConversationId, deviceId, path } = input;
    const subject = { orgId, deviceId, rootConversationId };
    assertAuthorityWriteHeld(subject, "root");
    if (!path.startsWith("/") || path === "/" || validateSandboxPathShape(path).length > 0)
      throw new ApiError("forbidden", "An approved directory is a clean absolute path");
    const t = this.db.db;
    const owner = await t
      .selectFrom("devices")
      .select("owner_account_id")
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!owner || owner.owner_account_id !== input.grantedBy)
      throw new ApiError("forbidden", "Only the device's owner approves a directory on it");
    const expires = sql<Date>`now() + make_interval(hours => ${CONVERSATION_DIRECTORY_TTL_HOURS})`;
    const row = await t
      .insertInto("conversation_device_directories")
      .values({
        id: randomUUID(),
        org_id: orgId,
        root_conversation_id: rootConversationId,
        device_id: deviceId,
        path,
        approval_id: input.approvalId,
        granted_by: input.grantedBy,
        expires_at: expires,
      })
      .onConflict((oc) =>
        oc
          .columns(["root_conversation_id", "device_id", "path"])
          .where("revoked_at", "is", null)
          .doUpdateSet({
            approval_id: input.approvalId,
            granted_by: input.grantedBy,
            expires_at: expires,
          }),
      )
      .returning(["id", "path", "expires_at"])
      .executeTakeFirstOrThrow();
    await audit(t, {
      actorAccountId: input.grantedBy,
      orgId,
      action: "device.directory_granted",
      target: deviceId,
      detail: {
        directoryId: row.id,
        deviceId,
        conversationId: rootConversationId,
        path,
        lifetime: "conversation",
        expiresAt: row.expires_at,
        ...(input.approvalId !== null && { approvalId: input.approvalId }),
      },
    });
    await this.bumpRoot(subject);
    return { id: row.id, path: row.path, expiresAt: row.expires_at };
  }

  /** The live approved directories of a tree on a device ({@link liveConversationDirectories}). */
  async live(input: {
    orgId: string;
    rootConversationId: string;
    deviceId: string;
  }): Promise<ConversationDirectory[]> {
    return liveConversationDirectories(this.db.db, { ...input, now: new Date() });
  }

  /**
   * Revokes the live directory `id` of the tree rooted at `rootConversationId` on `deviceId` and
   * bumps the root epoch, so no later admission of the tree writes there; false when it was not
   * live. Takes the root write lock itself.
   */
  @Transactional()
  async revoke(input: {
    orgId: string;
    rootConversationId: string;
    deviceId: string;
    id: string;
  }): Promise<boolean> {
    const { orgId, rootConversationId, deviceId } = input;
    const subject = { orgId, deviceId, rootConversationId };
    await this.locks.acquire(subject, { kind: "write", level: "root" });
    const row = await this.db.db
      .updateTable("conversation_device_directories")
      .set({ revoked_at: new Date() })
      .where("id", "=", input.id)
      .where("org_id", "=", orgId)
      .where("root_conversation_id", "=", rootConversationId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    if (!row) return false;
    await this.bumpRoot(subject);
    return true;
  }

  private async bumpRoot(subject: {
    orgId: string;
    deviceId: string;
    rootConversationId: string;
  }): Promise<void> {
    const vector = await this.epochs.readLocked(subject);
    await this.epochs.bumpLocked("root", subject.rootConversationId, vector.root ?? 0);
  }
}
