/**
 * Token buckets per key, on the guard's clock. They live in the guard's own memory, which is
 * correct here: the guard is a single process (`scale: 1`, spec §2.2) and sees every attest, so a
 * replica-local bucket is the deployment's bucket. An idle bucket is full and is dropped once its
 * key has no connection left (`forget`).
 */
export class TokenBuckets {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
    private readonly now: () => number,
  ) {}

  /** Takes one token for `key`; false when none is left. */
  take(key: string): boolean {
    const now = this.now();
    if (this.buckets.size > 1024) for (const known of [...this.buckets.keys()]) this.forget(known);
    const bucket = this.buckets.get(key) ?? { tokens: this.burst, at: now };
    const tokens = Math.min(
      this.burst,
      bucket.tokens + ((now - bucket.at) / 1000) * this.perSecond,
    );
    if (tokens < 1) {
      this.buckets.set(key, { tokens, at: now });
      return false;
    }
    this.buckets.set(key, { tokens: tokens - 1, at: now });
    return true;
  }

  /** Drops a key's bucket once it has refilled, so idle sources hold no memory. */
  forget(key: string) {
    const bucket = this.buckets.get(key);
    if (!bucket) return;
    const tokens = bucket.tokens + ((this.now() - bucket.at) / 1000) * this.perSecond;
    if (tokens >= this.burst) this.buckets.delete(key);
  }
}
