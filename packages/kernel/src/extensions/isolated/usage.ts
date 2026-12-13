import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { type Kysely, type Selectable, sql } from "kysely";
import type { ExtensionUsageTable, KernelSchemaDb } from "../../db/kernel-schema.js";
import { asPlatform } from "../../infra/database/org-scope.js";

/**
 * Isolated extension usage counters (isolation capacity spec 2026-12-04, §7 "Usage counters";
 * plan task 1.2c): invocations, busy lane time, stream frames, broker callbacks by family and
 * `ctx.net` bytes out and in per (org, plugin), in hourly buckets of `capybara.extension_usage`.
 * Since plan task 3.1c the `net_bytes_*` counters also count in-process extensions' `ctx.net`
 * egress made for an org (fetch bodies and upgraded connections, `ctx/net.ts`). Work with no org
 * (deployment mode, an in-process extension's own requests) is not metered here; the metrics
 * cover it (`capybara.extension.net.bytes` for in-process egress).
 *
 * A replica-local timer flushes this replica's own in-process increments, as AGENTS.md
 * "Multi-replica discipline" allows when the flush is:
 * - **idempotent:** each batch is one statement that records its id in `extension_usage_batches`
 *   and adds its rows (`amount = amount + EXCLUDED.amount`, rows sorted by key so two replicas
 *   lock shared rows in the same order). Replicas writing the same bucket never overwrite each
 *   other, and a batch whose outcome is unknown is retried with its id and counts once;
 * - **bounded:** at most {@link MAX_KEYS} keys are held between flushes, and at most
 *   {@link MAX_UNCONFIRMED_BATCHES} batches ({@link MAX_UNCONFIRMED_ROWS} rows) wait for a retry;
 *   past either cap the oldest increments are dropped with a warning;
 * - **stopped on shutdown:** the extension host's close stops the timer and makes one last
 *   flush, cut off after {@link USAGE_FINAL_FLUSH_TIMEOUT_MS};
 * - **lossy within a stated window:** a crash loses the increments since the last flush, at most
 *   one interval ({@link USAGE_FLUSH_INTERVAL_MS}, 10 s). While PostgreSQL is unreachable the
 *   unflushed backlog grows up to the caps above (about {@link MAX_UNCONFIRMED_BATCHES} intervals
 *   for a busy replica) and a crash then loses that backlog; a batch still failing after an hour
 *   is dropped. These are capacity and usage-trend counters, not a ledger.
 *
 * Why not `@LockedInterval`: a locked interval runs once per tick across all replicas, so only one
 * replica would flush and every other replica's counters would never reach PostgreSQL. Each
 * replica (api, worker and gateway alike) runs isolated calls and must flush its own increments;
 * the timer carries no cross-replica state, and the source of truth is the table.
 */

export const USAGE_FLUSH_INTERVAL_MS = 10_000;
/** The last flush on shutdown gives up after this long (the batch is then lost). */
export const USAGE_FINAL_FLUSH_TIMEOUT_MS = 5_000;
/** A batch that keeps failing is retried this long, then dropped (with a warning). */
const RETRY_FOR_MS = 60 * 60_000;
/** Applied batch ids are kept this long, far beyond the retry window. */
const BATCH_RETENTION = "1 day";
const BATCH_SWEEP_EVERY_MS = 60 * 60_000;
/** Distinct (org, plugin, hour, counter) keys held between flushes, against a runaway. */
export const MAX_KEYS = 100_000;
/** Batches kept for a retry while PostgreSQL fails; the oldest go first past the cap. */
export const MAX_UNCONFIRMED_BATCHES = 360;
/** Rows across those batches; the oldest batches go first past the cap. */
export const MAX_UNCONFIRMED_ROWS = 200_000;
const ROWS_PER_STATEMENT = 1_000;

