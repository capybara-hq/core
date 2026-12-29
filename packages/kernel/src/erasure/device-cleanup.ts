import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { DevicesService } from "../devices/devices.service.js";
import { reloginParentBlocker } from "../dial-in/relogin-ownership.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";
import type { CloudStaging, CloudStep } from "./cloud-staging.js";
import {
  auditDebtDiscard,
  type DiscardRow,
  debtProjection,
  discardJournalBatch,
} from "./device-discard.js";
import { orgCatalogDrift } from "./org-catalog.js";
import { restartBlocker, restartHistory } from "./restart-history.js";

// Terminal erasure retains the provider destruction and ownership checks.
const dependents = [
  ...restartHistory,
  ["device_service_events", "extension, service, seq"],
  ["device_service_event_cursors", "extension, service"],
  ["device_host_services", "extension, service"],
  ["device_host_service_starts", "extension, service"],
  ["device_defaults", "account_id"],
  ["device_delegations", "id"],
  ["device_host_decisions", "id"],
  ["device_docker_service_tags", "tag"],
  ["device_provider_stop_evidence", "obligation_id"],
  ["device_provider_allocations", "parent_fs_allocation_id NULLS LAST, allocation_id"],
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
  ...restartHistory.map(([table]) => table),
  "automations",
  "background_tasks",
  "conversation_device_directories",
  "conversations",
  "device_conversation_notices",
  "device_defaults",
  "device_delegations",
  "device_host_services",
  "device_host_service_starts",
  "device_instances",
  "device_loopback_grants",
  "device_machines",
  "device_relogin",
  "device_private_hosts",
  "device_service_event_cursors",
  "device_service_events",
  "device_host_decisions",
  "device_local_launches",
  "conversation_local_read_slots",
  "device_docker_service_tags",
  "device_provider_stop_evidence",
  "device_provider_allocations",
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

async function foreignDeviceReference(db: KernelSchemaDb, orgId: string) {
  // org-filter: deployment-wide read checks device ownership against each dependent's org.
  return asPlatform("check device dependencies across org boundaries", async () => {
    const checks = scopedDeviceReferences.map(
      (table) => sql`EXISTS (
      SELECT FROM ${sql.id("capybara", table)} r JOIN capybara.devices d ON d.id=r.device_id
      WHERE (d.org_id=${orgId} OR r.org_id=${orgId}) AND d.org_id<>r.org_id
    )`,
    );
    checks.push(sql`EXISTS (
      SELECT FROM capybara.conversations r JOIN capybara.devices d ON d.id=r.local_title_candidate->>'deviceId'
      WHERE (d.org_id=${orgId} OR r.org_id=${orgId}) AND d.org_id<>r.org_id
    )`);
    const result = await sql<{
      survivor: boolean;
    }>`SELECT ${sql.join(checks, sql` OR `)} AS survivor`.execute(db);
    return result.rows[0]?.survivor;
  });
}

// The request clears progress on completion. Never manufacture a provider
// receipt or let a later instance inherit the earlier handoff.
const handedOff = sql`EXISTS (
  SELECT FROM capybara.data_erasure_requests r JOIN capybara.device_erasure_passes p ON p.org_id=r.org_id
  WHERE r.org_id=d.org_id AND r.kind='org' AND r.target_id=d.org_id
  AND r.stage IN ('objects','rows') AND p.phase='complete'
  AND r.progress->'cloudHandoffs'->d.id=jsonb_build_array(d.provider,extract(epoch from d.created_at)))`;

/** Recheck before bounded org row deletion while the admission fence is held. */
export async function orgDeviceBlocker(
  db: KernelSchemaDb,
  orgId: string,
): Promise<string | undefined> {
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId) return "org-scope";
  const restart = await restartBlocker(db, orgId);
  if (restart) return restart;
  if (await foreignDeviceReference(db, orgId)) return "shared-device-reference";
  const result =
    await sql`SELECT FROM capybara.devices d WHERE d.org_id=${orgId} AND d.files_destroyed_at IS NULL AND NOT ${handedOff}
    UNION ALL SELECT FROM capybara.device_instances WHERE org_id=${orgId}
    UNION ALL SELECT FROM capybara.device_machines WHERE org_id=${orgId} AND revoked_at IS NULL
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
    const restart = await restartBlocker(this.db.db, orgId, accountId);
    if (restart) return blocked(restart);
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
    if (!device) {
      const historical = await this.devices.eraseHistoricalMachine(orgId, accountId);
      return typeof historical === "object" ? blocked(historical.blocked) : { done: !historical };
    }

    // org-filter: deployment-wide read detects a surviving or inconsistent reference to the locked device.
    const survivor = await asPlatform(
      "check incoming references before retiring a personal device",
      () =>
        sql`SELECT FROM capybara.conversations WHERE device_id=${device.id}
        OR local_title_candidate->>'deviceId'=${device.id}
      UNION ALL SELECT FROM capybara.automations WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.permission_call_grants WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.background_tasks WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.sandbox_operation_intents i WHERE i.device_id=${device.id}
        AND (i.org_id<>${orgId} OR i.account_id<>${accountId} OR EXISTS (
          SELECT FROM capybara.conversations c WHERE c.id IN (i.conversation_id,i.root_conversation_id)))
      UNION ALL SELECT FROM capybara.device_conversation_notices WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.device_local_launches WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.conversation_local_read_slots WHERE device_id=${device.id}
      UNION ALL SELECT FROM capybara.device_instances WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_host_services WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_host_service_starts WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_service_events WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_service_event_cursors WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_docker_service_tags WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_provider_stop_evidence WHERE device_id=${device.id} AND org_id<>${orgId}
      UNION ALL SELECT FROM capybara.device_provider_allocations WHERE device_id=${device.id} AND org_id<>${orgId}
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
    // The device row is the ownership record of its replacement decisions. Keep it, and
    // the dependents below, until every decision naming it is gone.
    const decision = await reloginParentBlocker(this.db.db, device.id);
    if (decision) return blocked(decision);
    // After the existing personal-device proof and source retirement, drop
    // only the link to the account. The sealed request stays in this org.
    // A terminal pass owns the source link. Its first transaction may still
    // be invisible, so skip contested rows and let the owed check defer us.
    const detached = await sql`WITH page AS (
      SELECT i.allocation_id FROM capybara.device_create_intents i
      JOIN capybara.device_provider_allocations a ON a.org_id=i.org_id AND a.allocation_id=i.source_id
      WHERE i.org_id=${orgId} AND a.device_id=${device.id} AND a.state='retired'
        AND NOT EXISTS (SELECT FROM capybara.device_erasure_passes p WHERE p.org_id=i.org_id)
        AND i.phase IN ('pending','identified') AND i.engine_resource_id IS NOT DISTINCT FROM a.engine_resource_id
        AND (i.claim_until IS NULL OR i.claim_until<=clock_timestamp())
      ORDER BY i.allocation_id LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE OF i,a SKIP LOCKED)
      UPDATE capybara.device_create_intents i SET source_id=NULL,claim_generation=claim_generation+1,claim_until=NULL
      FROM page WHERE i.org_id=${orgId} AND i.allocation_id=page.allocation_id`.execute(this.db.db);
    if (Number(detached.numAffectedRows)) return { done: false };
    const owed = await sql`SELECT FROM capybara.device_create_intents i
      JOIN capybara.device_provider_allocations a ON a.org_id=i.org_id AND a.allocation_id=i.source_id
      WHERE i.org_id=${orgId} AND a.device_id=${device.id}
        AND (i.phase IN ('pending','identified') OR a.state <> 'retired') LIMIT 1`.execute(
      this.db.db,
    );
    if (owed.rows.length) return blocked("device-destruction-unverified");
    const released = await sql`WITH page AS (
      SELECT i.ctid FROM capybara.device_create_intents i
      JOIN capybara.device_provider_allocations a ON a.org_id=i.org_id AND a.allocation_id=i.source_id
      WHERE i.org_id=${orgId} AND a.device_id=${device.id} AND a.state='retired'
        AND i.phase NOT IN ('pending','identified')
      ORDER BY i.allocation_id LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE OF i)
      DELETE FROM capybara.device_create_intents i USING page WHERE i.ctid=page.ctid`.execute(
      this.db.db,
    );
    if (Number(released.numAffectedRows)) return { done: false };
    if (
      await discardJournalBatch(
        this.db.db,
        orgId,
        { scope: "account", deviceId: device.id, accountId },
        PURGE_BATCH_SIZE,
      )
    )
      return { done: false };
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
      let predicate: ReturnType<typeof sql>;
      if (table === "permission_authority_epochs") {
        predicate = sql`kind='device' AND id=${device.id}`;
      } else if (table === "device_generation_high_water") {
        predicate = sql`device_id::text=${device.id}`;
      } else {
        predicate = sql`device_id=${device.id}`;
      }
      const result = await sql<DiscardRow>`WITH page AS (
        SELECT ctid FROM ${relation} WHERE ${predicate} ORDER BY ${sql.raw(order)}
        LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE
      ) DELETE FROM ${relation} USING page WHERE ${relation}.ctid=page.ctid ${debtProjection(table)}`.execute(
        this.db.db,
      );
      const removed = Number(result.numAffectedRows);
      await auditDebtDiscard(this.db.db, orgId, "account", table, result.rows);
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
  async verifyOrgBatch(
    orgId: string,
    staging: Pick<CloudStaging, "step">,
  ): Promise<{ done: boolean; blocked?: string; cloud?: CloudStep }> {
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
    const restart = await restartBlocker(this.db.db, orgId);
    if (restart) return blocked(restart);
    const cloud = await staging.step(orgId);
    if (cloud) return { done: false, cloud };
    if (await this.devices.revokeOrgMachine(orgId)) return { done: false };
    const device = await this.db
      .selectFrom("devices as d")
      .select(["d.id", "d.files_destroyed_at"])
      .where("d.org_id", "=", orgId)
      .where((eb) =>
        eb.or([
          eb.and([eb("d.files_destroyed_at", "is", null), sql<boolean>`NOT ${handedOff}`]),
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
