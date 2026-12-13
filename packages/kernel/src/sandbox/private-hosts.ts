import { randomUUID } from "node:crypto";
import {
  canonicalHost,
  parseSignedApproval,
  type SignedApproval,
  statementDigestId,
  validatePrivateHost,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { deviceNotFound } from "../devices/errors.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { type OrgRole, roleAtLeast } from "../orgs/roles.js";
import { SignedOps } from "../signing/signed-ops.js";
import { isExecutionMethod } from "./operation-authority-types.js";
import { PermissionAuthorityEpochStore } from "./permission-authority-epochs.js";
import { assertAuthorityWriteHeld, PermissionAuthorityLock } from "./permission-authority-lock.js";
import { PermissionCeilingWrites } from "./permission-ceiling-writes.js";
import { type PrivateHostPredecessor, privateHostProofDigest } from "./private-host-proof.js";

/** The outbox job a private host's revoke owes: kill the device's commands that may hold it. */
export const PRIVATE_HOST_REVOKE_JOB = "device-private-host-revoke";

/** The job id of {@link PRIVATE_HOST_REVOKE_JOB} for one revoked row (no `:`). */
export const privateHostRevokeJobId = (hostId: string): string =>
  `${PRIVATE_HOST_REVOKE_JOB}-${hostId}`;

/**
 * What {@link PRIVATE_HOST_REVOKE_JOB} carries: the revoked row. The exec tags to kill are the
 * row's `kill_tags`, and the row stays owed until `kill_acked_at` is set (`PrivateHostKills`).
 */
export interface PrivateHostRevokeData {
  orgId: string;
  deviceId: string;
  hostId: string;
}

/** A remembered private host of a device, as the device page lists it. */
export interface DevicePrivateHost {
  id: string;
  host: string;
  approvalId: string | null;
  grantedBy: string;
  createdAt: Date;
}

/**
 * The private hosts a device with an owner remembers (device model simplification design, §5.2,
 * §5.3, §6.2 "Remembered private hosts"): the owner's own approval of a private address in a
 * conversation, valid on the device until revoked. Every operation on the device carries the live
 * ones in its rules (`OperationRulesService`). A remember or a revoke bumps the device's authority
 * epoch in the same transaction, so admissions see it at once.
 *
 * Only the device's owner is ever stored as `granted_by`: the write itself selects the device row
 * with that owner (one statement), so a row naming another account is never written. The owner's
 * account erasure then deletes the device's rows with the device (revoked ones included); a row
 * naming someone else would be a foreign reference that blocks it (`AccountDeviceCleanup`).
 */
@Injectable()
export class DevicePrivateHosts {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(PermissionAuthorityEpochStore) private readonly epochs: PermissionAuthorityEpochStore,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(SignedOps) private readonly signedOps: SignedOps,
  ) {}

  /**
   * Remembers `host` on `deviceId` (only a signed recovery replaces a live proof), audits
   * `device.private_host_granted` and bumps the device epoch. The caller holds the device write
   * lock of `{ orgId, deviceId }`. `grantedBy` must be the device's owner: any other account is
   * refused (`forbidden`) and nothing is written. Returns the live row.
   */
  @Transactional({ propagation: "mandatory" })
  async rememberLocked(input: {
    orgId: string;
    deviceId: string;
    host: string;
    approvalId: string | null;
    grantedBy: string;
    signature?: SignedApproval | null;
    replace?: PrivateHostPredecessor | null;
  }): Promise<DevicePrivateHost> {
    const { orgId, deviceId } = input;
    assertAuthorityWriteHeld({ orgId, deviceId }, "device");
    const host = canonicalHost(input.host);
    if (validatePrivateHost(host).length > 0)
      throw new ApiError("validation_failed", `${input.host} is not a private host`);
    const t = this.db.db;
    const prior =
      input.replace && input.signature
        ? await t
            .selectFrom("device_private_hosts")
            .select(["id", "signature"])
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .where("host", "=", host)
            .where("id", "=", input.replace.id)
            .where(privateHostProofDigest, "=", input.replace.digest)
            .where("revoked_at", "is", null)
            .forUpdate()
            .executeTakeFirst()
        : undefined;
    if (input.replace !== undefined && !prior)
      throw new ApiError("conflict", `The remembered approval for ${host} changed. Approve again.`);
    // The matching row stays locked through the write. Only a new grant can insert a row.
    const signature = input.signature ? JSON.stringify(input.signature) : null;
    const inserted = prior
      ? await sql<{ id: string }>`
      UPDATE capybara.device_private_hosts h
      SET signature = ${signature}::jsonb, approval_id = ${input.approvalId}
      FROM capybara.devices d
      WHERE h.id = ${prior.id} AND h.org_id = ${orgId} AND h.device_id = ${deviceId}
        AND d.id = h.device_id AND d.org_id = h.org_id AND d.deleted_at IS NULL
        AND d.owner_account_id = ${input.grantedBy}
      RETURNING h.id`.execute(t)
      : await sql<{ id: string }>`
      INSERT INTO capybara.device_private_hosts (id, org_id, device_id, host, approval_id, granted_by, signature)
      SELECT ${randomUUID()}, d.org_id, d.id, ${host}, ${input.approvalId}, d.owner_account_id, ${signature}::jsonb
      FROM capybara.devices d
      WHERE d.id = ${deviceId} AND d.org_id = ${orgId} AND d.deleted_at IS NULL
        AND d.owner_account_id = ${input.grantedBy}
      ON CONFLICT (device_id, host) WHERE revoked_at IS NULL DO UPDATE
      SET signature = EXCLUDED.signature, approval_id = EXCLUDED.approval_id
      WHERE device_private_hosts.signature IS NULL AND EXCLUDED.signature IS NOT NULL
      RETURNING id`.execute(t);
    const live = await this.liveRow(orgId, deviceId, host);
    if (!live || live.grantedBy !== input.grantedBy)
      throw new ApiError("forbidden", "Only the device's owner remembers a private host on it");
    if (inserted.rows.length === 0) return live;
    if (prior?.signature && input.signature) {
      let old: SignedApproval | undefined;
      try {
        old = parseSignedApproval(prior.signature);
      } catch {
        // Malformed saved data must not prevent a fresh approval.
      }
      if (old?.statement.kind === "private-host" && old.statement.subject === host) {
        const digest = await statementDigestId(old.statement);
        if (digest !== (await statementDigestId(input.signature.statement)))
          await this.signedOps.owe(orgId, deviceId, { type: "revocations", digests: [digest] });
      }
    }
    await audit(t, {
      actorAccountId: input.grantedBy,
      orgId,
      action: "device.private_host_granted",
      target: deviceId,
      detail: {
        hostId: live.id,
        signed: input.signature != null,
        deviceId,
        host,
        ...(input.approvalId !== null && { approvalId: input.approvalId }),
      },
    });
    const vector = await this.epochs.readLocked({ orgId, deviceId });
    await this.epochs.bumpLocked("device", deviceId, vector.device ?? 0);
    return live;
  }

  /** The device's live remembered private hosts, oldest first. */
  async live(orgId: string, deviceId: string): Promise<DevicePrivateHost[]> {
    const rows = await this.db
      .selectFrom("device_private_hosts")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .orderBy("created_at")
      .orderBy("id")
      .execute();
    return rows.map(viewOf);
  }

  /**
   * Revokes the live remembered host `hostId` of `deviceId`: sets `revoked_at`, audits
   * `device.private_host_revoked`, publishes the device's authority (its epoch bumps, so new
   * admissions see the revocation at once, and its running and background commands are revoked,
   * each owing its provider-acknowledged `sandbox-operation-revoke`), and owes
   * {@link PRIVATE_HOST_REVOKE_JOB}, which kills those commands by their exec tags (kept on the row
   * as `kill_tags`; the kill stays owed until the device acknowledges it, `PrivateHostKills`). All
   * in one transaction under the device write lock. False when the row was not live.
   */
  @Transactional()
  async revoke(input: {
    orgId: string;
    deviceId: string;
    hostId: string;
    actorAccountId: string;
    /** Extra audit detail (a Platform tool call names itself). */
    auditDetail?: Record<string, unknown>;
  }): Promise<boolean> {
    const { orgId, deviceId } = input;
    const subject = { orgId, deviceId };
    // SignedOps advances the sequence on the device row before owing the operation.
    await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .forUpdate()
      .executeTakeFirst();
    await this.locks.acquire(subject, { kind: "write", level: "device" });
    const row = await this.db
      .updateTable("device_private_hosts")
      .set({ revoked_at: new Date(), kill_tags: [], kill_acked_at: null })
      .where("id", "=", input.hostId)
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .returning(["id", "host", "signature"])
      .executeTakeFirst();
    if (!row) return false;
    if (row.signature !== null) {
      const digest = await statementDigestId(parseSignedApproval(row.signature).statement);
      await this.signedOps.owe(orgId, deviceId, { type: "revocations", digests: [digest] });
    }
    // phase 1: the device cannot tell which command holds the host, so every running and
    // background command of the device is killed
    const running = await this.db
      .selectFrom("sandbox_operation_intents")
      .select(["operation_id", "method"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("state", "in", ["admitted", "dispatching", "started-or-unknown", "background-running"])
      .execute();
    const tags = running
      .filter((r) => isExecutionMethod(r.method as never))
      .map((r) => r.operation_id)
      .sort();
    await this.db
      .updateTable("device_private_hosts")
      .set({ kill_tags: tags })
      .where("id", "=", row.id)
      .where("org_id", "=", orgId)
      .execute();
    await this.ceilings.publishLocked(subject, "device", (_scope, intent) =>
      isExecutionMethod(intent.method as never),
    );
    await audit(this.db.db, {
      actorAccountId: input.actorAccountId,
      orgId,
      action: "device.private_host_revoked",
      target: deviceId,
      detail: {
        hostId: row.id,
        deviceId,
        host: row.host,
        killed: tags.length,
        ...input.auditDetail,
        signed: row.signature !== null,
      },
    });
    await this.outbox.add({
      queue: "cap-kernel-maintenance",
      name: PRIVATE_HOST_REVOKE_JOB,
      jobId: privateHostRevokeJobId(row.id),
      data: { orgId, deviceId, hostId: row.id } satisfies PrivateHostRevokeData,
      orgId,
    });
    return true;
  }

  /**
   * The live remembered hosts of `deviceId` for the device page (`GET …/private-hosts`): its owner
   * or an org admin (absent `role`: the owner only); anyone else gets `device.not_found`.
   */
  async listFor(input: {
    orgId: string;
    accountId: string;
    role?: OrgRole;
    deviceId: string;
  }): Promise<{ items: DevicePrivateHost[] }> {
    await this.assertCanManage(input);
    return { items: await this.live(input.orgId, input.deviceId) };
  }

  /**
   * Revokes a remembered host from the device page or the Platform tool (`DELETE
   * …/private-hosts/:id`): its owner or an org admin ({@link revoke}); a row that is not live is
   * `device.private_host_not_found`. A revoke only narrows what the device may reach.
   */
  async revokeFor(input: {
    orgId: string;
    accountId: string;
    role?: OrgRole;
    deviceId: string;
    hostId: string;
    auditDetail?: Record<string, unknown>;
  }): Promise<void> {
    await this.assertCanManage(input);
    const revoked = await this.revoke({
      orgId: input.orgId,
      deviceId: input.deviceId,
      hostId: input.hostId,
      actorAccountId: input.accountId,
      ...(input.auditDetail !== undefined && { auditDetail: input.auditDetail }),
    });
    if (!revoked)
      throw new ApiError(
        "device.private_host_not_found",
        "This device remembers no such private host; it may have been revoked already.",
      );
  }

  /** The device is live in the org and `accountId` owns it or is an org admin; else not found. */
  private async assertCanManage(input: {
    orgId: string;
    accountId: string;
    role?: OrgRole;
    deviceId: string;
  }): Promise<void> {
    const device = await this.db
      .selectFrom("devices")
      .select("owner_account_id")
      .where("id", "=", input.deviceId)
      .where("org_id", "=", input.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    const admin = input.role !== undefined && roleAtLeast(input.role, "admin");
    if (!device || (device.owner_account_id !== input.accountId && !admin)) throw deviceNotFound();
  }

  private async liveRow(
    orgId: string,
    deviceId: string,
    host: string,
  ): Promise<DevicePrivateHost | undefined> {
    const row = await this.db
      .selectFrom("device_private_hosts")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("host", "=", host)
      .where("revoked_at", "is", null)
      .executeTakeFirst();
    return row && viewOf(row);
  }
}

function viewOf(r: {
  id: string;
  host: string;
  approval_id: string | null;
  granted_by: string;
  created_at: Date;
}): DevicePrivateHost {
  return {
    id: r.id,
    host: r.host,
    approvalId: r.approval_id,
    grantedBy: r.granted_by,
    createdAt: r.created_at,
  };
}
