import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The deployment grant epoch as one replica sees it (isolation capacity spec 2026-12-04,
 * "Required change: grant epoch").
 *
 * PostgreSQL advances `extension_grant_epoch.epoch` in the transaction of every committed change to
 * a table the isolated grant check reads (migration 0234). Each replica polls it once per second.
 * A changed epoch makes every cached grant stale; a replica that cannot read the epoch stops
 * trusting its cache after `maxAgeMs` and fences in-flight isolated work at the revocation bound.
 *
 * Worst case for a revocation committed just after a read started at `t`: the next read starts at
 * `t + pollMs` and settles within `maxAgeMs - pollMs` (the read timeout), so the change is seen by
 * `t + maxAgeMs`; in-flight work not revalidated at the new epoch is fenced
 * `REVOCATION_BOUND_MS - maxAgeMs` later ({@link GrantEpochOptions.onSettleDeadline}), which is
 * `t + 5 s`. If no read succeeds, the expiry timer fences everything at `t + 5 s` too.
 *
 * Why a plain per-replica timer and not `@LockedInterval`: a locked interval runs once per tick
 * across all replicas, on a worker, but the epoch guards each replica's own in-memory cache, so
 * every replica (api, worker and gateway alike) must read it itself. The read is a one-row
 * primary-key lookup and writes nothing, so a timer per replica carries no cross-replica state;
 * the source of truth stays in PostgreSQL. It runs only after an isolated grant was requested on
 * this replica and stops when the extension host closes.
 */

/** #1373: stale kernel admission or broker access ends at most 5 s after a revocation commits. */
export const REVOCATION_BOUND_MS = 5_000;
export const GRANT_EPOCH_POLL_MS = 1_000;

export interface GrantEpochOptions {
  /** Reads the current epoch; rejects when PostgreSQL cannot be reached. */
  read: () => Promise<string>;
  /** How long a successful read is trusted (`extensionHost.capacity.grantEpochMaxAgeMs`). */
  maxAgeMs: number;
  /** Called after a read that observed a different epoch than the previous successful read. */
  onChange: (epoch: string) => void;
  /**
   * Called `REVOCATION_BOUND_MS - maxAgeMs` after a change was observed: in-flight work that has
   * not been revalidated at the new epoch by then must be fenced.
   */
  onSettleDeadline: () => void;
  /** Called once when no read has succeeded for {@link REVOCATION_BOUND_MS}. */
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
    if (options.maxAgeMs <= this.pollMs || options.maxAgeMs >= REVOCATION_BOUND_MS) {
      throw new RangeError("The grant epoch age must exceed the poll interval and stay below 5 s");
    }
    this.readTimeoutMs = options.maxAgeMs - this.pollMs;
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

  /** The fresh epoch, reading PostgreSQL first when needed; undefined when that read fails. */
  async ensureFresh(): Promise<string | undefined> {
    return this.fresh() ?? (await this.refresh());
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
    this.epoch = epoch;
    if (startedAt > this.readAt) {
      this.readAt = startedAt;
      this.armExpiry();
    }
    if (previous !== undefined && previous !== epoch) {
      this.options.onChange(epoch);
      this.armSettleDeadline();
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
    const delay = Math.max(0, this.readAt + REVOCATION_BOUND_MS - this.now());
    this.expiryTimer = this.timer(() => {
      this.expiryTimer = undefined;
      this.options.onExpired();
    }, delay);
  }

  private armSettleDeadline(): void {
    if (!this.running) return;
    const timer = this.timer(() => {
      this.settleTimers.delete(timer);
      this.options.onSettleDeadline();
    }, REVOCATION_BOUND_MS - this.options.maxAgeMs);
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
