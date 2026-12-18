/** At most this many connection checkout waits ride on one invocation's answer (#1519). */
export const PG_ACQUIRE_SAMPLE_LIMIT = 64;
export const PG_ACQUIRE_MAX_SECONDS = 60;

/**
 * One invocation's `ctx.db` connection checkout waits, in seconds, for the lane's pg acquire
 * metric. The child sends them on the invocation's answer, not in a broker callback of their own
 * (#1519). A reservoir keeps the answer bounded at any query rate; samples are rounded to the
 * microsecond, so a full reservoir adds well under a kilobyte to the reply frame.
 */
export class PgAcquireReservoir {
  private count = 0;
  private samples: number[] = [];

  add(seconds: number): void {
    const count = ++this.count;
    const index = count <= PG_ACQUIRE_SAMPLE_LIMIT ? count - 1 : Math.floor(Math.random() * count);
    if (index < PG_ACQUIRE_SAMPLE_LIMIT) {
      this.samples[index] = Math.round(Math.min(PG_ACQUIRE_MAX_SECONDS, seconds) * 1e6) / 1e6;
    }
  }

  /** The samples so far, once; undefined when there are none. */
  take(): number[] | undefined {
    const samples = this.samples;
    this.samples = [];
    this.count = 0;
    return samples.length > 0 ? samples : undefined;
  }
}
