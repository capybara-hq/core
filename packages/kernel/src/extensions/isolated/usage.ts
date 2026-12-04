import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { type Kysely, sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { asPlatform } from "../../infra/database/org-scope.js";

/**
 * Isolated extension usage counters (isolation capacity spec 2026-12-04, §7 "Usage counters";
 * plan task 1.2c): invocations, busy lane time, stream frames, broker callbacks by family and
 * egress bytes per (org, plugin), in hourly buckets of `capybara.extension_usage`.
 *
 * Each replica adds up its own increments in memory and flushes them every
 * {@link USAGE_FLUSH_INTERVAL_MS} as additive upserts (`amount = amount + EXCLUDED.amount`), so
 * replicas writing the same bucket at once never overwrite each other. A batch carries an id
 * recorded in `extension_usage_batches` in the same statement: a batch whose outcome is unknown is
 * retried with that id and counts once. A crash loses at most the replica's unflushed increments
 * (one interval, plus a batch still being retried): capacity and usage-trend counters, not a
 * ledger. Work with no org (deployment mode) is not metered here; the metrics cover it.
 *
 * Why a timer per replica and not `@LockedInterval`: a locked interval runs once per tick across
 * all replicas, so only one replica would flush and every other replica's counters would never
 * reach PostgreSQL. Each replica (api, worker and gateway alike) runs isolated calls and must
 * flush its own increments; the timer carries no cross-replica state, and the source of truth is
 * the table. It starts with the extension host and stops when the host closes, after a last flush.
 */

export const USAGE_FLUSH_INTERVAL_MS = 10_000;
/** A batch that keeps failing is retried this long, then dropped (with a warning). */
const RETRY_FOR_MS = 60 * 60_000;
/** Applied batch ids are kept this long, far beyond the retry window. */
const BATCH_RETENTION = "1 day";
const BATCH_SWEEP_EVERY_MS = 60 * 60_000;
/** Distinct (org, plugin, hour, counter) keys held between flushes, against a runaway. */
const MAX_KEYS = 100_000;
const ROWS_PER_STATEMENT = 1_000;

export type UsageCounter =
  | "invocations"
  | "busy_lane_ms"
  | "stream_frames"
  | "egress_bytes"
  | `broker.${string}`;

export interface UsageIncrement {
  orgId: string;
  plugin: string;
  /** Start of the hour, ISO 8601. */
  hour: string;
  counter: UsageCounter;
  amount: number;
}

export function hourOf(at: number): string {
  const date = new Date(at);
  date.setUTCMinutes(0, 0, 0);
  return date.toISOString();
}

/** This replica's increments since the last flush, summed per (org, plugin, hour, counter). */
export class ExtensionUsageCounters {
  private pending = new Map<string, UsageIncrement>();
  private readonly checkpoints = new Set<() => void>();
  private dropped = 0;

  constructor(private readonly now: () => number = Date.now) {}

  add(orgId: string, plugin: string, counter: UsageCounter, amount: number): void {
    if (!Number.isFinite(amount) || amount <= 0) return;
    const hour = hourOf(this.now());
    const key = JSON.stringify([orgId, plugin, hour, counter]);
    const entry = this.pending.get(key);
    if (entry) {
      entry.amount += amount;
      return;
    }
    if (this.pending.size >= MAX_KEYS) {
      this.dropped += amount;
      return;
    }
    this.pending.set(key, { orgId, plugin, hour, counter, amount });
  }

  /** A function that books work still running (busy lanes) before each {@link take}. */
  onCheckpoint(checkpoint: () => void): () => void {
    this.checkpoints.add(checkpoint);
    return () => {
      this.checkpoints.delete(checkpoint);
    };
  }

  /** Books running work, then hands over and clears everything counted so far. */
  take(): { increments: UsageIncrement[]; dropped: number } {
    for (const checkpoint of this.checkpoints) {
      try {
        checkpoint();
      } catch {
        // A failing checkpoint loses only its own running time.
      }
    }
    const increments = [...this.pending.values()];
    const dropped = this.dropped;
    this.pending = new Map();
    this.dropped = 0;
    return { increments, dropped };
  }
}

interface Batch {
  id: string;
  increments: UsageIncrement[];
  firstTriedAt: number;
}

/**
 * Applies one batch: records its id and adds every increment, in one statement (one transaction).
 * A batch id already recorded adds nothing. Rows of an org deleted since are skipped.
 */
export async function applyUsageBatch(
  db: Kysely<unknown> | KernelSchemaDb,
  id: string,
  increments: readonly UsageIncrement[],
): Promise<boolean> {
  if (increments.length === 0) return true;
  const values = sql.join(
    increments.map(
      (row) =>
        sql`(${row.orgId}, ${row.plugin}, ${row.hour}::timestamptz, ${row.counter}, ${row.amount}::bigint)`,
    ),
  );
  // org-filter: deployment-wide a replica's flush carries increments of every org it served
  const result = await asPlatform("flush isolated extension usage counters", () =>
    sql<{ applied: boolean }>`
      WITH batch AS (
        INSERT INTO capybara.extension_usage_batches (id) VALUES (${id})
        ON CONFLICT (id) DO NOTHING
        RETURNING id
      ), added AS (
        INSERT INTO capybara.extension_usage (org_id, plugin, hour, counter, amount)
        SELECT v.org_id, v.plugin, v.hour, v.counter, v.amount
          FROM (VALUES ${values}) AS v (org_id, plugin, hour, counter, amount)
          JOIN capybara.orgs o ON o.id = v.org_id
          WHERE EXISTS (SELECT 1 FROM batch)
        ON CONFLICT (org_id, plugin, hour, counter)
          DO UPDATE SET amount = capybara.extension_usage.amount + EXCLUDED.amount
        RETURNING 1
      )
      SELECT EXISTS (SELECT 1 FROM batch) AS applied
    `.execute(db as Kysely<unknown>),
  );
  return result.rows[0]?.applied === true;
}

/** Splits a large flush into batches of at most {@link ROWS_PER_STATEMENT} rows. */
function chunks(increments: UsageIncrement[]): UsageIncrement[][] {
  const out: UsageIncrement[][] = [];
  for (let start = 0; start < increments.length; start += ROWS_PER_STATEMENT) {
    out.push(increments.slice(start, start + ROWS_PER_STATEMENT));
  }
  return out;
}

export interface UsageFlusherOptions {
  db: Kysely<unknown> | KernelSchemaDb;
  counters: ExtensionUsageCounters;
  intervalMs?: number;
  onError?: (err: unknown) => void;
  onDropped?: (detail: { rows: number; amount?: number }) => void;
  now?: () => number;
}

/** Flushes one replica's {@link ExtensionUsageCounters} every interval; see the module comment. */
export class ExtensionUsageFlusher {
  /** Batches taken but not yet confirmed applied, retried in order with their ids. */
  private readonly unconfirmed: Batch[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<void> | undefined;
  private running = false;
  private lastSweep = Number.NEGATIVE_INFINITY;
  private readonly inOwnContext = AsyncLocalStorage.snapshot();

  constructor(private readonly options: UsageFlusherOptions) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule();
  }

  /** Stops the timer and makes a last attempt at everything counted. */
  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.flush();
  }

  /** One flush; concurrent callers share it. Never rejects. */
  flush(): Promise<void> {
    this.flushing ??= this.flushOnce().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async flushOnce(): Promise<void> {
    const { increments, dropped } = this.options.counters.take();
    if (dropped > 0) this.options.onDropped?.({ rows: 0, amount: dropped });
    for (const part of chunks(increments)) {
      this.unconfirmed.push({ id: randomUUID(), increments: part, firstTriedAt: this.now() });
    }
    while (this.unconfirmed.length > 0) {
      const batch = this.unconfirmed[0] as Batch;
      try {
        await applyUsageBatch(this.options.db, batch.id, batch.increments);
        this.unconfirmed.shift();
      } catch (err) {
        this.options.onError?.(err);
        // Keep the batch and its id: the next flush retries it, and if this attempt did commit,
        // the recorded id turns the retry into a no-op. Give up on a batch only after an hour.
        for (let i = this.unconfirmed.length - 1; i >= 0; i--) {
          const stale = this.unconfirmed[i] as Batch;
          if (this.now() - stale.firstTriedAt >= RETRY_FOR_MS) {
            this.unconfirmed.splice(i, 1);
            this.options.onDropped?.({ rows: stale.increments.length });
          }
        }
        return;
      }
    }
    if (this.now() - this.lastSweep >= BATCH_SWEEP_EVERY_MS) {
      this.lastSweep = this.now();
      await sweepUsageBatches(this.options.db).catch((err: unknown) => this.options.onError?.(err));
    }
  }

  private schedule(): void {
    if (!this.running) return;
    this.timer = setTimeout(
      () =>
        this.inOwnContext(() => {
          void this.flush().finally(() => this.schedule());
        }),
      this.options.intervalMs ?? USAGE_FLUSH_INTERVAL_MS,
    );
    this.timer.unref?.();
  }
}

/** Forgets applied batch ids older than a day (deployment state, no org). */
export async function sweepUsageBatches(db: Kysely<unknown> | KernelSchemaDb): Promise<void> {
  // org-filter: deployment-wide the batch ids carry no org
  await asPlatform("forget old isolated usage flush batches", () =>
    sql`DELETE FROM capybara.extension_usage_batches
      WHERE flushed_at < now() - ${BATCH_RETENTION}::interval`.execute(db as Kysely<unknown>),
  );
}

export interface ExtensionUsageRow {
  orgId: string;
  plugin: string;
  /** Start of the hour. */
  hour: Date;
  invocations: number;
  busyLaneSeconds: number;
  streamFrames: number;
  egressBytes: number;
  /** Broker callbacks by family (`kv`, `net`, `storage`, ...). */
  brokerCallbacks: Record<string, number>;
}

/**
 * The read seam for saturation views (plan task 4.2d) and a later chargeback: usage rows in
 * `[from, to)` by org, plugin and hour. It reads under the caller's scope: an org scope sees that
 * org's rows (RLS); a deployment-wide view calls it inside `asPlatform`.
 */
export async function readExtensionUsage(
  db: KernelSchemaDb,
  filter: { from: Date; to: Date; orgId?: string; plugin?: string },
): Promise<ExtensionUsageRow[]> {
  let query = db
    .selectFrom("extension_usage")
    .select(["org_id", "plugin", "hour", "counter", "amount"])
    .where("hour", ">=", filter.from)
    .where("hour", "<", filter.to);
  if (filter.orgId !== undefined) query = query.where("org_id", "=", filter.orgId);
  if (filter.plugin !== undefined) query = query.where("plugin", "=", filter.plugin);
  const rows = await query.orderBy("hour").orderBy("org_id").orderBy("plugin").execute();
  const out = new Map<string, ExtensionUsageRow>();
  for (const row of rows) {
    const hour = new Date(row.hour);
    const key = JSON.stringify([row.org_id, row.plugin, hour.toISOString()]);
    let entry = out.get(key);
    if (!entry) {
      entry = {
        orgId: row.org_id,
        plugin: row.plugin,
        hour,
        invocations: 0,
        busyLaneSeconds: 0,
        streamFrames: 0,
        egressBytes: 0,
        brokerCallbacks: {},
      };
      out.set(key, entry);
    }
    const amount = Number(row.amount);
    if (row.counter === "invocations") entry.invocations += amount;
    else if (row.counter === "busy_lane_ms") entry.busyLaneSeconds += amount / 1000;
    else if (row.counter === "stream_frames") entry.streamFrames += amount;
    else if (row.counter === "egress_bytes") entry.egressBytes += amount;
    else if (row.counter.startsWith("broker.")) {
      const family = row.counter.slice("broker.".length);
      entry.brokerCallbacks[family] = (entry.brokerCallbacks[family] ?? 0) + amount;
    }
  }
  return [...out.values()];
}
