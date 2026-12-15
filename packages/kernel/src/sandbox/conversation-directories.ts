import { randomUUID } from "node:crypto";
import { validateSandboxPathShape } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { changeAuthority } from "../devices/grant-lifecycle.js";
import { assertDeviceAvailable } from "../devices/withdrawal-fence.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { PermissionAuthorityEpochStore } from "./permission-authority-epochs.js";
import { assertAuthorityWriteHeld } from "./permission-authority-lock.js";

/** A live approved directory of a conversation tree on a device. */
export interface ConversationDirectory {
  id: string;
  path: string;
}

/**
 * The live approved directories of the conversation tree rooted at `rootConversationId` on
 * `deviceId` (not revoked): the one read of these rows, by the owner rules
 * (`OperationRulesService`).
 */
export async function liveConversationDirectories(
  db: KernelSchemaDb,
  input: { orgId: string; rootConversationId: string; deviceId: string },
): Promise<ConversationDirectory[]> {
  const rows = await db
    .selectFrom("conversation_device_directories")
    .select(["id", "path"])
    .where("org_id", "=", input.orgId)
    .where("root_conversation_id", "=", input.rootConversationId)
    .where("device_id", "=", input.deviceId)
    .where("revoked_at", "is", null)
    .where(sql<boolean>`expires_at IS NULL`)
    .orderBy("path")
    .execute();
  return rows.map((r) => ({
    id: r.id,
    path: r.path,
  }));
}

/**
 * The directories a conversation may write on a device with an owner beyond its project, approved
 * in the conversation (device model simplification design, §5.2 "Extra writable directory"): valid
 * for that conversation tree only, until revoked, never a
 * project and never remembered on the device. A grant bumps the tree's root authority epoch in the
 * same transaction, so admissions and pending asks of that tree see it at once; the
 * owner rules read the rows under the same locks ({@link liveConversationDirectories}).
 */
@Injectable()
export class ConversationDirectories {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityEpochStore) private readonly epochs: PermissionAuthorityEpochStore,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  /**
   * Grants `path` to the tree rooted at `rootConversationId` on `deviceId`
   * (an existing live row of the same path keeps its id), audits `device.directory_granted` and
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
    await assertDeviceAvailable(t, orgId, deviceId);
    const owner = await t
      .selectFrom("devices")
      .select("owner_account_id")
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!owner || owner.owner_account_id !== input.grantedBy)
      throw new ApiError("forbidden", "Only the device's owner approves a directory on it");
    // The live-path index includes dated rows until the contract migration. Retire
    // the old identity and its work before inserting an independent owner decision.
    const legacy = await t
      .updateTable("conversation_device_directories")
      .set({ revoked_at: sql<Date>`clock_timestamp()` })
      .where("org_id", "=", orgId)
      .where("root_conversation_id", "=", rootConversationId)
      .where("device_id", "=", deviceId)
      .where("path", "=", path)
      .where("revoked_at", "is", null)
      .where(sql<boolean>`expires_at IS NOT NULL`)
      .returning("id")
      .executeTakeFirst();
    if (legacy) {
      const reason = "authority_changed";
      await changeAuthority(t, this.outbox, orgId, "directory", legacy.id, reason);
      await audit(t, {
        orgId,
        actorAccountId: input.grantedBy,
        action: "device.directory_revoked",
        target: deviceId,
        detail: { directoryId: legacy.id, rootConversationId, reason },
      });
    }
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
      })
      .onConflict((oc) =>
        oc
          .columns(["root_conversation_id", "device_id", "path"])
          .where("revoked_at", "is", null)
          .doUpdateSet({
            approval_id: input.approvalId,
            granted_by: input.grantedBy,
          })
          .where(sql<boolean>`conversation_device_directories.expires_at IS NULL`),
      )
      .returning(["id", "path"])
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
        ...(input.approvalId !== null && { approvalId: input.approvalId }),
      },
    });
    await this.bumpRoot(subject);
    return { id: row.id, path: row.path };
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
