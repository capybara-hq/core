import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { kernelMeter } from "../infra/metrics/kernel-metrics.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
import type { KernelLogger } from "../log.js";
import { type Cluster, identify, KubernetesObjects, type Listed } from "./kubernetes-objects.js";

@Injectable()
export class DeviceKubernetesInventory {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
    @Inject(KubernetesObjects) private readonly objects: KubernetesObjects,
  ) {}
  @LockedCron("*/10 * * * *", { name: "device-kubernetes-inventory" })
  async sweep(signal: AbortSignal) {
    const linked = linkSignals([signal]);
    try {
      linked.deadline(300000);
      await this.run(linked.signal);
    } catch {
      this.log.warn("Device Kubernetes inventory incomplete");
    } finally {
      linked.dispose();
    }
  }
  async run(signal: AbortSignal) {
    const engine = await this.db
      .selectFrom("device_kubernetes_engines")
      .selectAll()
      .where("retired_at", "is", null)
      .executeTakeFirst();
    if (!engine) return;
    return this.objects.visit(engine.engine_id, engine.deployment_id, signal, async (cluster) => {
      const budget = new Map<string, number>();
      const unknown = kernelMeter().createCounter("capybara.device.kubernetes.unknown_objects");
      const items = await cluster.list();
      for (const item of items) {
        signal.throwIfAborted();
        const id = identify(item, cluster.namespace, cluster.deploymentId);
        if (!id) {
          unknown.add(1);
          continue;
        }
        const blocked =
          item.meta.deletionTimestamp != null ||
          (item.kind === "pvc" && (await cluster.hasPods(id.device)));
        // org-filter: deployment-wide resolve the exact allocation and commit the delete intent first.
        const result = await asPlatform("classify a listed device object", () =>
          this.claim(cluster, item, id, budget, blocked),
        );
        if (result === "unknown") {
          unknown.add(1);
          continue;
        }
        if (!result) continue;
        budget.set(result.org_id, (budget.get(result.org_id) ?? 0) + 1);
        try {
          await cluster.remove(item);
        } catch {
          // org-filter: deployment-wide mark the exact committed attempt uncertain, never replay it.
          await asPlatform("record uncertain device deletion", () => this.uncertain(result));
        }
      }
    });
  }
  @Transactional()
  private async claim(
    cluster: Cluster,
    item: Listed,
    id: NonNullable<ReturnType<typeof identify>>,
    budget: Map<string, number>,
    blocked: boolean,
  ) {
    const resource =
      id.role === "instance" ? item.meta.uid : item.kind === "pvc" ? item.meta.name : null;
    const {
      rows: [a],
    } = await sql<{ org_id: string; dead: boolean }>`
 SELECT a.org_id,(a.state='retired' OR (a.state='reserved' AND EXISTS (
 SELECT FROM capybara.device_create_intents i WHERE i.org_id=a.org_id AND i.source_id=a.allocation_id
 AND i.phase IN ('no_effect','abandoned_unresolved')))) AS dead
 FROM capybara.device_provider_allocations a
 JOIN capybara.device_kubernetes_engines e ON e.engine_id::text=a.engine_id AND e.deployment_id::text=a.deployment_id AND e.retired_at IS NULL
 WHERE a.allocation_id=${id.allocation} AND a.device_id=${id.device} AND a.provider='device-kubernetes'
 AND a.engine_id=${cluster.engineId} AND a.deployment_id=${cluster.deploymentId}
 AND a.resource_role=${item.kind === "pvc" ? "workspace" : "instance"}
 AND (${id.generation ?? null}::uuid IS NULL OR a.instance_generation=${id.generation ?? null})
 AND (a.engine_resource_id IS NULL OR ${resource}::text IS NULL OR a.engine_resource_id=${resource})
 FOR SHARE OF e,a`.execute(this.db.db);
    if (!a) return "unknown";
    if (!a.dead) return;
    const key = {
      org_id: a.org_id,
      allocation_id: id.allocation,
      object_kind: item.kind,
      object_uid: item.meta.uid,
    };
    await this.db
      .insertInto("device_kubernetes_inventory_sightings")
      .values({ ...key, engine_id: cluster.engineId })
      .onConflict((oc) =>
        oc
          .columns(["org_id", "allocation_id", "object_kind", "object_uid"])
          .doUpdateSet({ last_seen_at: sql`clock_timestamp()` }),
      )
      .execute();
    if (blocked || (budget.get(a.org_id) ?? 0) >= 20) return;
    const row = await this.db
      .updateTable("device_kubernetes_inventory_sightings")
      .set({ phase: "deleting", attempted_at: sql`clock_timestamp()`, attempts: sql`attempts+1` })
      .where("org_id", "=", key.org_id)
      .where("allocation_id", "=", key.allocation_id)
      .where("object_kind", "=", key.object_kind)
      .where("object_uid", "=", key.object_uid)
      .where("engine_id", "=", cluster.engineId)
      .where("phase", "=", "seen")
      .where("first_seen_at", "<=", sql<Date>`clock_timestamp()-interval '10 minutes'`)
      .returning("org_id")
      .executeTakeFirst();
    if (row) return key;
  }
  @Transactional()
  private async uncertain(key: {
    org_id: string;
    allocation_id: string;
    object_kind: Listed["kind"];
    object_uid: string;
  }) {
    await this.db
      .updateTable("device_kubernetes_inventory_sightings")
      .set({ phase: "outcome_unknown" })
      .where("org_id", "=", key.org_id)
      .where("allocation_id", "=", key.allocation_id)
      .where("object_kind", "=", key.object_kind)
      .where("object_uid", "=", key.object_uid)
      .where("phase", "=", "deleting")
      .execute();
  }
}
