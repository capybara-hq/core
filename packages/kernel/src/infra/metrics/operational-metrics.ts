import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { DiscoveryService } from "@nestjs/core";
import { createNoopMeter } from "@opentelemetry/api";
import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import type { KernelLogger } from "../../log.js";
import { waitWithin } from "../close-within.js";
import { KernelConfigService } from "../config/kernel-config.service.js";
import { KernelDb } from "../database/kernel-db.js";
import { asPlatform } from "../database/org-scope.js";
import { TransactionHost } from "../database/transaction-host.js";
import { Transactional } from "../database/transactional.decorator.js";
import { LockService } from "../lock/lock.service.js";
import { KERNEL_QUEUES } from "../queue/queue-names.js";
import { LockedInterval } from "../schedule/locked-interval.js";
import { KERNEL_LOGGER, REDIS } from "../tokens.js";
import { kernelMeter } from "./kernel-metrics.js";

export const METRICS_SAMPLE_INTERVAL_MS = 30_000;
const SAMPLE_FRESH_MS = 90_000;
const SAMPLE_TIMEOUT_MS = 2_000;
const QUEUE_STATES = ["waiting", "active", "delayed", "failed"] as const;

type QueueDepths = { queue: string; counts: Record<(typeof QUEUE_STATES)[number], number> }[];
type OutboxFacts = { oldest_due_seconds: number; dead_count: number };

export const operationalMetricsEnabled = () => kernelMeter() !== createNoopMeter();

interface Sample<T> {
  latest: { value: T; at: number } | undefined;
  reading: boolean;
}

function fresh<T>(sample: Sample<T>, now: number): T | undefined {
  return sample.latest && now - sample.latest.at < SAMPLE_FRESH_MS
    ? sample.latest.value
    : undefined;
}

/** Each collection uses the most recent successful local read, with no backend calls on export. */
@Injectable()
export class OperationalMetricsSampler implements OnModuleInit, OnModuleDestroy {
  private readonly depths: Sample<QueueDepths> = { latest: undefined, reading: false };
  private readonly outbox: Sample<OutboxFacts> = { latest: undefined, reading: false };
  private detach?: () => void;

  constructor(
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  onModuleInit(): void {
    const meter = kernelMeter();
    const depth = meter.createObservableGauge("capybara.queue.depth", { unit: "{job}" });
    const oldest = meter.createObservableGauge("capybara.outbox.oldest_due.age", { unit: "s" });
    const dead = meter.createObservableGauge("capybara.outbox.dead", { unit: "{row}" });
    const available = meter.createObservableGauge("capybara.operations.sample.fresh", {
      description: "Whether the sampled source has a recent successful measurement",
      unit: "1",
    });
    const observe: Parameters<typeof meter.addBatchObservableCallback>[0] = (result) => {
      const now = Date.now();
      const queues = fresh(this.depths, now);
      const outbox = fresh(this.outbox, now);
      // Cumulative readers can repeat a previous gauge point even if it is not observed again.
      // Publish validity on every collection so a repeated value never looks like a fresh sample.
      result.observe(available, queues ? 1 : 0, { source: "queue" });
      result.observe(available, outbox ? 1 : 0, { source: "outbox" });
      for (const { queue, counts } of queues ?? []) {
        for (const state of QUEUE_STATES) result.observe(depth, counts[state], { queue, state });
      }
      if (outbox) {
        result.observe(oldest, outbox.oldest_due_seconds);
        result.observe(dead, outbox.dead_count);
      }
    };
    const gauges = [depth, oldest, dead, available];
    meter.addBatchObservableCallback(observe, gauges);
    this.detach = () => meter.removeBatchObservableCallback(observe, gauges);
  }

  onModuleDestroy(): void {
    this.detach?.();
  }

  @LockedInterval("operational-metrics", () => METRICS_SAMPLE_INTERVAL_MS, { runOnStart: true })
  run(signal?: AbortSignal): Promise<void> {
    return this.collectSamples(signal);
  }

  async collectSamples(signal?: AbortSignal): Promise<void> {
    await Promise.all([
      this.sample(this.depths, "queue", () => this.readQueues(), signal),
      this.sample(this.outbox, "outbox", () => this.readOutbox(), signal),
    ]);
  }

  private async sample<T>(
    state: Sample<T>,
    source: "queue" | "outbox",
    read: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (state.reading || signal?.aborted) return;
    state.reading = true;
    const at = Date.now();
    let value: T | undefined;
    const pending = read()
      .then((sample) => {
        value = sample;
      })
      .finally(() => {
        state.reading = false;
      });
    try {
      if (!(await waitWithin(pending, SAMPLE_TIMEOUT_MS))) throw new Error("Sample timed out");
      if (!signal?.aborted && value !== undefined) state.latest = { at, value };
    } catch {
      state.latest = undefined;
      this.log.warn("operational metrics sample unavailable", { source });
    }
  }

  private async readQueues(): Promise<QueueDepths> {
    if (this.redis.status !== "ready") throw new Error("Redis is unavailable");
    const queues = new Map<string, Queue>();
    for (const { instance } of this.discovery.getProviders()) {
      if (instance instanceof Queue) queues.set(instance.name, instance);
    }
    return Promise.all(
      KERNEL_QUEUES.flatMap((name) => {
        const queue = queues.get(name);
        if (!queue) return [];
        return [
          (async () => {
            if ((await queue.getBackend().client).status !== "ready") {
              throw new Error("Queue connection is unavailable");
            }
            const counts = await queue.getJobCounts(
              "wait",
              "prioritized",
              "active",
              "delayed",
              "failed",
            );
            return {
              queue: name,
              counts: {
                waiting: (counts.wait ?? 0) + (counts.prioritized ?? 0),
                active: counts.active ?? 0,
                delayed: counts.delayed ?? 0,
                failed: counts.failed ?? 0,
              },
            };
          })(),
        ];
      }),
    );
  }

  @Transactional()
  private async readOutbox(): Promise<OutboxFacts> {
    await sql`SET LOCAL statement_timeout = '1500ms'`.execute(this.db.db);
    // org-filter: deployment-wide outbox lag and dead count without org labels
    return asPlatform("sample outbox health across the deployment", async () => {
      const facts = await sql<OutboxFacts>`
        SELECT
          coalesce(extract(epoch FROM statement_timestamp() -
            min(greatest(next_attempt_at, run_at)) FILTER (
              WHERE dead_at IS NULL AND next_attempt_at <= statement_timestamp()
                AND (run_at IS NULL OR run_at <= statement_timestamp())
            )), 0)::float8 AS oldest_due_seconds,
          count(*) FILTER (WHERE dead_at IS NOT NULL)::float8 AS dead_count
        FROM capybara.outbox
      `.execute(this.db.db);
      return facts.rows[0] as OutboxFacts;
    });
  }
}
