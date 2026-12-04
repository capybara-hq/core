/**
 * The deployment grant epoch as one replica sees it (isolation capacity spec 2026-12-04,
 * "Required change: grant epoch").
 *
 * PostgreSQL advances `extension_grant_epoch.epoch` in the transaction of every committed change to
 * a table the isolated grant check reads (migration 0234). Each replica polls it once per second.
 * A changed epoch makes every cached grant stale; a replica that cannot read the epoch stops
 * trusting its cache after `maxAgeMs` and fences in-flight isolated work after the revocation
 * bound. A lost bus hint therefore delays a revocation by at most about one poll interval, and
 * never beyond {@link REVOCATION_BOUND_MS}.
 *
 * Why a plain per-replica timer and not `@LockedInterval`: a locked interval runs once per tick
 * across all replicas, on a worker, but the epoch guards each replica's own in-memory cache, so
 * every replica (api, worker and gateway alike) must read it itself. The read is a one-row
 * primary-key lookup and writes nothing, so a timer per replica carries no cross-replica state;
 * the source of truth stays in PostgreSQL. It runs only while an isolated grant has been issued
 * on this replica and stops when the extension host closes.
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
  /** Called once per outage when no read has succeeded for {@link REVOCATION_BOUND_MS}. */
  onExpired: () => void;
  onFault?: (err: unknown) => void;
  pollMs?: number;
  now?: () => number;
}

export class GrantEpoch {
  private epoch: string | undefined;
  /** Start time of the last successful read: the snapshot it saw is at least this old. */
  private readAt = Number.NEGATIVE_INFINITY;
  private reading: Promise<string | undefined> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private expired = false;
  private readonly now: () => number;
  private readonly pollMs: number;

  constructor(private readonly options: GrantEpochOptions) {
    this.now = options.now ?? (() => performance.now());
    this.pollMs = options.pollMs ?? GRANT_EPOCH_POLL_MS;
    if (options.maxAgeMs <= this.pollMs || options.maxAgeMs >= REVOCATION_BOUND_MS) {
      throw new RangeError("The grant epoch age must exceed the poll interval and stay below 5 s");
    }
  }

  /** Starts polling on this replica; idempotent. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The epoch when the last successful read is younger than `maxAgeMs`, otherwise undefined. */
  fresh(): string | undefined {
    return this.now() - this.readAt < this.options.maxAgeMs ? this.epoch : undefined;
  }

  /** The fresh epoch, reading PostgreSQL first when needed; undefined when that read fails. */
  async ensureFresh(): Promise<string | undefined> {
    return this.fresh() ?? (await this.refresh());
  }

  /** One read at a time; concurrent callers share it. */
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
      epoch = await this.options.read();
    } catch (err) {
      this.options.onFault?.(err);
      this.checkExpiry();
      return undefined;
    }
    const previous = this.epoch;
    this.epoch = epoch;
    this.readAt = Math.max(this.readAt, startedAt);
    this.expired = false;
    if (previous !== undefined && previous !== epoch) this.options.onChange(epoch);
    return this.fresh();
  }

  private checkExpiry(): void {
    if (this.expired || this.epoch === undefined) return;
    if (this.now() - this.readAt < REVOCATION_BOUND_MS) return;
    this.expired = true;
    this.options.onExpired();
  }

  private schedule(delay: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh().finally(() => {
        this.checkExpiry();
        this.schedule(this.pollMs);
      });
    }, delay);
    this.timer.unref?.();
  }
}
