import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { z } from "zod";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import type { ObjectMeta, ObjectMetaInput } from "../../kubernetes/types.js";
import type { DeviceClusterDeps } from "./attest.js";
import { type deviceObjects, prefix } from "./objects.js";
import { insist, owned, read, remove, type Session } from "./session.js";

const planSchema = z
  .array(
    z
      .object({
        kind: z.enum(["pods", "networkPolicies", "persistentVolumeClaims"]),
        name: z.string().min(1),
        labels: z.record(z.string(), z.string()),
        uid: z.string().uuid().optional(),
      })
      .strict(),
  )
  .length(8);
type Plan = z.infer<typeof planSchema>;
type Objects = ReturnType<typeof deviceObjects>;

export function probeObjects(first: Objects, second: Objects): Plan {
  const plan: Plan = [];
  function add(
    kind: Plan[number]["kind"],
    { metadata: { name, labels } }: { metadata: ObjectMetaInput },
  ) {
    insist(labels);
    plan.push({ kind, name, labels });
  }
  // Keep both isolation policies in place until every pod is gone.
  for (const pod of [first.instance, first.egress, second.egress]) add("pods", pod);
  for (const policy of [...first.policies, ...second.policies]) add("networkPolicies", policy);
  add("persistentVolumeClaims", first.pvc);
  return planSchema.parse(plan);
}

export async function cleanProbe(
  s: Session,
  deploymentId: string,
  plan: Plan,
  persist: () => Promise<void>,
) {
  for (const item of plan) {
    const labels = item.labels;
    insist(
      labels[`${prefix}deployment`] === deploymentId &&
        labels[`${prefix}owner`] === "kernel" &&
        labels[`${prefix}device`] &&
        labels[`${prefix}allocation`] &&
        labels[`${prefix}role`],
    );
  }
  for (const item of plan) {
    await s.check();
    const resource = s.client[item.kind];
    const found = await read<{ metadata: ObjectMeta }>(
      resource.get(s.namespace, item.name, { signal: s.signal }),
    );
    if (!found) continue;
    owned(found.metadata, item, s.namespace);
    if (!item.uid) {
      item.uid = found.metadata.uid;
      await persist();
    }
    insist(item.uid === found.metadata.uid);
    await remove(s, resource, found.metadata);
  }
}

// Only short ledger writes run inside transactions. Each create, including one
// whose response is lost, already has a durable name and random ownership labels.
export class ProbeCleanup {
  readonly txHost: TransactionHost;
  constructor(
    private readonly deps: DeviceClusterDeps & { txHost: TransactionHost },
    private readonly deployment: string,
    private readonly cluster: string,
  ) {
    this.txHost = deps.txHost;
  }
  private scope(run: string) {
    return sql`run_id=${run} AND deployment_id=${this.deployment} AND cluster_uid=${this.cluster} AND namespace=${this.deps.config.namespace}`;
  }
  @Transactional({ propagation: "requires_new" })
  async begin(plan: Plan) {
    const run = randomUUID();
    await sql`INSERT INTO capybara.device_kubernetes_probe_cleanup(deployment_id,cluster_uid,namespace,run_id,objects) VALUES(${this.deployment},${this.cluster},${this.deps.config.namespace},${run},jsonb_build_object('items',${JSON.stringify(plan)}::jsonb))`.execute(
      this.deps.db.db,
    );
    return run;
  }
  @Transactional({ propagation: "requires_new" })
  private async save(run: string, plan: Plan, creating = false) {
    const result =
      await sql`UPDATE capybara.device_kubernetes_probe_cleanup SET objects=jsonb_set(objects,'{items}',${JSON.stringify(plan)}::jsonb)
 WHERE ${this.scope(run)} ${creating ? sql`AND NOT (objects ? 'settleAfter')` : sql``} RETURNING run_id`.execute(
        this.deps.db.db,
      );
    insist(result.rows.length === 1);
  }
  @Transactional({ propagation: "requires_new" })
  private async retire(run: string) {
    await sql`DELETE FROM capybara.device_kubernetes_probe_cleanup WHERE ${this.scope(run)}`.execute(
      this.deps.db.db,
    );
  }
  async track(run: string, plan: Plan, kind: Plan[number]["kind"], meta: ObjectMeta) {
    const item = plan.find((x) => x.kind === kind && x.name === meta.name);
    insist(item && !item.uid);
    owned(meta, item, this.deps.config.namespace);
    item.uid = meta.uid;
    await this.save(run, plan, true);
  }
  // A timed-out POST can still commit after a 404. Start the grace period
  // when cleanup takes over, never at plan creation (launch may be slow).
  // Two minutes spans twelve client deadlines. Repeated sweeps cannot move it.
  @Transactional({ propagation: "requires_new" })
  private async defer(run: string) {
    await sql`UPDATE capybara.device_kubernetes_probe_cleanup
      SET objects=jsonb_set(objects,'{settleAfter}',to_jsonb(clock_timestamp()+interval '2 minutes'))
      WHERE ${this.scope(run)} AND NOT (objects ? 'settleAfter')`.execute(this.deps.db.db);
  }
  async finish(s: Session, run: string, plan: Plan, complete: boolean, scheduled = false) {
    insist(s.namespace === this.deps.config.namespace);
    if (!complete && !scheduled) await this.defer(run);
    await cleanProbe(s, this.deployment, plan, () => this.save(run, plan));
    if (complete) await this.retire(run);
  }
  async recover(s: Session) {
    const result = await sql<{
      run_id: string;
      objects: unknown;
      scheduled: boolean;
      settled: boolean;
    }>`SELECT run_id,objects->'items' AS objects, objects ? 'settleAfter' AS scheduled,
       COALESCE((objects->>'settleAfter')::timestamptz <= clock_timestamp(),false) AS settled
       FROM capybara.device_kubernetes_probe_cleanup
       WHERE deployment_id=${this.deployment} AND cluster_uid=${this.cluster}
         AND namespace=${this.deps.config.namespace} ORDER BY created_at`.execute(this.deps.db.db);
    for (const row of result.rows) {
      const plan = planSchema.parse(row.objects);
      await this.finish(
        s,
        row.run_id,
        plan,
        row.settled || plan.every((item) => item.uid !== undefined),
        row.scheduled,
      );
    }
  }
}
