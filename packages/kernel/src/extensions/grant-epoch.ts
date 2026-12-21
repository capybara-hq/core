import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import { KERNEL_APPLICATION_NAME } from "../db/pool.js";

/**
 * The deployment grant epoch as one replica sees it (isolation capacity spec 2026-12-04,
 * "Required change: grant epoch").
 *
 * PostgreSQL advances `extension_grant_epoch.epoch` on each committed authority change (0234).
 * Equivalent replica arrivals can share an epoch (0301). Each replica polls once per second.
 * A changed epoch makes every cached grant stale; a replica that cannot read the epoch stops
 * trusting its cache after `maxAgeMs` and fences in-flight isolated work at the fence deadline.
 *
 * The user-visible bound is {@link REVOCATION_BOUND_MS} (5 s). The kernel acts by
 * {@link FENCE_DEADLINE_MS} (4 s) so that timer delay and event-loop lag under load
 * ({@link FENCE_SLACK_MS}, 1 s) never push a refusal past the bound. For a revocation that commits
 * after the start `t` of the last read that saw the old epoch (that read's snapshot predates the
 * commit):
 * - admissions: a cached grant is trusted only until `t + maxAgeMs` (3 s by default), and a caller
 *   waiting for a fresh read is answered by `t + 4 s` at the latest ({@link GrantEpoch.ensureFresh}):
 *   a hung read never holds a refusal past the fence deadline;
 * - in-flight work: when a later read sees the change, work not revalidated at the new epoch is
 *   fenced at `t + 4 s` ({@link GrantEpochOptions.onSettleDeadline}), at once if that time has
 *   passed, however slow the reads in between were;
 * - no successful read: the expiry timer fences everything at `t + 4 s` as well.
 *
 * Why a plain per-replica timer and not `@LockedInterval`: a locked interval runs once per tick
 * across all replicas, on a worker, but the epoch guards each replica's own in-memory cache, so
 * every replica (api, worker and gateway alike) must read it itself. The read is a one-row
 * primary-key lookup and writes nothing, so a timer per replica carries no cross-replica state;
 * the source of truth stays in PostgreSQL. It runs once an isolated grant was requested on this
 * replica or an instance with a package opened its permission lease (revocation, plan task 1.3e),
 * and stops when the extension host closes. Each change revalidates the cached isolated grants
 * with calls in flight and every permission lease (one grant read for all leases).
 */

/** #1373: stale kernel admission or broker access ends at most 5 s after a revocation commits. */
export const REVOCATION_BOUND_MS = 5_000;
/** Room left under the bound for timer delay and event-loop lag on a loaded replica. */
export const FENCE_SLACK_MS = 1_000;
/** When the kernel fences, counted from the last read that saw the old epoch. */
export const FENCE_DEADLINE_MS = REVOCATION_BOUND_MS - FENCE_SLACK_MS;
export const GRANT_EPOCH_POLL_MS = 1_000;

/** How long one epoch read may take: what remains of the trusted age after a poll interval. */
export function grantEpochReadTimeoutMs(maxAgeMs: number, pollMs = GRANT_EPOCH_POLL_MS): number {
  return maxAgeMs - pollMs;
}

/**
 * The epoch read on its own one-connection pool, opened at the first read. A blocked read (a lock
 * on the epoch row, a saturated server) is cut off on both sides at the read timeout:
 * `statement_timeout` and `lock_timeout` end it in PostgreSQL and `query_timeout` in the client,
 * so it never holds a kernel pool connection or piles up connections of its own. The row has no
 * org_id: deployment state, outside RLS and org scope.
 */
