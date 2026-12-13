import {
  type DeviceSignedOp,
  type DeviceSignedResult,
  OPERATION_RULES_MAX_APPROVALS,
  parseDeviceSignedOp,
  parseDeviceSignedResult,
  type SandboxHandle,
  SandboxScopeDeniedError,
  type SignedApproval,
  type SignedStatement,
  signedApprovalRefusalMessage,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";
import { sql } from "kysely";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
import type { KernelLogger } from "../log.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { DeviceProviders } from "../sandbox/providers.js";
import { SandboxProviderRegistryModule } from "../sandbox/providers.module.js";
import { jsonbBytes, SIGNED_OP_BYTES } from "./dto.js";

export const DEVICE_SIGNED_OPS_JOB = "device-signed-ops";
export const HOST_CONSENT_RETRY_JOB = "device-host-consent-retry";
export const PROJECT_SIGNATURE_REOFFER_JOB = "device-project-signature-reoffer";

export interface SignedOpsJobData {
  orgId: string;
  deviceId: string;
  seq: string;
}

@Injectable()
export class SignedOps {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(DeviceProviders) private readonly providers: DeviceProviders,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {}

  @Transactional({ propagation: "mandatory" })
  async owe(
    orgId: string,
    deviceId: string,
    input: DeviceSignedOp,
    hostRetryRequestId?: string,
  ): Promise<string> {
    const op = parseDeviceSignedOp(input);
    if (jsonbBytes(op) > SIGNED_OP_BYTES)
      throw new Error("Signed operation exceeds its storage limit");
    const db = this.kdb.db;
    const { signed_ops_last_seq: seq } = await db
      .updateTable("devices")
      .set({ signed_ops_last_seq: sql<string>`signed_ops_last_seq + 1` })
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .returning("signed_ops_last_seq")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("device_signed_ops")
      .values({
        org_id: orgId,
        device_id: deviceId,
        seq,
        kind: op.type,
        payload: JSON.stringify(op),
        ...(hostRetryRequestId !== undefined && { host_retry_request_id: hostRetryRequestId }),
      })
      .execute();
    await this.enqueue({ orgId, deviceId, seq });
    return seq;
  }

  @Transactional({ propagation: "mandatory" })
  private async enqueue(data: SignedOpsJobData, window?: number): Promise<void> {
    await this.outbox.add({
      queue: MAINTENANCE_QUEUE_NAME,
      name: DEVICE_SIGNED_OPS_JOB,
      jobId: `${DEVICE_SIGNED_OPS_JOB}-${data.deviceId}-${data.seq}${window === undefined ? "" : `-w${window}`}`,
      data,
      orgId: data.orgId,
    });
  }

  /** A reconnect gives the last pending delivery a fresh attempt if the queue lost its job. */
  @Transactional()
  async requeuePending(orgId: string, deviceId: string, window?: number): Promise<void> {
    const row = await this.kdb.db
      .selectFrom("device_signed_ops")
      .select("seq")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("acked_at", "is", null)
      .where("failed_reason", "is", null)
      .orderBy("seq", "desc")
      .executeTakeFirst();
    if (row) await this.enqueue({ orgId, deviceId, seq: row.seq }, window);
  }

  @Transactional({ propagation: "mandatory" })
  async cancelPending(orgId: string, deviceId: string): Promise<void> {
    await this.kdb.db
      .updateTable("device_signed_ops")
      .set({ failed_reason: "cancelled" })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("acked_at", "is", null)
      .where("failed_reason", "is", null)
      .execute();
  }

  /** Own the one attempt before dispatching the host start outside the transaction. */
  @Transactional()
  async claimHostRetry({ orgId, deviceId, seq }: SignedOpsJobData) {
    const device = await this.kdb.db
      .selectFrom("devices")
      .select("owner_account_id")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("deleted_at", "is", null)
      .where("logged_out_at", "is", null)
      .executeTakeFirst();
    if (!device?.owner_account_id) return null;
    const row = await this.kdb.db
      .updateTable("device_signed_ops")
      .set({ host_retry_claimed_at: new Date() })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("seq", "=", seq)
      .where("host_retry_request_id", "is not", null)
      .where("host_retry_claimed_at", "is", null)
      .where("acked_at", "is not", null)
      .returning(["host_retry_request_id", "payload"])
      .executeTakeFirst();
    if (row?.host_retry_request_id == null) return null;
    const op = parseDeviceSignedOp(row.payload);
    if (op.type !== "record" || op.approval.statement.kind !== "machine-consent") return null;
    return {
      accountId: device.owner_account_id,
      requestId: row.host_retry_request_id,
      subject: op.approval.statement.subject,
      approval: op.approval,
    };
  }

  /** The delivery log retains every superseded statement, including deliveries whose ack was lost. */
  @Transactional({ propagation: "mandatory" })
  async revokeProjectRecords(orgId: string, deviceId: string, path: string): Promise<void> {
    const records = await this.kdb.db
      .selectFrom("device_signed_ops")
      .select("payload")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("kind", "=", "record")
      .where(
        sql<boolean>`payload @> ${JSON.stringify({
          approval: {
            statement: {
              kind: "directory",
              lifetime: "device",
              subject: path,
            },
          },
        })}::jsonb`,
      )
      .orderBy("seq")
      .execute();
    const digests = new Set<string>();
    for (const row of records) {
      const op = parseDeviceSignedOp(row.payload);
      if (op.type === "record") digests.add(await statementDigestId(op.approval.statement));
    }
    await this.oweRevocations(orgId, deviceId, [...digests]);
  }

  /** A key removal revokes the delegations that relied on it and owes their digests in order. */
  @Transactional({ propagation: "mandatory" })
  async revokeKeyDelegations(
    orgId: string,
    accountId: string,
    keyId: string,
    deviceId?: string,
  ): Promise<string[]> {
    const db = this.kdb.db;
    let query = db
      .updateTable("device_delegations")
      .set({ revoked_at: sql<Date>`now()`, revoked_reason: "key_removed" })
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("revoked_at", "is", null)
      .where(sql<boolean>`signature->>'keyId' = ${keyId}`);
    if (deviceId !== undefined) query = query.where("device_id", "=", deviceId);
    const revoked = await query.returning(["id", "device_id", "statement"]).execute();
    const digestsByDevice = new Map<string, string[]>();
    for (const row of revoked) {
      const digests = digestsByDevice.get(row.device_id) ?? [];
      digests.push(await statementDigestId(row.statement as SignedStatement));
      digestsByDevice.set(row.device_id, digests);
      await audit(db, {
        orgId,
        actorAccountId: accountId,
        action: "device.delegation_revoked",
        target: row.id,
        detail: { deviceId: row.device_id, keyId, reason: "key_removed" },
      });
    }
    for (const [id, digests] of digestsByDevice) await this.oweRevocations(orgId, id, digests);
    return [...digestsByDevice.keys()];
  }

  private async oweRevocations(orgId: string, deviceId: string, digests: string[]) {
    for (let offset = 0; offset < digests.length; offset += 256)
      await this.owe(orgId, deviceId, {
        type: "revocations",
        digests: digests.slice(offset, offset + 256),
      });
  }

  /** Attach unacknowledged verifications at dispatch only. They are never part of a grant,
   * a stored operation scope, or the input forwarded to a running host service. */
  async withPending<T>(
    orgId: string,
    deviceId: string,
    approvals: SignedApproval[],
    send: (wire: SignedApproval[]) => Promise<T>,
  ): Promise<T> {
    const first = approvals[0];
    if (!first) return send(approvals);
    const keys = [...new Set(approvals.map((a) => a.keyId))];
    const rows = await this.kdb.db
      .selectFrom("device_signed_ops")
      .select(["seq", "payload"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("kind", "=", "remember")
      .where("acked_at", "is", null)
      .where("failed_reason", "is", null)
      .where(sql<string>`payload #>> '{approval,keyId}'`, "in", keys)
      .where(
        sql<string>`payload #>> '{approval,statement,keysEpoch}'`,
        "=",
        first.statement.keysEpoch,
      )
      .where(sql<boolean>`(payload #>> '{approval,statement,expiresAt}')::bigint > ${Date.now()}`)
      .orderBy("seq")
      .limit(OPERATION_RULES_MAX_APPROVALS + 1)
      .execute();
    if (!rows.length) return send(approvals);
    // A deferred assertion can be both the operation's authority and an unacknowledged
    // remember. Keep the authority copy and count each proof only once against the wire cap.
    const proofs = new Map<string, SignedApproval>();
    const proofId = async (a: SignedApproval) =>
      `${a.keyId}:${await statementDigestId(a.statement)}`;
    for (const approval of approvals) proofs.set(await proofId(approval), approval);
    for (const { payload } of rows) {
      const op = parseDeviceSignedOp(payload);
      if (op.type !== "remember") throw new Error("Unexpected pending verification");
      const id = await proofId(op.approval);
      if (!proofs.has(id)) proofs.set(id, { ...op.approval, rememberOnly: true });
    }
    if (proofs.size > OPERATION_RULES_MAX_APPROVALS)
      throw new SandboxScopeDeniedError(
        signedApprovalRefusalMessage(
          { reason: "full", kind: first.statement.kind },
          "Pending verifications exceed the approval limit. Retry after delivery.",
        ),
      );
    // A successful response acknowledges every bundled verification. A lost or negative
    // answer leaves delivery to the ordered outbox, including after an acknowledgement write fails.
    const result = await send([...proofs.values()]);
    try {
      await this.acknowledgeBundle(
        orgId,
        deviceId,
        rows.map((r) => r.seq),
      );
    } catch (error) {
      this.log.warn("Could not acknowledge bundled device verifications", {
        orgId,
        deviceId,
        error,
      });
    }
    return result;
  }

  @Transactional()
  private async acknowledgeBundle(orgId: string, deviceId: string, seq: string[]) {
    await this.kdb.db
      .updateTable("device_signed_ops")
      .set({ acked_at: new Date() })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("kind", "=", "remember")
      .where("seq", "in", seq)
      .where("acked_at", "is", null)
      .where("failed_reason", "is", null)
      .execute();
  }

  async deliver(data: SignedOpsJobData): Promise<void> {
    const { orgId, deviceId, seq } = data;
    await this.locks.run(
      `device-signed-ops:${orgId}:${deviceId}`,
      { ttlMs: 60_000, waitMs: 1_000 },
      async (lock) => {
        for (;;) {
          lock.lost.throwIfAborted();
          const row = await this.kdb.db
            .selectFrom("device_signed_ops")
            .select(["seq", "payload"])
            .where("org_id", "=", orgId)
            .where("device_id", "=", deviceId)
            .where("seq", "<=", seq)
            .where("acked_at", "is", null)
            .where("failed_reason", "is", null)
            .orderBy("seq")
            .executeTakeFirst();
          if (row === undefined) return;
          const device = await this.kdb.db
            .selectFrom("devices")
            .leftJoin("device_instances", "device_instances.device_id", "devices.id")
            .select(["devices.provider", "devices.logged_out_at", "device_instances.handle"])
            .where("devices.org_id", "=", orgId)
            .where("devices.id", "=", deviceId)
            .where("devices.deleted_at", "is", null)
            .executeTakeFirst();
          if (!device) return;
          const op = parseDeviceSignedOp(row.payload);
          let result: DeviceSignedResult;
          if (op.type !== "revocations" && op.approval.statement.expiresAt <= Date.now()) {
            await this.settle(
              { ...data, seq: row.seq },
              op,
              { applied: false, reason: "expired" },
              false,
            );
            continue;
          } else {
            const provider = this.providers.forDevice(device.provider)?.impl;
            if (
              device.logged_out_at ||
              !device.provider ||
              !provider?.deliverSigned ||
              !(await isExtensionEnabled(this.kdb.db, orgId, device.provider))
            )
              throw new Error("The signed operation's device cannot receive deliveries");
            const delivery = linkSignals([lock.lost]);
            delivery.deadline(25_000);
            try {
              result = parseDeviceSignedResult(
                await provider.deliverSigned(
                  { orgId, deviceId, handle: device.handle as SandboxHandle | null },
                  op,
                  delivery.signal,
                ),
              );
            } finally {
              delivery.dispose();
            }
          }
          lock.lost.throwIfAborted();
          await this.settle({ ...data, seq: row.seq }, op, result);
        }
      },
    );
  }

  @Transactional()
  private async settle(
    { orgId, deviceId, seq }: SignedOpsJobData,
    op: DeviceSignedOp,
    result: DeviceSignedResult,
    fromDevice = true,
  ) {
    const db = this.kdb.db;
    const row = await db
      .updateTable("device_signed_ops")
      .set(result.applied ? { acked_at: new Date() } : { failed_reason: result.reason })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("seq", "=", seq)
      .where("acked_at", "is", null)
      .where("failed_reason", "is", null)
      .returning("host_retry_request_id")
      .executeTakeFirst();
    if (row && !result.applied && fromDevice)
      await audit(db, {
        orgId,
        action: "device.signature_refused",
        target: deviceId,
        detail: { deviceId, seq, reason: result.reason },
      });
    if (row?.host_retry_request_id && result.applied) {
      await this.outbox.add({
        queue: MAINTENANCE_QUEUE_NAME,
        name: HOST_CONSENT_RETRY_JOB,
        jobId: `${HOST_CONSENT_RETRY_JOB}-${deviceId}-${seq}`,
        data: { orgId, deviceId, seq },
        orgId,
      });
    }
    if (
      row &&
      !result.applied &&
      op.type === "record" &&
      op.approval.statement.kind === "directory" &&
      op.approval.statement.lifetime === "device"
    ) {
      await this.outbox.add({
        queue: MAINTENANCE_QUEUE_NAME,
        name: PROJECT_SIGNATURE_REOFFER_JOB,
        jobId: `${PROJECT_SIGNATURE_REOFFER_JOB}-${deviceId}-${seq}`,
        data: { orgId, deviceId, seq },
        orgId,
      });
    }
  }
}

@Module({
  imports: [SandboxProviderRegistryModule],
  providers: [SignedOps],
  exports: [SignedOps],
})
export class SignedOpsModule {}
