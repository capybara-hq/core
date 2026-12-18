/** At most this many connection checkout waits ride on one invocation's answer (#1519). */
export const PG_ACQUIRE_SAMPLE_LIMIT = 64;
export const PG_ACQUIRE_MAX_SECONDS = 60;
/**
 * The most dropped samples one terminal frame may report (#1519): sixteen full reservoirs. A call
 * past it still reports this many (the child saturates the count), so a lane can raise
 * `pg_acquire_samples_dropped` by at most this much per call, and the kernel refuses a frame that
 * claims more as a protocol violation.
 */
export const PG_ACQUIRE_DROPPED_MAX = 16 * PG_ACQUIRE_SAMPLE_LIMIT;

/** What one invocation reports on its terminal frame: its samples and how many it left out. */
export interface PgAcquireReport {
  /** Waits of checkouts that got a connection. */
  samples: number[];
  /** Waits of checkouts that failed (a refused lease, a connect error, a cancelled wait). */
  failed: number[];
  /** Samples beyond the reservoir, at most {@link PG_ACQUIRE_DROPPED_MAX}. */
  dropped: number;
}

/**
 * One invocation's `ctx.db` connection checkout waits, in seconds, with their outcome, for the
 * lane's pg acquire metric. The child sends them on the invocation's terminal frame, not in a
 * broker callback of their own (#1519). One reservoir over both outcomes keeps the frame bounded
 * at any query rate; samples are rounded to the microsecond, so a full reservoir adds well under
 * a kilobyte to the frame.
 */
export class PgAcquireReservoir {
  private count = 0;
  private entries: { seconds: number; ok: boolean }[] = [];

  add(seconds: number, ok: boolean): void {
    const count = ++this.count;
    const index = count <= PG_ACQUIRE_SAMPLE_LIMIT ? count - 1 : Math.floor(Math.random() * count);
    if (index < PG_ACQUIRE_SAMPLE_LIMIT) {
      const rounded = Math.round(Math.min(PG_ACQUIRE_MAX_SECONDS, seconds) * 1e6) / 1e6;
      this.entries[index] = { seconds: rounded, ok };
    }
  }

  /** The samples so far and how many the reservoir left out, once; undefined when there are none. */
  take(): PgAcquireReport | undefined {
    const entries = this.entries;
    const count = this.count;
    this.entries = [];
    this.count = 0;
    if (count === 0) return undefined;
    return {
      samples: entries.filter((entry) => entry.ok).map((entry) => entry.seconds),
      failed: entries.filter((entry) => !entry.ok).map((entry) => entry.seconds),
      dropped: Math.min(PG_ACQUIRE_DROPPED_MAX, count - entries.length),
    };
  }
}
