import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { detachRevokedWork, stranded } from "./enrollment-debt.js";
import { abandonedLaunch, owe, withdrawnTree } from "./grant-lifecycle.js";

// Task 4 owns journal stop retries. Rotate through at most 100 eligible bindings
// per org per sweep, leaving time for BullMQ backoff before re-owing tree work.
const dueBinding = sql<boolean>`updated_at<=now()-interval '1 minute' AND (
  ${abandonedLaunch} OR ${withdrawnTree} OR (tree_id IS NOT NULL AND status='stopping'))`;
const duePlacement = sql<boolean>`updated_at<=now()-interval '1 minute'
  AND NOT EXISTS (SELECT FROM capybara.device_work_bindings b
    WHERE b.org_id=device_service_placements.org_id AND b.device_id=device_service_placements.device_id
      AND b.placement_id=device_service_placements.placement_id AND b.status<>'stopped')
  AND (status IN ('sealed','retiring') OR
    (status IN ('retired','stopped') AND next_spec ? 'recovery' AND install_dispatched_at IS NOT NULL
      AND CASE WHEN next_spec #>> '{recovery,stoppedPlacement}' = placement_id
        THEN status='retired' AND next_spec #>> '{recovery,verifyOnly}' IS DISTINCT FROM 'true'
        ELSE EXISTS (SELECT FROM capybara.device_machines m
          WHERE m.org_id=device_service_placements.org_id AND m.device_id=device_service_placements.device_id
            AND m.id=device_service_placements.machine_id AND m.account_id=device_service_placements.account_id
            AND m.revoked_at IS NULL AND m.consent->>'epoch'=device_service_placements.epoch)
        END
      AND EXISTS (SELECT FROM capybara.devices d WHERE d.org_id=device_service_placements.org_id
        AND d.id=device_service_placements.device_id AND d.owner_account_id=device_service_placements.account_id AND d.deleted_at IS NULL)
      AND next_spec #>> '{recovery,parked}' IS DISTINCT FROM 'true') OR (
    NOT coalesce(next_spec ? 'recovery',false) AND (status='retired' OR (status='installing' AND rotation_from IS NOT NULL))
    AND EXISTS (SELECT FROM capybara.device_owner_consents c
      JOIN capybara.device_machines m ON m.org_id=c.org_id AND m.device_id=c.device_id AND m.id=c.machine_id
      JOIN capybara.device_owner_consents enabled ON enabled.org_id=c.org_id AND enabled.device_id=c.device_id
        AND enabled.machine_id=c.machine_id AND enabled.epoch=c.epoch AND enabled.kind='hostServices'
        AND enabled.revoked_at IS NULL
      WHERE c.org_id=device_service_placements.org_id AND c.device_id=device_service_placements.device_id
        AND m.revoked_at IS NULL AND m.consent->>'epoch'=c.epoch AND m.consent->>'hostServices'='true'
        AND c.revoked_at IS NULL AND c.kind='service'
        AND c.service=device_service_placements.extension||'.'||device_service_placements.service
        AND c.files_digest=coalesce(device_service_placements.next_spec->>'digest',device_service_placements.digest))))`;
const prunable = sql<boolean>`status='stopped' AND stopped_at<now()-interval '10 minutes'
AND NOT EXISTS (
        -- recoverMessage needs positive stop evidence even after a decision closes.
        SELECT 1 FROM capybara.device_host_decisions d
        JOIN capybara.conversations c ON c.org_id=d.org_id AND c.id=d.conversation_id
          AND c.account_id=d.account_id AND c.device_id=d.device_id
        JOIN capybara.conversation_events e ON e.org_id=c.org_id AND e.conversation_id=c.id
          AND e.type='external_user_message' AND e.payload->>'messageId'=d.turn_id
        WHERE device_work_bindings.service='local-agents.agents' AND d.org_id=device_work_bindings.org_id AND d.device_id=device_work_bindings.device_id
          AND d.account_id=device_work_bindings.account_id AND d.conversation_id=device_work_bindings.conversation_id
          AND d.tree_id=device_work_bindings.tree_id AND d.placement_id=device_work_bindings.placement_id AND d.kind='message'
          AND d.decision->>'outcome' IN ('tree_gone','placement_sealed','reconciliation_pending','unsent')
          AND c.kind='external' AND c.deleted_at IS NULL AND c.external_delivered_seq>=0
          AND (e.payload->>'deliverySeq')::bigint>c.external_delivered_seq
      )`;
