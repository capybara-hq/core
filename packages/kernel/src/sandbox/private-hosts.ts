import { randomUUID } from "node:crypto";
import { canonicalHost, validatePrivateHost } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { deviceNotFound } from "../devices/errors.js";
import { changeAuthority } from "../devices/grant-lifecycle.js";
import { readEnrollment } from "../devices/owner-consent.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { type OrgRole, roleAtLeast } from "../orgs/roles.js";
import { PermissionAuthorityEpochStore } from "./permission-authority-epochs.js";
import { assertAuthorityWriteHeld, PermissionAuthorityLock } from "./permission-authority-lock.js";
import { PermissionCeilingWrites } from "./permission-ceiling-writes.js";
import { exactBrowserHost } from "./private-destination.js";
import { ServiceNetworks } from "./service-networks.js";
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
    @Inject(ServiceNetworks) private readonly networks: ServiceNetworks,
  ) {}

  /**
   * Remembers `host` on `deviceId`, audits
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
  }): Promise<DevicePrivateHost> {
    const { orgId, deviceId } = input;
    assertAuthorityWriteHeld({ orgId, deviceId }, "device");
    const host = canonicalHost(input.host);
    if (validatePrivateHost(host).length > 0)
      throw new ApiError("validation_failed", `${input.host} is not a private host`);
    const t = this.db.db;
    const enrollment = await readEnrollment(t, { orgId, deviceId, accountId: input.grantedBy });
    if (!enrollment) throw new ApiError("forbidden", "The device enrollment is unavailable.");
    const inserted = await sql<{ id: string }>`
      INSERT INTO capybara.device_private_hosts (id, org_id, device_id, host, approval_id, granted_by)
      SELECT ${randomUUID()}, d.org_id, d.id, ${host}, ${input.approvalId}, d.owner_account_id
      FROM capybara.devices d
      WHERE d.id = ${deviceId} AND d.org_id = ${orgId} AND d.deleted_at IS NULL
        AND d.owner_account_id = ${input.grantedBy}
      ON CONFLICT (device_id, host) WHERE revoked_at IS NULL DO NOTHING
      RETURNING id`.execute(t);
    const live = await this.liveRow(orgId, deviceId, host);
    if (!live || live.grantedBy !== input.grantedBy)
      throw new ApiError("forbidden", "Only the device's owner remembers a private host on it");
    if (inserted.rows.length === 0) return live;
    await this.networks.invalidate(orgId, deviceId);
    await audit(t, {
      actorAccountId: input.grantedBy,
      orgId,
      action: "device.private_host_granted",
      target: deviceId,
      detail: {
        hostId: live.id,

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
    await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    await this.locks.acquire(subject, { kind: "write", level: "device" });
    const row = await this.db
      .updateTable("device_private_hosts")
      .set({ revoked_at: new Date(), kill_tags: [], kill_acked_at: null })
      .where("id", "=", input.hostId)
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null)
      .returning(["id", "host"])
      .executeTakeFirst();
    if (!row) return false;
    const running = await this.db
      .selectFrom("sandbox_operation_intents")
      .select(["tag", "rules"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("legacy", "=", false)
      .where("method", "in", ["exec", "background"])
      .where("state", "in", ["admitted", "dispatching", "started-or-unknown", "background-running"])
      .execute();
    const tags = running
      .flatMap((r) =>
        r.tag && (!Array.isArray(r.rules?.privateHosts) || r.rules.privateHosts.includes(row.host))
          ? [r.tag]
          : [],
      )
      .sort();
    await this.db
      .updateTable("device_private_hosts")
      .set({ kill_tags: tags })
      .where("id", "=", row.id)
      .where("org_id", "=", orgId)
      .execute();
    await changeAuthority(this.db.db, this.outbox, orgId, "private-host", row.id, "host_withdrawn");
    await this.ceilings.publishLocked(
      subject,
      "device",
      (_rules, intent) => intent.tag !== null && tags.includes(intent.tag),
    );
    await this.networks.invalidate(orgId, deviceId);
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

/** A remembered destination follows the owner and device. Only the destination
 * crosses conversations. A once-only decision stays with its originating run. */
export async function browserPrivateHosts(
  db: KernelSchemaDb,
  input: { orgId: string; deviceId: string; accountId: string; conversationId: string },
): Promise<{ id: string; host: string }[]> {
  const { orgId, deviceId, accountId, conversationId } = input;
  const current = await readEnrollment(db, input);
  if (!current) return [];
  const rows = await db
    .selectFrom("approvals as a")
    .innerJoin("conversations as c", "c.org_id", "a.org_id")
    .innerJoin("runs as r", "r.id", "a.run_id")
    .leftJoin("device_private_hosts as h", (j) =>
      j
        .on("h.id", "=", sql<string>`a.detail->>'rememberedHostId'`)
        .on("h.org_id", "=", orgId)
        .on("h.device_id", "=", deviceId)
        .on("h.granted_by", "=", accountId)
        .on("h.revoked_at", "is", null),
    )
    .select(["a.id", "a.detail", "a.scope", "h.host", "h.id as hostId"])
    .where("a.org_id", "=", orgId)
    .where("c.org_id", "=", orgId)
    .where("c.id", "=", conversationId)
    .where("c.account_id", "=", accountId)
    .where("c.deleted_at", "is", null)
    .where("c.device_id", "=", deviceId)
    .whereRef("r.conversation_id", "=", "a.conversation_id")
    .where("r.trigger_account_id", "=", accountId)
    .where("r.automation_run_id", "is", null)
    .where("a.kind", "=", "network")
    .where("a.status", "=", "approved")
    .where("a.requested_for", "=", accountId)
    .where("a.decided_by", "=", accountId)
    .where((eb) =>
      eb.or([
        eb.and([eb("a.scope", "=", "always"), eb("h.id", "is not", null)]),
        eb.and([
          eb("a.scope", "=", "once"),
          eb("a.conversation_id", "=", conversationId),
          eb("r.status", "in", ["running", "queued", "waiting"]),
        ]),
      ]),
    )
    .execute();
  const destinations: { id: string; host: string }[] = [];
  const remembered = new Set<string>();
  for (const r of rows) {
    const d = r.detail as {
      sessionConfirmed?: boolean;
      class?: string;
      deviceId?: string;
      machineId?: string;
      epoch?: string;
      grantedHosts?: unknown;
    } | null;
    if (
      !d?.sessionConfirmed ||
      d.class !== "private" ||
      d.deviceId !== deviceId ||
      d.machineId !== current.machineId ||
      d.epoch !== current.ceiling.epoch ||
      !Array.isArray(d.grantedHosts)
    )
      continue;
    for (const host of d.grantedHosts) {
      if (!exactBrowserHost(host)) continue;
      // Concurrent approvals can refer to the same row. Count it once so
      // duplicate evidence cannot rotate an existing conversation's profile.
      if (r.scope === "always" && r.hostId && r.host === host && !remembered.has(r.hostId)) {
        remembered.add(r.hostId);
        destinations.push({ id: r.hostId, host });
      }
      if (r.scope === "once") destinations.push({ id: r.id, host });
    }
  }
  return destinations;
}
