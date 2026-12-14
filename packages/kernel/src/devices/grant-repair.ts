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
import { abandonedLaunch, owe, withdrawnTree } from "./grant-lifecycle.js";

// Task 4 owns journal stop retries. Rotate through at most 100 eligible bindings
// per org per sweep, leaving time for BullMQ backoff before re-owing tree work.
const dueBinding = sql<boolean>`updated_at<=now()-interval '1 minute' AND (
  ${abandonedLaunch} OR ${withdrawnTree} OR (tree_id IS NOT NULL AND status='stopping')
  OR (status NOT IN ('stopping','stopped') AND deadline IS NOT NULL
    AND (deadline<=now() OR revision>coalesce(acked_revision,1))))`;
const duePlacement = sql<boolean>`updated_at<=now()-interval '1 minute' AND (
  status IN ('sealed','retiring','retired') OR (status='installing' AND rotation_from IS NOT NULL))`;
@Injectable()
export class GrantRepair {
  constructor(
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}
  @LockedInterval("device-grant-repair", () => 30000)
  async sweep() {
    // org-filter: deployment-wide enumeration only. Each repair uses its own org transaction.
    const orgs = await asPlatform("find pending device grant deliveries", () =>
      sql<{ org_id: string }>`
 SELECT org_id FROM capybara.device_delegations WHERE revoked_at IS NULL AND expires_at<=now()+interval '15 minutes' AND (expires_at<=now() OR reminded_revision IS DISTINCT FROM revision)
 UNION SELECT org_id FROM capybara.device_work_bindings WHERE ${dueBinding}
 UNION SELECT org_id FROM capybara.device_service_placements WHERE ${duePlacement}
 UNION SELECT org_id FROM capybara.device_machines WHERE revoked_at IS NULL AND pending_ceiling_reductions!='[]'::jsonb`.execute(
        this.db.db,
      ),
    );
    for (const { org_id } of orgs.rows) await withOrgScope(org_id, () => this.repair(org_id));
  }
  @Transactional()
  async repair(orgId: string) {
    const grants = await this.db
      .selectFrom("device_delegations")
      .select([
        "id",
        "device_id",
        "revision",
        "expires_at",
        sql<boolean>`expires_at<=now()`.as("expired"),
      ])
      .where("org_id", "=", orgId)
      .where("revoked_at", "is", null)
      .where(
        sql<boolean>`expires_at<=now()+interval '15 minutes' AND (expires_at<=now() OR reminded_revision IS DISTINCT FROM revision)`,
      )
      .execute();
    for (const g of grants)
      await owe(this.outbox, {
        orgId,
        deviceId: g.device_id,
        id: g.id,
        revision: g.revision,
        kind: g.expired ? "expiry" : "reminder",
        expiresAt: g.expires_at.getTime(),
      });
    const bindings = await this.db
      .selectFrom("device_work_bindings")
      .select([
        "id",
        "device_id",
        "revision",
        "status",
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
        kind: b.abandoned ? "abandoned" : b.status === "stopping" ? "stop" : "refresh",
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
