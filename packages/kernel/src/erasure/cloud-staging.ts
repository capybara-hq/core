import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import type { DeviceCreateIntentsTable } from "../db/kernel-schema.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { cloudRoleProblem } from "../infra/database/rls-role.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { kubernetesLossProof } from "../sandbox/kubernetes/cluster-lost.js";
import { CloudKeys } from "./cloud-keys.js";
import { cloudOutcome, type RecoveryKey, recordOrphan } from "./cloud-outcomes.js";
import { CloudRecovery } from "./cloud-recovery.js";
import { CloudSchedule } from "./cloud-schedule.js";

type Intent = Selectable<DeviceCreateIntentsTable>;
export type CloudStep = () => Promise<void>;
function refuse(): never {
  throw new Error("Unverified terminal cloud erasure");
}

@Injectable()
export class CloudStaging {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(CloudKeys) private readonly keys: CloudKeys,
    @Inject(CloudSchedule) private readonly schedule: CloudSchedule,
    @Inject(CloudRecovery) private readonly recovery: CloudRecovery,
  ) {}

  // Called only by verifyOrgBatch under the request and admission locks.
  // Recheck both the irreversible boundary and the owner before any handoff.
  private async authorize(org: string) {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== org) refuse();
    const days = Math.max(30, this.config.get().storage.purgeDeletedOrgsAfterDays);
    const result =
      await sql`SELECT FROM capybara.data_erasure_requests r JOIN capybara.orgs o ON o.id=r.org_id
  WHERE r.org_id=${org} AND r.kind='org' AND r.target_id=o.id AND r.stage='objects'
  AND o.deleted_at IS NOT NULL AND o.deleted_at<=clock_timestamp()-${days}*interval '24 hours'
  FOR UPDATE OF r,o`.execute(this.db.db);
    if (!result.rows.length) refuse();
  }

  @Transactional({ propagation: "mandatory" })
  async step(org: string): Promise<CloudStep | undefined> {
    const scope = currentScope();
    if (scope?.kind !== "org" || scope.orgId !== org) refuse();
    const exists = await this.db
      .selectFrom("device_create_intents")
      .select("allocation_id")
      .where("org_id", "=", org)
      .limit(1)
      .executeTakeFirst();
    const lost = await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", org)
      .where("kubernetes_lost_allocation_id", "is not", null)
      .executeTakeFirst();
    if (!exists && !lost) return;
    await this.authorize(org);
    await sql`INSERT INTO capybara.device_erasure_passes(org_id) VALUES(${org}) ON CONFLICT DO NOTHING`.execute(
      this.db.db,
    );
    const start = performance.now();
    const pass = await this.db
      .selectFrom("device_erasure_passes")
      .selectAll()
      .select(
        sql<number>`extract(epoch from (deadline_at-clock_timestamp()))::float8 * 1000`.as(
          "remaining",
        ),
      )
      .where("org_id", "=", org)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (pass.phase === "complete") {
      // Cluster loss may have committed while an unrelated handoff was already complete.
      if (lost && (await this.detachPage(org, true))) return this.immediate([], performance.now());
      return;
    }
    const deadline = start + Math.min(30000, pass.remaining);
    if (await cloudRoleProblem(this.db.db)) refuse();
    if (pass.phase === "lookup") {
      // Closing the original dispatch fence does not prove absence or authorize another create.
      await sql`UPDATE capybara.device_provider_allocations a SET state='retiring' FROM capybara.device_create_intents i
   WHERE a.org_id=${org} AND i.org_id=a.org_id AND a.allocation_id=i.source_id AND a.state IN ('reserved','bound')`.execute(
        this.db.db,
      );
      if (deadline > performance.now()) {
        const {
          rows: [intent],
        } = await sql<Intent>`UPDATE capybara.device_create_intents SET
    claim_generation=claim_generation+1,claim_until=least(clock_timestamp()+interval '10 seconds',${pass.deadline_at}),retry_at=${pass.deadline_at}
    WHERE org_id=${org} AND allocation_id=(SELECT allocation_id FROM capybara.device_create_intents
     WHERE org_id=${org} AND phase='pending' AND retry_at<${pass.deadline_at}
     AND (claim_until IS NULL OR claim_until<=clock_timestamp())
     ORDER BY created_at,allocation_id LIMIT 1 FOR UPDATE) RETURNING *`.execute(this.db.db);
        if (intent)
          return async () => {
            const proof = await this.recovery.orgLookup(intent, deadline);
            await this.receipt(intent, proof);
          };
        const active = await this.db
          .selectFrom("device_create_intents")
          .select("allocation_id")
          .where("org_id", "=", org)
          .where("phase", "=", "pending")
          .where("claim_until", ">", sql<Date>`clock_timestamp()`)
          .executeTakeFirst();
        if (active) refuse();
      }
      await this.phase(org, "staging");
    }
    const rows = await this.db
      .selectFrom("device_create_intents")
      .selectAll()
      .select(sql<string>`extract(epoch from created_at)::text`.as("created_at_exact"))
      .where("org_id", "=", org)
      .where("phase", "in", ["identified", "pending"])
      .orderBy("allocation_id")
      .limit(32)
      .forUpdate()
      .execute();
    const batch: RecoveryKey[] = [];
    for (const intent of rows) {
      await this.lockOriginal(intent);
      // org-filter: deployment-wide only after locking the irreversible source and its exact allocation.
      const key = await asPlatform("stage cloud erasure", () => this.transfer(intent));
      if (key) batch.push(key);
      await this.retire(intent, key ? "transferred" : "abandoned_unresolved");
    }
    if (rows.length === 32) return this.immediate(batch, deadline);
    await this.phase(org, "cleanup");
    if (batch.length) return this.immediate(batch, deadline);
    if (await this.detachPage(org)) return this.immediate([], deadline);
    await this.phase(org, "complete");
  }
  // A completed handoff can replace the old destruction blocker only for
  // this exact instance and its independently covered filesystem. Keep a
  // receipt in the existing private request progress until it is scrubbed.
  private async detachPage(org: string, lossOnly = false) {
    const result = await sql`
  WITH locked AS (
    SELECT d.id,d.provider,d.created_at FROM capybara.devices d
    JOIN capybara.device_instances x ON x.device_id=d.id AND x.org_id=d.org_id AND x.provider=d.provider
    WHERE d.org_id=${org} AND d.provider IN ('device-docker','device-e2b','device-kubernetes')
    AND NOT EXISTS (SELECT FROM capybara.device_machines m WHERE m.device_id=d.id)
    AND ((${kubernetesLossProof}) OR (NOT ${lossOnly} AND d.kubernetes_lost_allocation_id IS NULL AND NOT EXISTS (
      SELECT FROM capybara.device_provider_allocations a
      LEFT JOIN capybara.device_create_intents i ON i.source_id=a.allocation_id AND i.org_id=a.org_id
      WHERE a.org_id=d.org_id AND a.device_id=d.id
        AND (a.state<>'retired' OR a.provider<>d.provider OR i.phase IS NULL
             OR i.phase NOT IN ('transferred','deleted','no_effect','abandoned_unresolved')))
    AND EXISTS (
      SELECT FROM capybara.device_provider_allocations a
      JOIN capybara.device_create_intents i ON i.source_id=a.allocation_id AND i.org_id=a.org_id
      WHERE a.org_id=d.org_id AND a.device_id=d.id AND a.provider=x.provider
       AND a.resource_role='instance' AND a.fence=x.generation
       AND ((a.engine_resource_id=x.handle->>'id' AND i.phase IN ('transferred','deleted'))
        OR (x.handle IS NULL AND x.status='creating' AND a.engine_resource_id IS NULL))
       AND ((x.fs_handle IS NULL AND x.fs_status='none' AND a.parent_fs_allocation_id IS NULL)
        OR (x.provider='device-e2b' AND x.fs_handle->>'id'=a.engine_resource_id)
        OR EXISTS (SELECT FROM capybara.device_provider_allocations fs
            WHERE fs.org_id=d.org_id AND fs.device_id=d.id AND fs.allocation_id=a.parent_fs_allocation_id
            AND fs.resource_role='workspace' AND fs.engine_resource_id=x.fs_handle->>'id'
            AND fs.deployment_id=a.deployment_id AND fs.engine_id=a.engine_id)))))
    ORDER BY d.id LIMIT 32 FOR UPDATE OF d,x
  ), detached AS (
    DELETE FROM capybara.device_instances x USING locked l WHERE x.org_id=${org} AND x.device_id=l.id
    RETURNING l.id,l.provider,l.created_at
  )
  UPDATE capybara.data_erasure_requests SET progress=jsonb_set(coalesce(progress,'{}'::jsonb),'{cloudHandoffs}',
    coalesce(progress->'cloudHandoffs','{}'::jsonb) ||
    (SELECT jsonb_object_agg(id,jsonb_build_array(provider,extract(epoch from created_at))) FROM detached))
  WHERE org_id=${org} AND kind='org' AND stage='objects' AND EXISTS(SELECT FROM detached)`.execute(
      this.db.db,
    );
    return !!result.numAffectedRows;
  }
  private immediate(batch: RecoveryKey[], deadline: number): CloudStep {
    return async () => {
      for (const key of batch) {
        if (performance.now() >= deadline) break;
        await this.recovery.run(key, deadline);
      }
    };
  }
  private async phase(org: string, phase: "staging" | "cleanup" | "complete") {
    await this.db
      .updateTable("device_erasure_passes")
      .set({ phase, owner_generation: sql`owner_generation+1` })
      .where("org_id", "=", org)
      .execute();
  }
  private async lockOriginal(intent: Intent) {
    if (!intent.source_id) return;
    const row = await this.db
      .selectFrom("device_provider_allocations")
      .selectAll()
      .where("org_id", "=", intent.org_id)
      .where("allocation_id", "=", intent.source_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (
      (row.state !== "retiring" && row.state !== "retired") ||
      row.engine_resource_id !== intent.engine_resource_id ||
      row.fence !== intent.fence ||
      row.instance_generation !== intent.instance_generation ||
      row.provider !== intent.provider ||
      row.engine_id !== intent.engine_id ||
      row.deployment_id !== intent.deployment_id ||
      row.resource_role !== intent.resource_role
    )
      refuse();
  }
  @Transactional()
  private async receipt(intent: Intent, proof: Awaited<ReturnType<CloudRecovery["orgLookup"]>>) {
    const org = intent.org_id;
    await this.authorize(org);
    const live = await this.db
      .selectFrom("device_create_intents as i")
      .innerJoin("device_erasure_passes as p", "p.org_id", "i.org_id")
      .selectAll("i")
      .where("i.org_id", "=", org)
      .where("i.allocation_id", "=", intent.allocation_id)
      .where("i.phase", "=", "pending")
      .where("i.claim_generation", "=", intent.claim_generation)
      .where("p.phase", "=", "lookup")
      .where("i.claim_until", ">", sql<Date>`clock_timestamp()`)
      .forUpdate()
      .executeTakeFirst();
    if (!live) return;
    await this.lockOriginal(live);
    if (proof === "no_effect") {
      await this.retire(live, "no_effect");
      await cloudOutcome(this.db.db, "no_effect");
      return;
    }
    if (proof && live.source_id) {
      await this.db
        .updateTable("device_provider_allocations")
        .set({ engine_resource_id: proof.engine_resource_id })
        .where("org_id", "=", org)
        .where("allocation_id", "=", live.source_id)
        .where("state", "=", "retiring")
        .where("engine_resource_id", "is", null)
        .returning("allocation_id")
        .executeTakeFirstOrThrow();
    }
    await this.db
      .updateTable("device_create_intents")
      .set({
        claim_until: null,
        ...(proof
          ? { phase: "identified" as const, engine_resource_id: proof.engine_resource_id }
          : {}),
      })
      .where("org_id", "=", org)
      .where("allocation_id", "=", live.allocation_id)
      .execute();
  }
  private async retire(
    intent: Intent,
    phase: "no_effect" | "transferred" | "abandoned_unresolved",
  ) {
    if (intent.source_id) {
      await this.db
        .updateTable("device_provider_allocations")
        .set({ state: "retired" })
        .where("org_id", "=", intent.org_id)
        .where("allocation_id", "=", intent.source_id)
        .execute();
      await this.db
        .updateTable("device_provider_stop_evidence")
        .set({ retired_at: sql`clock_timestamp()` })
        .where("org_id", "=", intent.org_id)
        .where("allocation_id", "=", intent.source_id)
        .where("settled_at", "is", null)
        .where("retired_at", "is", null)
        .execute();
    }
    await this.db
      .updateTable("device_create_intents")
      .set({ phase, claim_until: null })
      .where("org_id", "=", intent.org_id)
      .where("allocation_id", "=", intent.allocation_id)
      .where("phase", "=", intent.phase)
      .returning("allocation_id")
      .executeTakeFirstOrThrow();
  }
  private async transfer(i: Intent & { created_at_exact: string }) {
    if (!i.engine_resource_id && i.credential_origin === "org") {
      await recordOrphan(this.db.db, "erasure_unresolved", i);
      await cloudOutcome(this.db.db, "abandoned_unresolved");
      return;
    }
    if (i.engine_resource_id) {
      // org-filter: deployment-wide an ambiguous immutable resource cannot be handed off.
      const conflict = await asPlatform("verify exclusive cleanup binding", () =>
        sql`
       SELECT FROM capybara.device_create_intents WHERE allocation_id<>${i.allocation_id}
       AND provider=${i.provider} AND engine_id=${i.engine_id} AND deployment_id=${i.deployment_id}
       AND engine_resource_id=${i.engine_resource_id}
       UNION ALL SELECT FROM capybara.device_provider_allocations WHERE allocation_id<>${i.allocation_id}
       AND provider=${i.provider} AND engine_id=${i.engine_id} AND deployment_id=${i.deployment_id}
       AND engine_resource_id=${i.engine_resource_id} LIMIT 1`.execute(this.db.db),
      );
      if (conflict.rows.length) refuse();
    }
    const key = await this.keys.register(i);
    const timing = sql`retry_at, staged_at+interval '168 hours' AS expiry`;
    let dates: { retry_at: Date; expiry: Date };
    if (i.engine_resource_id) {
      const wrap = await this.keys.reseal(i);
      await this.db
        .insertInto("device_cleanup_resources")
        .values({
          ...key,
          provider: i.provider,
          engine_id: i.engine_id,
          deployment_id: i.deployment_id,
          engine_resource_id: i.engine_resource_id,
        })
        .execute();
      dates = await this.db
        .insertInto("device_cleanup_recovery")
        .values({
          ...key,
          ...wrap,
          ...(i.provider === "device-kubernetes" && { kubernetes_allocation_id: i.allocation_id }),
          ...(i.provider === "device-e2b" && {
            e2b_allocation_id: i.allocation_id,
            e2b_dispatch_until: i.dispatch_until,
          }),
          route_version: i.route_version,
          credential_origin: i.credential_origin,
          platform_version: i.platform_version,
          fence: i.fence,
        })
        .returning(["retry_at", sql<Date>`staged_at+interval '168 hours'`.as("expiry")])
        .executeTakeFirstOrThrow();
    } else {
      const {
        rows: [lookup],
      } = await sql<{ retry_at: Date; expiry: Date }>`INSERT INTO capybara.device_cleanup_lookups
    (key_version,digest,allocation_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,route_version,credential_origin,platform_version,fence,e2b_dispatch_until,e2b_request_digest)
    SELECT ${key.key_version},${key.digest},allocation_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,route_version,credential_origin,platform_version,fence,
    CASE WHEN provider='device-e2b' THEN dispatch_until END, CASE WHEN provider='device-e2b' THEN request_digest END
    FROM capybara.device_create_intents WHERE org_id=${i.org_id} AND allocation_id=${i.allocation_id} RETURNING ${timing}`.execute(
        this.db.db,
      );
      dates = lookup ?? refuse();
    }
    await this.schedule.due(key, dates.retry_at);
    await this.schedule.due(key, dates.expiry);
    return key;
  }
}