export type UsageCounter =
  | "invocations"
  | "busy_lane_ms"
  | "stream_frames"
  | "net_bytes_out"
  | "net_bytes_in"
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
  // One key order for every replica: concurrent upserts of shared rows cannot deadlock.
  const sorted = [...increments].sort(compareKeys);
  const values = sql.join(
    sorted.map(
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

function compareKeys(a: UsageIncrement, b: UsageIncrement): number {
  for (const [x, y] of [
    [a.orgId, b.orgId],
    [a.plugin, b.plugin],
    [a.hour, b.hour],
    [a.counter, b.counter],
  ] as const) {
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Splits a large flush into batches of at most {@link ROWS_PER_STATEMENT} rows, in key order. */
function chunks(increments: UsageIncrement[]): UsageIncrement[][] {
  const sorted = [...increments].sort(compareKeys);
  const out: UsageIncrement[][] = [];
  for (let start = 0; start < sorted.length; start += ROWS_PER_STATEMENT) {
    out.push(sorted.slice(start, start + ROWS_PER_STATEMENT));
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

  /**
   * Graceful shutdown: stops the timer, then one last flush of everything counted, cut off after
   * `timeoutMs` (what is still unflushed then is lost and reported).
   */
  async stop(timeoutMs = USAGE_FINAL_FLUSH_TIMEOUT_MS): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([
      this.flush().then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    if (!done) this.options.onError?.(new Error("The final usage flush timed out"));
    const left = this.unconfirmed.reduce((rows, batch) => rows + batch.increments.length, 0);
    if (left > 0) this.options.onDropped?.({ rows: left });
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
    // Nothing counted and nothing owed: no statement at all (no sweep either).
    if (increments.length === 0 && this.unconfirmed.length === 0) return;
    for (const part of chunks(increments)) {
      this.unconfirmed.push({ id: randomUUID(), increments: part, firstTriedAt: this.now() });
    }
    this.capUnconfirmed();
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

  /** Drops the oldest unconfirmed batches beyond the batch and row caps, with a warning. */
  private capUnconfirmed(): void {
    let rows = this.unconfirmed.reduce((total, batch) => total + batch.increments.length, 0);
    while (
      this.unconfirmed.length > MAX_UNCONFIRMED_BATCHES ||
      (rows > MAX_UNCONFIRMED_ROWS && this.unconfirmed.length > 1)
    ) {
      const oldest = this.unconfirmed.shift() as Batch;
      rows -= oldest.increments.length;
      this.options.onDropped?.({ rows: oldest.increments.length });
    }
  }

  /** Batches waiting for a retry (tests and diagnostics). */
  get pendingBatches(): number {
    return this.unconfirmed.length;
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
  netBytesOut: number;
  netBytesIn: number;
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
  return foldUsage(rows);
}

/** The caller provides a repeatable-read snapshot for the count and the complete page. */
export async function readExtensionUsagePage(
  db: KernelSchemaDb,
  {
    orgId,
    from,
    to,
    page,
    size,
  }: { orgId: string; from: Date; to: Date; page: number; size: number },
): Promise<{ total: number; items: ExtensionUsageRow[] }> {
  const groups = db
    .selectFrom("extension_usage")
    .select(["org_id", "hour", "plugin"])
    .where("org_id", "=", orgId)
    .where("hour", ">=", from)
    .where("hour", "<", to)
    .distinct();
  const count = await db
    .selectFrom(groups.as("groups"))
    .select((eb) => eb.fn.countAll<string>().as("total"))
    .executeTakeFirstOrThrow();
  const total = safeCount(count.total);
  const offset = (page - 1) * size;
  if (offset >= total) return { total, items: [] };

  // Limit the keys first so a page break cannot split a plugin's counters.
  const keys = groups.orderBy("hour", "desc").orderBy("plugin").limit(size).offset(offset);
  const rows = await db
    .selectFrom("extension_usage as u")
    .innerJoin(keys.as("k"), (join) =>
      join
        .onRef("u.org_id", "=", "k.org_id")
        .onRef("u.hour", "=", "k.hour")
        .onRef("u.plugin", "=", "k.plugin"),
    )
    .selectAll("u")
    .where("u.org_id", "=", orgId)
    .orderBy("u.hour", "desc")
    .orderBy("u.plugin")
    .orderBy("u.counter")
    .execute();
  return { total, items: foldUsage(rows) };
}

function safeCount(value: string): number {
  const count = Number(value);
  if (!Number.isSafeInteger(count))
    throw new RangeError("Extension usage exceeds the safe integer range");
  return count;
}

function foldUsage(rows: Selectable<ExtensionUsageTable>[]): ExtensionUsageRow[] {
  const out = new Map<string, ExtensionUsageRow>();
  for (const row of rows) {
    const hour = new Date(row.hour);
    const key = JSON.stringify([row.org_id, row.plugin, hour.toISOString()]);
    let entry = out.get(key);
    if (!entry) {
      // ExtensionUsageCounters.add records only positive increments. A missing scalar in
      // this recorded group has zero recorded increments. Never synthesize absent groups.
      entry = {
        orgId: row.org_id,
        plugin: row.plugin,
        hour,
        invocations: 0,
        busyLaneSeconds: 0,
        streamFrames: 0,
        netBytesOut: 0,
        netBytesIn: 0,
        brokerCallbacks: {},
      };
      out.set(key, entry);
    }
    const amount = safeCount(row.amount);
    if (row.counter === "invocations") entry.invocations += amount;
    else if (row.counter === "busy_lane_ms") entry.busyLaneSeconds += amount / 1000;
    else if (row.counter === "stream_frames") entry.streamFrames += amount;
    else if (row.counter === "net_bytes_out") entry.netBytesOut += amount;
    else if (row.counter === "net_bytes_in") entry.netBytesIn += amount;
    else if (row.counter.startsWith("broker.")) {
      const family = row.counter.slice("broker.".length);
      // Migration 0238 keys rows by (org_id, plugin, hour, counter), so each broker
      // family has a single accumulated amount per group and can be assigned directly.
      entry.brokerCallbacks[family] = amount;
    }
  }
  return [...out.values()];
}
