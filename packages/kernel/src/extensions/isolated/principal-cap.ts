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
 */

export const CAP_DECREASE = 0.75;
export const CAP_INCREASE = 0.125;
/** A dominant principal keeps at least this many unary calls in flight. */
export const CAP_FLOOR = 2;
/** The factor never sinks below this, so recovery takes a bounded number of windows. */
const MIN_FACTOR = 0.25;
/** Control stops once utilization falls below this fraction of the target. */
const RELEASE_FRACTION = 0.6;

export class AdaptivePrincipalCap {
  /** 1 while the loop is below its target: no principal is capped. */
  private factor = 1;
  /** The last window through which each principal counts as dominant. */
  private readonly dominantUntil = new Map<string, number>();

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
    if (this.factor >= 1) return base;
    const window = this.saturation.window;
    // Dominant: at least half of the extension's reserved calls, and others are using it too. A
    // principal alone on the extension has no one here to protect; saturation from elsewhere is
    // left to each extension's own dominant principal.
    if (reserved >= CAP_FLOOR && totalReserved > reserved && reserved * 2 >= totalReserved) {
      this.dominantUntil.set(principal, window + 1);
    }
    const until = this.dominantUntil.get(principal);
    if (until === undefined || until < window) return base;
    return Math.min(base, Math.max(CAP_FLOOR, Math.round(base * this.factor)));
  }

  private closeWindow(utilization: number, target: number): void {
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
