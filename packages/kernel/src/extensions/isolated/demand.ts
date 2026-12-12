import { AsyncLocalStorage } from "node:async_hooks";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../../infra/tokens.js";
import type { KernelLogger } from "../../log.js";
import { enabledExtensionsByOrg } from "../enabled.js";
import type { ServingMode, WorkKind } from "./lane-groups.js";

export const MINUTE_MS = 60_000;
export const DEMAND_WINDOW_MS = 15 * MINUTE_MS;
const RETENTION_MS = 24 * 60 * MINUTE_MS;
const UPSERT_BATCH_SIZE = 256;

type Demand = Record<WorkKind, number>;
type Histogram = Record<WorkKind, Map<number, number>>;

function p95(histogram: Map<number, number>): number {
  const entries = [...histogram].sort(([a], [b]) => a - b);
  const threshold = 0.95 * entries.reduce((sum, [, ms]) => sum + ms, 0);
  let elapsed = 0;
  for (const [demand, ms] of entries) {
    elapsed += ms;
    if (elapsed >= threshold) return demand;
  }
  return 0;
}

/** One serving group, sampled on transitions using the supervisor's monotonic clock. */
export class ServingDemand {
  private readonly minutes = new Map<number, Histogram>();
  private readonly current: Demand = { unary: 0, stream: 0 };
  private lastDemandAt: number;

  constructor(
    private at: number,
    private readonly startedAt = at,
  ) {
    this.lastDemandAt = at;
  }

  change(work: WorkKind, delta: 1 | -1, now: number): void {
    this.book(now);
    if (this.current.unary + this.current.stream > 0 || delta > 0) this.lastDemandAt = now;
    this.current[work] += delta;
  }

  idleForWindow(now: number): boolean {
    return (
      this.current.unary + this.current.stream === 0 && now - this.lastDemandAt >= DEMAND_WINDOW_MS
    );
  }

  hasFullWindow(now: number): boolean {
    const closedBefore = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    return closedBefore - this.startedAt >= DEMAND_WINDOW_MS;
  }

  percentile(now: number): Demand {
    this.book(now);
    if (this.idleForWindow(now)) return { unary: 0, stream: 0 };
    const unary = new Map<number, number>();
    const stream = new Map<number, number>();
    const closedBefore = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    for (const [minute, histogram] of this.minutes) {
      if (minute >= closedBefore) continue;
      for (const [demand, ms] of histogram.unary) unary.set(demand, (unary.get(demand) ?? 0) + ms);
      for (const [demand, ms] of histogram.stream)
        stream.set(demand, (stream.get(demand) ?? 0) + ms);
    }
    return { unary: p95(unary), stream: p95(stream) };
  }

  private book(now: number): void {
    const oldest = Math.floor(now / MINUTE_MS) * MINUTE_MS - DEMAND_WINDOW_MS;
    for (const minute of this.minutes.keys()) {
      if (minute >= oldest) break;
      this.minutes.delete(minute);
    }
    let from = Math.max(this.at, oldest);
    while (from < now) {
      const minute = Math.floor(from / MINUTE_MS) * MINUTE_MS;
      const to = Math.min(now, minute + MINUTE_MS);
      let histogram = this.minutes.get(minute);
      if (!histogram) {
        histogram = { unary: new Map(), stream: new Map() };
        this.minutes.set(minute, histogram);
      }
      for (const work of ["unary", "stream"] as const) {
        const demand = this.current[work];
        const bins = histogram[work];
        bins.set(demand, (bins.get(demand) ?? 0) + to - from);
      }
      from = to;
    }
    this.at = now;
  }
}

export function warmLaneFloor(demand: Demand, slots: Demand, floor: number, limit: number): number {
  return Math.min(
    limit,
    Math.max(
      floor,
      Math.ceil(Math.max(demand.unary / slots.unary, demand.stream / slots.stream) / 0.7),
    ),
  );
}

export interface ServingGroupKey {
  mode: ServingMode;
  orgId?: string | undefined;
}

export interface LaneDemandSample extends ServingGroupKey {
  demand: Demand;
}

/** Advisory data shared across replicas. Only lifecycle and flush paths use this store. */
interface RevisionDemand {
  plugin: string;
  revision: string;
  samples: readonly LaneDemandSample[];
  replicas: number;
  sampledAt?: number;
}

