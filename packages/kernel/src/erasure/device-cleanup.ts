import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { DevicesService } from "../devices/devices.service.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";
import { orgCatalogDrift } from "./org-catalog.js";

// Erase settled work before the grants, placements and enrollment it used.
const dependents = [
  ["device_service_events", "extension, service, seq"],
  ["device_service_event_cursors", "extension, service"],
  ["device_host_services", "extension, service"],
  ["device_defaults", "account_id"],
  ["device_delegations", "id"],
  ["device_host_decisions", "id"],
  ["device_enrollment_debts", "machine_id, id"],
  ["device_service_placements", "extension, service"],
  ["device_owner_consents", "id"],
  ["device_person_modes", "id"],
  ["device_service_access_events", "operation_id"],
  ["device_service_access_minutes", "minute"],
  ["device_service_network_history", "first_revision"],
  ["device_service_networks", "service"],
  ["device_work_bindings", "id"],
  ["device_machines", "id"],
  ["device_loopback_grants", "id"],
  ["device_site_grants", "id"],
  ["device_private_hosts", "id"],
  ["conversation_device_directories", "id"],
  ["device_projects", "name"],
  ["device_permission_reports", "device_id"],
  ["device_instance_destructions", "provider, instance_generation"],
  ["permission_authority_epochs", "id"],
  ["device_generation_high_water", "device_id"],
] as const;
const blocked = (reason: string) => ({ done: false, blocked: reason });

// Each relation names a device and an independent org. A foreign reference is a
// survivor, including non-FK runtime rows that could otherwise lose their lineage.
const scopedDeviceReferences = [
  "automations",
  "background_tasks",
  "conversation_device_directories",
  "conversations",
  "device_conversation_notices",
  "device_defaults",
  "device_delegations",
  "device_host_services",
  "device_instances",
  "device_loopback_grants",
  "device_machines",
  "device_private_hosts",
  "device_service_event_cursors",
  "device_service_events",
  "device_host_decisions",
  "device_enrollment_debts",
  "device_service_placements",
  "device_owner_consents",
  "device_person_modes",
  "device_service_access_events",
  "device_service_access_minutes",
  "device_service_network_history",
  "device_service_networks",
  "device_work_bindings",
  "device_site_grants",
  "permission_call_grants",
  "sandbox_operation_intents",
] as const;

/** Terminal erasure discards detached evidence without attesting that a command or host stopped.
 * Keep identifiers out of the audit because the subject is being erased. */
export async function auditDebtDiscard(
  db: KernelSchemaDb,
  orgId: string,
  scope: "account" | "org",
  count: number,
) {
  if (count > 0)
    await audit(db, {
      orgId,
      action: "device.enrollment_debt_discarded",
      detail: { reason: "terminal_erasure", scope, count },
    });
}

async function foreignDeviceReference(db: KernelSchemaDb, orgId: string) {
  // org-filter: deployment-wide read checks device ownership against each dependent's org.
  return asPlatform("check device dependencies across org boundaries", async () => {
    const checks = scopedDeviceReferences.map(
      (table) => sql`EXISTS (
      SELECT FROM ${sql.id("capybara", table)} r JOIN capybara.devices d ON d.id=r.device_id
      WHERE (d.org_id=${orgId} OR r.org_id=${orgId}) AND d.org_id<>r.org_id
    )`,
    );
    const result = await sql<{
      survivor: boolean;
    }>`SELECT ${sql.join(checks, sql` OR `)} AS survivor`.execute(db);
    return result.rows[0]?.survivor;
  });
}

/** Recheck before bounded org row deletion while the admission fence is held. */
export async function orgDeviceBlocker(
  db: KernelSchemaDb,
  orgId: string,
): Promise<string | undefined> {
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId) return "org-scope";
  if (await foreignDeviceReference(db, orgId)) return "shared-device-reference";
  const result =
    await sql`SELECT FROM capybara.devices WHERE org_id=${orgId} AND files_destroyed_at IS NULL
    UNION ALL SELECT FROM capybara.device_instances WHERE org_id=${orgId}
    UNION ALL SELECT FROM capybara.device_machines WHERE org_id=${orgId} AND (revoked_at IS NULL OR legacy_settlement_fence IS NOT NULL)
    UNION ALL SELECT FROM capybara.device_work_bindings WHERE org_id=${orgId} AND status <> 'stopped'
    UNION ALL SELECT FROM capybara.device_host_services WHERE org_id=${orgId} AND stop_owed_at IS NOT NULL
    UNION ALL SELECT FROM capybara.device_private_hosts WHERE org_id=${orgId} AND revoked_at IS NOT NULL AND kill_acked_at IS NULL
    UNION ALL SELECT FROM capybara.sandbox_operation_intents WHERE org_id=${orgId} AND
      (state NOT IN ('completed','revoked') OR (state='revoked' AND NOT revoke_acknowledged AND NOT owner_acknowledged_uncertain))
    UNION ALL SELECT FROM capybara.device_conversation_notices WHERE org_id=${orgId} LIMIT 1`.execute(
      db,
    );
  return result.rows.length ? "device-destruction-unverified" : undefined;
}

