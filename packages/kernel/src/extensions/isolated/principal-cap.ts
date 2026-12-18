import type { LoopSaturation } from "./loop-saturation.js";

/**
 * Saturation-adaptive unary cap per principal (plan 2.2i).
 *
 * Most of the kernel's work per isolated call is call-level: preflight, admission, dispatch and
 * response frames. So while the replica's event loop stays above its target, the principal that
 * holds most of the extension's reserved unary calls, while other principals use it too, gets a
 * lower in-flight cap, adjusted per
 * window (AIMD). Every other principal keeps `maxUnaryPerPrincipal`, and calls over a cap wait
 * in the fair queue as at the fixed cap: nothing is refused.
 *
 * Dominance is decided at admission and then held through the next window, so a principal whose
 * in-flight calls dip under its lowered cap is not handed the full cap back at once.
 *
 * The constants are provisional until 2.7a measures them (coordinator decision 2026-12-09).
 *
 * Dominance is judged on reserved calls, not on demand (reserved plus queued): plan task 2.7b
 * measured both on prod at a load the host carries (#1519). Judging on demand raised members'
 * p95 under a heavy principal by 37% against the reserved rule, for the same heavy cost, while
 * the reserved rule at a 40% target cost the heavy principal 2% of its calls for 21% better
 * members' p95.
 */

export const CAP_DECREASE = 0.75;
export const CAP_INCREASE = 0.125;
/** A dominant principal keeps at least this many unary calls in flight. */
export const CAP_FLOOR = 2;
/** The factor never sinks below this, so recovery takes a bounded number of windows. */
const MIN_FACTOR = 0.25;
/** Control stops once utilization falls below this fraction of the target. */
const RELEASE_FRACTION = 0.6;
/** Principals remembered per window; beyond it, others count as using the extension. */
export const RECENT_PRINCIPALS = 64;
/**
 * Windows over which another principal's use counts (8 × 250 ms = 2 s). It must be much longer
 * than the gap between members' calls: at about 2 member calls/s, 2 s pass without one with
 * probability e^-4 ≈ 2% (#1800 review L1, coordinator decision 2026-12-11).
 */
export const RECENT_WINDOWS = 8;

export class AdaptivePrincipalCap {
  /** 1 while the loop is below its target: no principal is capped. */
  private factor = 1;
  /** The last window through which each principal counts as dominant. */
  private readonly dominantUntil = new Map<string, number>();
  /** Principals admitted on the extension in each of the last {@link RECENT_WINDOWS} windows. */
  private readonly recent: { principals: Set<string>; overflow: boolean }[] = [
    { principals: new Set(), overflow: false },
  ];

  constructor(private readonly saturation: LoopSaturation) {
    saturation.onWindow((utilization, target) => this.closeWindow(utilization, target));
  }

  /** Whether any principal can currently be capped (for tests and metrics). */
  get active(): boolean {
    return this.factor < 1;
  }

  /**
   * The unary in-flight cap for `principal`, which holds `reserved` of the extension's
   * `totalReserved` unary calls on this replica; `base` is `maxUnaryPerPrincipal`.
   */
  limit(principal: string, base: number, reserved: number, totalReserved: number): number {
    this.saturation.advance();
    this.remember(principal);
    if (this.factor >= 1) return base;
    const window = this.saturation.window;
    // Dominant: at least half of the extension's reserved calls, while other principals used the
    // extension in the last 2 s. Members' calls are short and sparse, so "others reserved right
    // now" would rarely hold; a principal truly alone on the extension has no one here to
    // protect, and saturation from elsewhere is left to each extension's own dominant principal
    // (#1800 review L1).
    if (reserved >= CAP_FLOOR && reserved * 2 >= totalReserved && this.othersRecently(principal)) {
      this.dominantUntil.set(principal, window + 1);
    }
    const until = this.dominantUntil.get(principal);
    if (until === undefined || until < window) return base;
    return Math.min(base, Math.max(CAP_FLOOR, Math.round(base * this.factor)));
  }

  /**
   * Whether `principal` is capped as dominant in the current window. Read after
   * {@link AdaptivePrincipalCap.limit}, which decides dominance at admission.
   */
  dominant(principal: string): boolean {
    if (this.factor >= 1) return false;
    return (this.dominantUntil.get(principal) ?? -1) >= this.saturation.window;
  }

  private remember(principal: string): void {
    const window = this.recent[this.recent.length - 1] as (typeof this.recent)[number];
    if (window.principals.has(principal)) return;
    if (window.principals.size >= RECENT_PRINCIPALS) window.overflow = true;
    else window.principals.add(principal);
  }

  private othersRecently(principal: string): boolean {
    return this.recent.some(
      ({ principals, overflow }) =>
        overflow || principals.size > (principals.has(principal) ? 1 : 0),
    );
  }

  private closeWindow(utilization: number, target: number): void {
    this.recent.push({ principals: new Set(), overflow: false });
    if (this.recent.length > RECENT_WINDOWS) this.recent.shift();
    if (utilization > target) {
      this.factor = Math.max(MIN_FACTOR, this.factor * CAP_DECREASE);
    } else if (utilization < target * RELEASE_FRACTION) {
      this.factor = 1;
    } else if (this.factor < 1) {
      this.factor = Math.min(1, this.factor + CAP_INCREASE);
    }
    if (this.factor >= 1) {
      this.dominantUntil.clear();
      return;
    }
    const window = this.saturation.window;
    for (const [principal, until] of this.dominantUntil) {
      if (until < window) this.dominantUntil.delete(principal);
    }
  }
}