@Injectable()
export class LaneDemandStore {
  private readonly pending = new Map<string, RevisionDemand>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private writing: Promise<void> | undefined;
  private stopped = false;
  private nextFlush = 0;
  private readonly inOwnContext = AsyncLocalStorage.snapshot();

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
  ) {}

  report(record: RevisionDemand): void {
    if (this.stopped || record.samples.length === 0) return;
    this.pending.set(JSON.stringify([record.plugin, record.revision]), {
      ...record,
      sampledAt: Date.now(),
    });
    this.schedule();
  }

  forget(plugin: string, revision: string, orgId?: string): void {
    const key = JSON.stringify([plugin, revision]);
    const record = this.pending.get(key);
    if (orgId === undefined) this.pending.delete(key);
    else if (record) {
      const samples = record.samples.filter((sample) => sample.orgId !== orgId);
      if (samples.length === 0) this.pending.delete(key);
      else this.pending.set(key, { ...record, samples });
    }
  }

  stop(): Promise<void> | undefined {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    return this.writing;
  }

  private schedule(): void {
    if (this.stopped || this.timer || this.writing || this.pending.size === 0) return;
    // Briefly coalesce the supervisors' local minute reports into one replica batch.
    const delay = Math.max(1_000, this.nextFlush - performance.now());
    this.timer = setTimeout(
      () =>
        this.inOwnContext(() => {
          this.timer = undefined;
          this.nextFlush = performance.now() + MINUTE_MS;
          const batch = [...this.pending.values()];
          this.pending.clear();
          this.writing = this.write(batch)
            .catch(() => {
              if (!this.stopped) this.log.warn("Could not flush advisory isolated lane demand");
            })
            .finally(() => {
              this.writing = undefined;
              this.schedule();
            });
        }),
      delay,
    );
    this.timer.unref();
  }

  /** Policy calls cannot spend their whole deadline starting a child on a new replica. */
  async policyOrgs(plugin: string, limit: number, after?: string): Promise<string[]> {
    // org-filter: deployment-wide policy warm hints, checked against the exact grant before launch
    return asPlatform("read enabled policy groups", async () => {
      let query = enabledExtensionsByOrg(this.kdb.db, [plugin]);
      if (after) query = query.where("enabled_org.id", ">", after);
      const rows = await query.orderBy("enabled_org.id").limit(limit).execute();
      return rows.map((row) => row.org_id);
    });
  }

  async read(
    plugin: string,
    revision: string,
    limit: number,
    policy = false,
  ): Promise<LaneDemandSample[]> {
    // org-filter: deployment-wide startup sizing for this exact revision
    return asPlatform("read isolated lane startup demand", async () => {
      const rows = await this.kdb.db
        .selectFrom("extension_lane_demand")
        .select(["mode", "org_id", "unary_demand", "stream_demand"])
        .where("plugin", "=", plugin)
        .where("revision", "=", revision)
        .where("sampled_at", ">=", new Date(Date.now() - DEMAND_WINDOW_MS))
        .$if(policy, (q) => q.orderBy(sql`mode = 'org'`, "desc"))
        .orderBy(sql`greatest(unary_demand, stream_demand)`, "desc")
        .orderBy("mode")
        .orderBy("org_id")
        .limit(limit)
        .execute();
      return rows.map((row) => ({
        mode: row.mode,
        orgId: row.org_id ?? undefined,
        demand: { unary: row.unary_demand, stream: row.stream_demand },
      }));
    });
  }

  @Transactional()
  async write(batch: readonly RevisionDemand[], now = Date.now()): Promise<void> {
    const minute = new Date(Math.floor(now / MINUTE_MS) * MINUTE_MS);
    const rows = batch.flatMap(({ plugin, revision, samples, replicas, sampledAt = now }) =>
      samples.map(({ mode, orgId, demand }) => ({
        plugin,
        revision,
        mode,
        org_id: orgId ?? null,
        sampled_at: new Date(Math.floor(sampledAt / MINUTE_MS) * MINUTE_MS),
        unary_demand: Math.min(2_147_483_647, demand.unary * replicas),
        stream_demand: Math.min(2_147_483_647, demand.stream * replicas),
      })),
    );
    if (rows.length === 0) return;
    // Acquire the same row locks in the same order on every replica.
    rows.sort(
      (a, b) =>
        a.plugin.localeCompare(b.plugin) ||
        a.revision.localeCompare(b.revision) ||
        a.mode.localeCompare(b.mode) ||
        (a.org_id ?? "").localeCompare(b.org_id ?? ""),
    );
    // org-filter: deployment-wide advisory upserts from only this replica's own samples
    await asPlatform("flush isolated lane demand", async () => {
      const db = this.kdb.db;
      for (let i = 0; i < rows.length; i += UPSERT_BATCH_SIZE) {
        await db
          .insertInto("extension_lane_demand")
          .values(rows.slice(i, i + UPSERT_BATCH_SIZE))
          .onConflict((conflict) =>
            conflict
              .constraint("extension_lane_demand_group")
              .doUpdateSet({
                sampled_at: (eb) => eb.ref("excluded.sampled_at"),
                unary_demand: sql<number>`case when excluded.sampled_at = extension_lane_demand.sampled_at
                  then greatest(extension_lane_demand.unary_demand, excluded.unary_demand)
                  else excluded.unary_demand end`,
                stream_demand: sql<number>`case when excluded.sampled_at = extension_lane_demand.sampled_at
                  then greatest(extension_lane_demand.stream_demand, excluded.stream_demand)
                  else excluded.stream_demand end`,
              })
              .whereRef("excluded.sampled_at", ">=", "extension_lane_demand.sampled_at"),
          )
          .execute();
      }
      await sql`delete from extension_lane_demand where ctid in (
          select ctid from extension_lane_demand
          where sampled_at < ${new Date(minute.getTime() - RETENTION_MS)}
          order by sampled_at limit ${UPSERT_BATCH_SIZE} for update skip locked
        )`.execute(db);
    });
  }
}
