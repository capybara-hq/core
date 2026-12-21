import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { recordOrphan, retireCloud, strandAllocation } from "../../erasure/cloud-outcomes.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform } from "../../infra/database/org-scope.js";

// The caller has already marked the locked engine lost in this transaction.
export function strandCluster(db: KernelDb, engineId: string, deploymentId: string) {
  // org-filter: deployment-wide all obligations on the single retired engine.
  return asPlatform("retire allocations of a lost device cluster", async () => {
    const provider = "device-kubernetes";
    await sql`SELECT d.id FROM capybara.devices d WHERE d.provider='device-kubernetes' AND EXISTS (
 SELECT FROM capybara.device_provider_allocations a WHERE a.org_id=d.org_id AND a.device_id=d.id
 AND a.provider=d.provider AND a.engine_id=${engineId} AND a.deployment_id=${deploymentId} AND a.state<>'retired')
 ORDER BY d.org_id,d.id FOR UPDATE OF d`.execute(db.db);
    const pending = await db
      .selectFrom("device_create_intents")
      .selectAll()
      .where("provider", "=", provider)
      .where("engine_id", "=", engineId)
      .where("deployment_id", "=", deploymentId)
      .where("phase", "in", ["pending", "identified"])
      .forUpdate()
      .execute();
    for (const i of pending) {
      if (i.phase !== "pending") throw new Error("An identified request requires cleanup first");
      await db
        .updateTable("device_create_intents")
        .set({ phase: "abandoned_unresolved", claim_until: null })
        .where("org_id", "=", i.org_id)
        .where("allocation_id", "=", i.allocation_id)
        .execute();
      await recordOrphan(db.db, "cluster_lost", i);
    }
    const allocations = await db
      .selectFrom("device_provider_allocations")
      .selectAll()
      .where("provider", "=", provider)
      .where("engine_id", "=", engineId)
      .where("deployment_id", "=", deploymentId)
      .where("state", "!=", "retired")
      .forUpdate()
      .execute();
    const devices = new Set<string>();
    for (const a of allocations) {
      await strandAllocation(db, a, "cluster_lost");
      const key = JSON.stringify([a.org_id, a.device_id]);
      if (devices.has(key)) continue;
      devices.add(key);
      await db
        .updateTable("devices")
        .set({ kubernetes_lost_allocation_id: a.allocation_id })
        .where("org_id", "=", a.org_id)
        .where("id", "=", a.device_id)
        .where("provider", "=", provider)
        .execute();
      await db
        .updateTable("device_instances")
        .set({
          fs_status: "lost",
          status: "none",
          handle: null,
          fs_handle: null,
          prev_provider: null,
          prev_handle: null,
          running_since: null,
          suspended_at: null,
          generation: sql`generation+1`,
        })
        .where("org_id", "=", a.org_id)
        .where("device_id", "=", a.device_id)
        .where("provider", "=", provider)
        .execute();
    }
    // A concurrent lookup promotion deletes its locked source. Wait for it
    // before opening the resource scan's READ COMMITTED snapshot.
    const lookups = await db
      .selectFrom("device_cleanup_lookups")
      .select(["key_version", "digest"])
      .where("provider", "=", provider)
      .where("engine_id", "=", engineId)
      .where("deployment_id", "=", deploymentId)
      .forUpdate()
      .execute();
    for (const key of lookups)
      await retireCloud(db.db, key, "abandoned_unresolved", "cluster_lost");
    const resources = await db
      .selectFrom("device_cleanup_resources")
      .select(["key_version", "digest"])
      .where("provider", "=", provider)
      .where("engine_id", "=", engineId)
      .where("deployment_id", "=", deploymentId)
      .forUpdate()
      .execute();
    for (const key of resources) await retireCloud(db.db, key, "abandoned", "cluster_lost");
    return {
      devices: devices.size,
      allocations: allocations.length,
      pending: pending.length,
      resources: resources.length,
      lookups: lookups.length,
    };
  });
}

// d and x are the device and its current instance. Expiring orphan records cannot
// authorize reset or erasure. Both callers lock the device before consuming this proof.
export const kubernetesLossProof = sql<boolean>`
 d.provider='device-kubernetes' AND d.engine_unauthorized_at IS NOT NULL
 AND x.provider=d.provider AND x.fs_status='lost' AND x.status='none'
 AND x.handle IS NULL AND x.fs_handle IS NULL AND x.prev_provider IS NULL AND x.prev_handle IS NULL
 AND EXISTS (
   SELECT FROM capybara.device_provider_allocations a JOIN capybara.device_kubernetes_engines e
   ON e.engine_id::text=a.engine_id AND e.deployment_id::text=a.deployment_id
   WHERE a.org_id=d.org_id AND a.device_id=d.id AND a.provider=d.provider
     AND a.allocation_id=d.kubernetes_lost_allocation_id AND a.state='retired'
     AND e.retired_at IS NOT NULL AND e.retired_reason='cluster_lost')
 AND NOT EXISTS (SELECT FROM capybara.device_provider_allocations a
   WHERE a.org_id=d.org_id AND a.device_id=d.id AND (a.state<>'retired' OR a.provider<>d.provider))
 AND NOT EXISTS (SELECT FROM capybara.device_provider_stop_evidence s
   WHERE s.org_id=d.org_id AND s.device_id=d.id AND s.settled_at IS NULL AND s.retired_at IS NULL)`;

export async function hasKubernetesClusterLoss(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
): Promise<boolean> {
  const result = await sql`SELECT FROM capybara.devices d JOIN capybara.device_instances x
 ON x.org_id=d.org_id AND x.device_id=d.id
 WHERE d.org_id=${orgId} AND d.id=${deviceId} AND ${kubernetesLossProof}`.execute(db);
  return result.rows.length === 1;
}