export function grantEpochReader(opts: {
  url: string;
  readTimeoutMs: number;
  connectTimeoutMs?: number | undefined;
  onError: (err: Error) => void;
}): { read: () => Promise<string>; close: () => Promise<void> } {
  let pool: pg.Pool | undefined;
  let closed = false;
  const connectTimeoutMs = Math.min(
    opts.connectTimeoutMs ?? opts.readTimeoutMs,
    opts.readTimeoutMs,
  );
  return {
    read: async () => {
      if (closed) throw new Error("The grant epoch reader is closed");
      pool ??= (() => {
        const created = new pg.Pool({
          connectionString: opts.url,
          max: 1,
          application_name: `${KERNEL_APPLICATION_NAME}-grant-epoch`,
          connectionTimeoutMillis: connectTimeoutMs,
          statement_timeout: opts.readTimeoutMs,
          lock_timeout: opts.readTimeoutMs,
          query_timeout: opts.readTimeoutMs,
          keepAlive: true,
        });
        created.on("error", opts.onError);
        created.on("connect", (client) => client.on("error", opts.onError));
        return created;
      })();
      const { rows } = await pool.query<{ epoch: string }>(
        "SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch WHERE id = 1",
      );
      const epoch = rows[0]?.epoch;
      if (epoch === undefined) throw new Error("The grant epoch row is missing");
      return epoch;
    },
    close: async () => {
      closed = true;
      const closing = pool;
      pool = undefined;
      await closing?.end();
    },
  };
}

export interface GrantEpochOptions {
  /** Reads the current epoch; rejects when PostgreSQL cannot be reached. */
  read: () => Promise<string>;
  /** How long a successful read is trusted (`extensionHost.capacity.grantEpochMaxAgeMs`). */
  maxAgeMs: number;
  /** Called after a read that observed a different epoch than the previous successful read. */
  onChange: (epoch: string) => void;
  /**
   * Called after a read that observed the same epoch as the previous successful read, with the
   * start time of that read (`readAt` on the epoch's clock): no grant changed before `readAt`, so
   * leases already valid at `epoch` remained current then.
   */
  onUnchanged?: (epoch: string, readAt: number) => void;
  /**
   * Called after a change was observed, at {@link FENCE_DEADLINE_MS} counted from the start of the
   * last read that saw the old epoch: in-flight work not revalidated at the new epoch must be fenced.
   */
  onSettleDeadline: (previousEpoch: string) => void;
  /** Called once when no read has succeeded for {@link FENCE_DEADLINE_MS}. */
  onExpired: () => void;
  onFault?: (err: unknown) => void;
  pollMs?: number;
  now?: () => number;
}

class EpochReadTimeout extends Error {
  constructor() {
    super("Reading the grant epoch timed out");
  }
}

export class GrantEpoch {
  private epoch: string | undefined;
  /** Start time of the last successful read: the snapshot it saw is at least this old. */
  private readAt = Number.NEGATIVE_INFINITY;
  private reading: Promise<string | undefined> | undefined;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly settleTimers = new Set<ReturnType<typeof setTimeout>>();
  private running = false;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly readTimeoutMs: number;
  /**
   * Timers run in the context the epoch was built in (the host's construction), never in the
   * context of the call that first started polling (its org scope or request log context).
   */
  private readonly inOwnContext = AsyncLocalStorage.snapshot();

  constructor(private readonly options: GrantEpochOptions) {
    this.now = options.now ?? (() => performance.now());
    this.pollMs = options.pollMs ?? GRANT_EPOCH_POLL_MS;
    if (options.maxAgeMs <= this.pollMs || options.maxAgeMs >= FENCE_DEADLINE_MS) {
      throw new RangeError(
        "The grant epoch age must exceed the poll interval and stay below the 4 s fence deadline",
      );
    }
    this.readTimeoutMs = grantEpochReadTimeoutMs(options.maxAgeMs, this.pollMs);
  }

  /** Starts polling on this replica; idempotent. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.poll();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.pollTimer);
    clearTimeout(this.expiryTimer);
    for (const timer of this.settleTimers) clearTimeout(timer);
    this.settleTimers.clear();
    this.pollTimer = undefined;
    this.expiryTimer = undefined;
  }

  /** The epoch when the last successful read is younger than `maxAgeMs`, otherwise undefined. */
  fresh(): string | undefined {
    return this.now() - this.readAt < this.options.maxAgeMs ? this.epoch : undefined;
  }

  /**
   * Seconds since the start of the last successful read, while polling; undefined before the
   * first read or when stopped (the `grant_epoch_lag` gauge).
   */
  lagSeconds(): number | undefined {
    if (!this.running || this.readAt === Number.NEGATIVE_INFINITY) return undefined;
    return Math.max(0, this.now() - this.readAt) / 1000;
  }