@Injectable()
export class GrantRepair {
  constructor(
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
  ) {}
  @LockedInterval("device-grant-repair", () => 30000, { runOnStart: true })
  async sweep(signal?: AbortSignal) {
    // org-filter: deployment-wide enumeration only. Each repair uses its own org transaction.
    const orgs = await asPlatform("find pending device grant deliveries", () =>
      sql<{ org_id: string }>`
 SELECT org_id FROM capybara.device_withdrawals WHERE state='complete' AND created_at<now()-interval '7 days'
 UNION SELECT org_id FROM capybara.device_work_bindings WHERE ${dueBinding} OR ${prunable}
 UNION SELECT org_id FROM capybara.device_service_placements WHERE ${duePlacement}
 UNION SELECT m.org_id FROM capybara.device_machines m WHERE ${stranded}
 UNION SELECT org_id FROM capybara.device_machines WHERE revoked_at IS NULL AND pending_ceiling_reductions!='[]'::jsonb`.execute(
        this.db.db,
      ),
    );
    for (const { org_id } of orgs.rows) {
      if (signal?.aborted) return;
      try {
        await withOrgScope(org_id, () => this.repair(org_id));
      } catch {
        this.log.warn("Device grant sweep failed for organization", { orgId: org_id });
      }
    }
  }
  async repair(orgId: string) {
    try {
      await this.repairWork(orgId);
    } catch {
      this.log.warn("Device work repair failed", { orgId });
    }
  }
  @Transactional()
  private async repairWork(orgId: string) {
    // Completed fences carry no authority. A delivery for a pruned ID is a no-op.
    await sql`WITH page AS (
      SELECT id FROM capybara.device_withdrawals WHERE org_id=${orgId}
      AND state='complete' AND created_at<now()-interval '7 days'
      ORDER BY created_at,id LIMIT 100 FOR UPDATE SKIP LOCKED
    ) DELETE FROM capybara.device_withdrawals w USING page
      WHERE w.org_id=${orgId} AND w.id=page.id`.execute(this.db.db);
    // Repair one device per transaction before taking any binding or placement locks.
    const orphan = await this.db
      .selectFrom("device_machines as m")
      .select("m.device_id")
      .where("m.org_id", "=", orgId)
      .where(stranded)
      .orderBy("m.device_id")
      .limit(1)
      .executeTakeFirst();
    if (orphan) {
      const device = await this.db
        .selectFrom("devices")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", orphan.device_id)
        .forNoKeyUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (device) {
        await this.ceilings.lock({ orgId, deviceId: device.id }, "device");
        await detachRevokedWork(this.db.db, orgId, device.id);
      }
    }
    // Preserve person-mode markers and the command journal. Neither is an
    // attribute of a disposable, conclusively stopped binding.
    await sql`WITH page AS (
      SELECT id FROM capybara.device_work_bindings WHERE org_id=${orgId} AND ${prunable}
      ORDER BY stopped_at,id LIMIT 500 FOR UPDATE SKIP LOCKED
    ) DELETE FROM capybara.device_work_bindings b USING page
      WHERE b.org_id=${orgId} AND b.id=page.id`.execute(this.db.db);
    const bindings = await this.db
      .selectFrom("device_work_bindings")
      .select([
        "id",
        "device_id",
        "revision",
        sql<boolean>`${abandonedLaunch} OR ${withdrawnTree}`.as("abandoned"),
      ])
      .where("org_id", "=", orgId)
      .where(dueBinding)
      .orderBy("updated_at")
      .orderBy("id")
      .limit(100)
      .forUpdate()
      .skipLocked()
      .execute();
    if (bindings.length)
      await this.db
        .updateTable("device_work_bindings")
        .set({ updated_at: sql`now()` })
        .where("org_id", "=", orgId)
        .where(
          "id",
          "in",
          bindings.map((b) => b.id),
        )
        .execute();
    for (const b of bindings)
      await owe(this.outbox, {
        orgId,
        deviceId: b.device_id,
        id: b.id,
        revision: b.revision,
        kind: b.abandoned ? "abandoned" : "stop",
      });
    const placements = await this.db
      .selectFrom("device_service_placements")
      .select(["device_id", "placement_id", "extension", "service", "rotation_from", "status"])
      .where("org_id", "=", orgId)
      .where(duePlacement)
      .orderBy("updated_at")
      .orderBy("placement_id")
      .limit(100)
      .forUpdate()
      .skipLocked()
      .execute();
    if (placements.length)
      await this.db
        .updateTable("device_service_placements")
        .set({ updated_at: sql`now()` })
        .where("org_id", "=", orgId)
        .where(
          "placement_id",
          "in",
          placements.map((p) => p.placement_id),
        )
        .execute();
    for (const p of placements)
      await owe(this.outbox, {
        orgId,
        deviceId: p.device_id,
        placementId:
          p.status === "installing" && p.rotation_from ? p.rotation_from : p.placement_id,
        extension: p.extension,
        service: p.service,
        kind: "rotate",
      });
    const ms = await this.db
      .selectFrom("device_machines")
      .select(["id", "device_id", "pending_ceiling_reductions"])
      .where("org_id", "=", orgId)
      .where("revoked_at", "is", null)
      .where(sql<boolean>`pending_ceiling_reductions!='[]'::jsonb`)
      .execute();
    for (const m of ms) {
      const head = m.pending_ceiling_reductions[0];
      if (!head) continue;
      const { epoch, revision } = head.expected;
      await this.outbox.add({
        queue: "cap-kernel-maintenance",
        name: "device-lower-ceiling",
        orgId,
        jobId: `device-lower-ceiling-${m.id}-${revision}`,
        data: { orgId, deviceId: m.device_id, machineId: m.id, epoch, revision },
      });
    }
  }
}
