import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { LockService } from "../../infra/lock/lock.service.js";
import { KubernetesClient } from "../../kubernetes/client.js";
import { loadInClusterConnection } from "../../kubernetes/in-cluster.js";
import { linkSignals } from "../../linked-signal.js";
import { attestDeviceCluster } from "./attest.js";
import { strandCluster } from "./cluster-lost.js";

type Measurement = { clusterUid: string; namespace: string; deploymentId: string };
type Confirmation = { engineId: string | null; measured: Measurement; lost?: string };
function refuse(): never {
  throw new ApiError(
    "device.unavailable",
    "Verify the Kubernetes device enrollment and outstanding cleanup before retrying.",
  );
}

@Injectable()
export class DeviceKubernetesEnrollment {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
  ) {}
  private read(lock = false) {
    const q = this.db
      .selectFrom("device_kubernetes_engines")
      .selectAll()
      .where("retired_at", "is", null);
    return (lock ? q.forUpdate() : q).executeTakeFirst();
  }
  private counts(id: string | null) {
    // org-filter: deployment-wide count blockers including tombstoned devices.
    return asPlatform("check device cluster enrollment blockers", async () => {
      const {
        rows: [counts],
      } = await sql<{
        devices: number;
        allocations: number;
        resources: number;
        recovery: number;
        lookups: number;
        orphans: number;
        intents: number;
      }>`SELECT
 (SELECT count(*)::int FROM capybara.devices WHERE provider='device-kubernetes') devices,
 (SELECT count(*)::int FROM capybara.device_provider_allocations WHERE provider='device-kubernetes' AND engine_id=${id} AND state<>'retired') allocations,
 (SELECT count(*)::int FROM capybara.device_cleanup_resources WHERE provider='device-kubernetes' AND engine_id=${id}) resources,
 (SELECT count(*)::int FROM capybara.device_cleanup_recovery JOIN capybara.device_cleanup_resources USING(key_version,digest) WHERE provider='device-kubernetes' AND engine_id=${id}) recovery,
 (SELECT count(*)::int FROM capybara.device_cleanup_lookups WHERE provider='device-kubernetes' AND engine_id=${id}) lookups,
 (SELECT count(*)::int FROM capybara.device_orphan_records WHERE provider='device-kubernetes' AND engine_id=${id}) orphans,
 (SELECT count(*)::int FROM capybara.device_create_intents WHERE provider='device-kubernetes' AND engine_id=${id} AND phase IN ('pending','identified')) intents`.execute(
        this.db.db,
      );
      return counts ?? refuse();
    });
  }
  async state() {
    const row = await this.read();
    return {
      engineId: row?.engine_id ?? null,
      namespace: row?.namespace,
      counts: await this.counts(row?.engine_id ?? null),
    };
  }
  async measure(signal: AbortSignal, engineId?: string): Promise<Measurement> {
    const cfg = this.config.get();
    const deploymentId = cfg.deployment.id;
    if (
      !deploymentId ||
      cfg.extensionHost.isolation?.backend !== "kubernetes" ||
      !cfg.devices.kubernetes
    )
      refuse();
    const client = new KubernetesClient(await loadInClusterConnection());
    try {
      const { clusterUid, namespace } = await attestDeviceCluster(
        { db: this.db, config: cfg.devices.kubernetes, deploymentId },
        client,
        signal,
        engineId,
      );
      return { clusterUid, namespace, deploymentId };
    } finally {
      await client.close();
    }
  }
  async current(signal: AbortSignal): Promise<{ engineId: string; deploymentId: string }> {
    const row = await this.read();
    const measured = await this.measure(signal, row?.engine_id);
    if (row) {
      if (
        row.deployment_id !== measured.deploymentId ||
        row.namespace !== measured.namespace ||
        row.cluster_uid !== measured.clusterUid
      )
        refuse();
      return { engineId: row.engine_id, deploymentId: measured.deploymentId };
    }
    return this.commit(signal, measured);
  }
  async enroll(signal: AbortSignal, confirmation: Confirmation) {
    const measured = await this.measure(signal);
    if (!same(measured, confirmation.measured)) refuse();
    return this.commit(signal, measured, confirmation);
  }
  private commit(signal: AbortSignal, measured: Measurement, confirmation?: Confirmation) {
    return this.locks.run(
      "device-kubernetes-enrollment",
      { ttlMs: 30000, waitMs: 10000 },
      async ({ lost }) => {
        const linked = linkSignals([signal, lost]);
        try {
          // org-filter: deployment-wide the single active engine and its enrollment audit.
          return await asPlatform("enroll the Kubernetes device engine", () =>
            this.write(linked.signal, measured, confirmation),
          );
        } finally {
          linked.dispose();
        }
      },
    );
  }
  @Transactional()
  private async write(signal: AbortSignal, measured: Measurement, confirmation?: Confirmation) {
    signal.throwIfAborted();
    const old = await this.read(true);
    const { deploymentId, clusterUid, namespace } = measured;
    if (!confirmation && old) {
      if (
        !same(measured, {
          clusterUid: old.cluster_uid,
          namespace: old.namespace,
          deploymentId: old.deployment_id,
        })
      )
        refuse();
      return { engineId: old.engine_id, deploymentId };
    }
    if (confirmation && confirmation.engineId !== (old?.engine_id ?? null)) refuse();
    const lost = confirmation?.lost !== undefined;
    if (lost) {
      if (
        !old ||
        old.deployment_id !== deploymentId ||
        confirmation?.lost !== `${old.cluster_uid} ${old.namespace}` ||
        (old.cluster_uid === clusterUid && old.namespace === namespace)
      )
        refuse();
    } else if (Object.values(await this.counts(old?.engine_id ?? null)).some((n) => n > 0))
      refuse();
    if (old)
      await this.db
        .updateTable("device_kubernetes_engines")
        .set({
          retired_at: sql`clock_timestamp()`,
          retired_reason: lost ? "cluster_lost" : "reenrolled",
        })
        .where("engine_id", "=", old.engine_id)
        .execute();
    const counts =
      lost && old ? await strandCluster(this.db, old.engine_id, old.deployment_id) : undefined;
    const engineId = randomUUID();
    const actor = confirmation ? "operator" : "system";
    await this.db
      .insertInto("device_kubernetes_engines")
      .values({
        engine_id: engineId,
        deployment_id: deploymentId,
        cluster_uid: clusterUid,
        namespace,
        enrolled_by: actor,
        retired_reason: null,
      })
      .execute();
    await audit(this.db.db, {
      action: lost ? "device_kubernetes.cluster_lost" : "device_kubernetes.enrolled",
      target: engineId,
      detail: { actor, engineId, oldEngineId: old?.engine_id ?? null, counts },
    });
    signal.throwIfAborted();
    return { engineId, deploymentId };
  }
}
function same(a: Measurement, b: Measurement) {
  return (
    a.clusterUid === b.clusterUid &&
    a.namespace === b.namespace &&
    a.deploymentId === b.deploymentId
  );
}