@Injectable()
export class AccountDeviceCleanup {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(DevicesService)
    private readonly devices: Pick<
      DevicesService,
      "retireForErasure" | "oweErasureVerification" | "eraseHistoricalMachine" | "revokeOrgMachine"
    >,
  ) {}

  /** The worker owns the request generation and org admission fence for this transaction. */
  @Transactional({ propagation: "mandatory" })
  async batch(orgId: string, accountId: string): Promise<{ done: boolean; blocked?: string }> {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== orgId) return blocked("account-scope");
    const drift = await orgCatalogDrift(this.db.db);
    if (drift) return blocked(drift);
    const account = await this.db
      .selectFrom("accounts")
      .select("id")
      .where("id", "=", accountId)
      .where("status", "=", "disabled")
      .where("erasure_requested", "=", true)
      .forUpdate()
      .executeTakeFirst();
    if (!account) return blocked("account-fence");
    const device = await this.db
      .selectFrom("devices")
      .select(["id", "deleted_at", "files_destroyed_at"])
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .orderBy("id")
      .limit(1)
      .forUpdate()
      .executeTakeFirst();
    if (!device) return { done: !(await this.devices.eraseHistoricalMachine(orgId, accountId)) };

    // org-filter: deployment-wide read detects a surviving or inconsistent reference to the locked device.
    const survivor = await asPlatform(
      "check incoming references before retiring a personal device",
      () =>
        sql`SELECT FROM capybara.conversations WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.automations WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.permission_call_grants WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.background_tasks WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.sandbox_operation_intents WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.device_conversation_notices WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.device_instances WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_host_services WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_service_events WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_service_event_cursors WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_enrollment_debts WHERE device_id=${device.id}
        AND (org_id<>${orgId} OR account_id<>${accountId})
      UNION ALL SELECT FROM capybara.device_host_decisions WHERE device_id=${device.id}
        AND (org_id<>${orgId} OR account_id<>${accountId})
      UNION ALL SELECT FROM capybara.device_service_placements WHERE device_id=${device.id}
        AND (org_id<>${orgId} OR account_id<>${accountId})
      UNION ALL SELECT FROM capybara.device_delegations WHERE device_id=${device.id}
        AND (org_id<>${orgId} OR account_id<>${accountId})

      UNION ALL SELECT FROM capybara.device_defaults WHERE device_id=${device.id}
        AND (org_id<>${orgId} OR account_id<>${accountId})
      UNION ALL SELECT FROM capybara.device_machines WHERE device_id=${device.id}
        AND (org_id<>${orgId} OR account_id<>${accountId})
      UNION ALL SELECT FROM capybara.device_site_grants g JOIN capybara.conversations c ON c.id=g.conversation_id
        WHERE g.device_id=${device.id} AND (g.org_id<>${orgId} OR c.org_id<>${orgId} OR c.account_id<>${accountId})
      UNION ALL SELECT FROM capybara.device_loopback_grants g JOIN capybara.conversations c ON c.id=g.conversation_id
        WHERE g.device_id=${device.id} AND (g.org_id<>${orgId} OR c.org_id<>${orgId} OR c.account_id<>${accountId})
      UNION ALL SELECT FROM capybara.conversation_device_directories g JOIN capybara.conversations c ON c.id=g.root_conversation_id
        WHERE g.device_id=${device.id} AND (g.org_id<>${orgId} OR c.org_id<>${orgId} OR c.account_id<>${accountId})
      UNION ALL SELECT FROM capybara.device_private_hosts WHERE device_id=${device.id}
        AND (org_id<>${orgId} OR granted_by<>${accountId})
      LIMIT 1`.execute(this.db.db),
    );
    if (survivor.rows.length) return blocked("personal-device-dependency");
    if (!device.deleted_at) {
      await this.devices.retireForErasure(orgId, accountId, device.id);
      return { done: false };
    }
    const proof = await this.verifyDevice(orgId, device);
    if (!proof.done) return proof;
    const pending =
      await sql`SELECT FROM capybara.device_work_bindings WHERE org_id=${orgId} AND device_id=${device.id} AND status <> 'stopped'
    UNION ALL SELECT FROM capybara.device_machines WHERE org_id=${orgId} AND device_id=${device.id} AND legacy_settlement_fence IS NOT NULL
    UNION ALL SELECT FROM capybara.device_host_services WHERE org_id=${orgId} AND device_id=${device.id} AND stop_owed_at IS NOT NULL
    UNION ALL SELECT FROM capybara.device_private_hosts WHERE org_id=${orgId} AND device_id=${device.id} AND revoked_at IS NOT NULL AND kill_acked_at IS NULL LIMIT 1`.execute(
        this.db.db,
      );
    if (pending.rows.length) return blocked("device-stop-unverified");
    const deps = await sql`WITH page AS (
    SELECT d.ctid FROM capybara.device_work_dependencies d JOIN capybara.device_work_bindings b ON b.id=d.binding_id AND b.org_id=d.org_id
    WHERE d.org_id=${orgId} AND b.device_id=${device.id}
    ORDER BY d.binding_id,d.authority_kind,d.authority_id LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE OF d)
    DELETE FROM capybara.device_work_dependencies d USING page WHERE d.ctid=page.ctid`.execute(
      this.db.db,
    );
    if (Number(deps.numAffectedRows)) return { done: false };
    for (const [table, order] of dependents) {
      const relation = sql.id("capybara", table);
      const predicate =
        table === "permission_authority_epochs"
          ? sql`kind='device' AND id=${device.id}`
          : table === "device_generation_high_water"
            ? sql`device_id::text=${device.id}`
            : sql`device_id=${device.id}`;
      const result = await sql`WITH page AS (
        SELECT ctid FROM ${relation} WHERE ${predicate} ORDER BY ${sql.raw(order)}
        LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE
      ) DELETE FROM ${relation} USING page WHERE ${relation}.ctid=page.ctid`.execute(this.db.db);
      const removed = Number(result.numAffectedRows);
      if (table === "device_enrollment_debts")
        await auditDebtDiscard(this.db.db, orgId, "account", removed);
      if (removed) return { done: false };
    }
    await this.db
      .deleteFrom("devices")
      .where("org_id", "=", orgId)
      .where("owner_account_id", "=", accountId)
      .where("id", "=", device.id)
      .execute();
    return { done: false };
  }

  /** The org admission fence is held and the org cannot be restored during this batch. */
  @Transactional({ propagation: "mandatory" })
  async verifyOrgBatch(orgId: string): Promise<{ done: boolean; blocked?: string }> {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== orgId) return blocked("org-scope");
    const org = await this.db
      .selectFrom("orgs")
      .select("deleted_at")
      .where("id", "=", orgId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!org?.deleted_at) return blocked("org-tombstone");
    if (await foreignDeviceReference(this.db.db, orgId)) return blocked("shared-device-reference");
    if (await this.devices.revokeOrgMachine(orgId)) return { done: false };
    const device = await this.db
      .selectFrom("devices as d")
      .select(["d.id", "d.files_destroyed_at"])
      .where("d.org_id", "=", orgId)
      .where((eb) =>
        eb.or([
          eb("d.files_destroyed_at", "is", null),
          eb.exists(
            eb
              .selectFrom("device_instances as i")
              .select("i.device_id")
              .where("i.org_id", "=", orgId)
              .whereRef("i.device_id", "=", "d.id"),
          ),
        ]),
      )
      .orderBy("d.id")
      .limit(1)
      .forUpdate("d")
      .executeTakeFirst();
    return device ? this.verifyDevice(orgId, device) : { done: true };
  }

  private async verifyDevice(
    orgId: string,
    device: { id: string; files_destroyed_at: Date | null },
  ): Promise<{ done: boolean; blocked?: string }> {
    const instance = await this.db
      .selectFrom("device_instances")
      .select("abandoned_at")
      .where("org_id", "=", orgId)
      .where("device_id", "=", device.id)
      .executeTakeFirst();
    if (instance?.abandoned_at) return blocked("device-provider-unavailable");
    if (instance) return blocked("device-destruction-unverified");
    if (device.files_destroyed_at) return { done: true };
    const reason = await this.devices.oweErasureVerification(orgId, device.id);
    return reason ? blocked(reason) : { done: false };
  }
}