  /**
   * The fresh epoch, reading PostgreSQL first when needed; undefined when that read fails. After a
   * successful read at `t`, a caller never waits past `t + FENCE_DEADLINE_MS`: the read may run
   * until its own timeout, which can end at `t + 2 * maxAgeMs - pollMs` (the 5 s bound at the
   * default age, past it with a larger one), so
   * the wait is cut at the fence deadline, and past it the caller is refused at once. The read is
   * still started (or joined) so the next caller sees the epoch as soon as PostgreSQL answers.
   */
  async ensureFresh(): Promise<string | undefined> {
    const fresh = this.fresh();
    if (fresh !== undefined) return fresh;
    const reading = this.refresh();
    // never read on this replica: nothing was trusted, so there is no deadline to keep
    if (this.readAt === Number.NEGATIVE_INFINITY) return reading;
    const left = this.readAt + FENCE_DEADLINE_MS - this.now();
    if (left <= 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = this.timer(() => resolve(undefined), left);
    });
    return Promise.race([reading, deadline]).finally(() => clearTimeout(timer));
  }

  /** Cutover has observed a committed attempt. A poll already in flight may
   * still have a snapshot from before its approval. Serialize behind that poll
   * and require a new read, even when the cached value is within its TTL.
   * The dedicated epoch pool uses the primary db.url, as does the kernel pool.
   * There is no read-replica setting today. If one is added, both this read
   * and mayPrewarmInstall must stay on the primary. */
  async refreshAfterCommit(): Promise<string | undefined> {
    if (this.reading && (await this.reading) === undefined) return undefined;
    return this.refresh();
  }

  /** One read at a time; concurrent callers share it. It settles within the read timeout. */
  refresh(): Promise<string | undefined> {
    this.reading ??= this.readOnce().finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  }

  private async readOnce(): Promise<string | undefined> {
    const startedAt = this.now();
    let epoch: string;
    try {
      epoch = await this.withTimeout(this.options.read());
    } catch (err) {
      this.options.onFault?.(err);
      return undefined;
    }
    const previous = this.epoch;
    const previousReadAt = this.readAt;
    this.epoch = epoch;
    if (startedAt > this.readAt) {
      this.readAt = startedAt;
      this.armExpiry();
    }
    if (previous !== undefined && previous !== epoch) {
      this.options.onChange(epoch);
      this.armSettleDeadline(previousReadAt, previous);
    } else if (previous !== undefined && previous === epoch) {
      this.options.onUnchanged?.(epoch, startedAt);
    }
    return this.fresh();
  }

  private withTimeout(read: Promise<string>): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = this.timer(() => reject(new EpochReadTimeout()), this.readTimeoutMs);
    });
    return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
  }

  /** Fence everything at the revocation bound unless a later read succeeds first. */
  private armExpiry(): void {
    if (!this.running) return;
    clearTimeout(this.expiryTimer);
    const delay = Math.max(0, this.readAt + FENCE_DEADLINE_MS - this.now());
    this.expiryTimer = this.timer(() => {
      this.expiryTimer = undefined;
      this.options.onExpired();
    }, delay);
  }

  /** `oldEpochReadAt`: start of the last read that saw the old epoch, before the commit. */
  private armSettleDeadline(oldEpochReadAt: number, previousEpoch: string): void {
    if (!this.running) return;
    const delay = Math.max(0, oldEpochReadAt + FENCE_DEADLINE_MS - this.now());
    const timer = this.timer(() => {
      this.settleTimers.delete(timer);
      this.options.onSettleDeadline(previousEpoch);
    }, delay);
    this.settleTimers.add(timer);
  }

  /** Polls on a fixed cadence; a slow read never delays the next tick (reads are coalesced). */
  private poll(): void {
    if (!this.running) return;
    this.pollTimer = this.timer(() => this.poll(), this.pollMs);
    void this.refresh();
  }

  private timer(run: () => void, delay: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.inOwnContext(run), delay);
    timer.unref?.();
    return timer;
  }
}
