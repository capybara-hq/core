import { LOOP_WINDOW_MS, type LoopSaturation } from "./loop-saturation.js";
import { CAP_FLOOR, CAP_INCREASE } from "./principal-cap.js";

/**
 * Paces the dominant principal's unary starts across an isolated extension's lanes on one
 * replica (#1519).
 *
 * The adaptive principal cap (plan 2.2i) bounds how many unary calls the dominant principal holds
 * at once, but each of its calls that ends frees a slot its queue fills at once: its starts, and
 * the SQL and broker work each start brings, arrive in bursts on the shared event loop, PostgreSQL
 * pool and Redis client. A member's call that lands in such a burst waits behind it.
 *
 * So while a principal is dominant (only while the replica's loop is above the adaptive cap's
 * target, {@link AdaptivePrincipalCap.dominant}), its starts are spread evenly over each window:
 * one every `LOOP_WINDOW_MS / budget` ms on virtual time (GCRA): each start moves the
 * principal's next slot one interval on from the later of its previous slot and one interval
 * ago, so a start that fires late (timer rounding, a busy loop) costs no slot later on. The
 * budget is the previous window's starts plus {@link CAP_INCREASE}, never under
 * {@link CAP_FLOOR}; but in a window where pacing held the principal back, the starts measure
 * pacing itself, so the budget does not fall (only a fall in demand or the in-flight cap lowers
 * it). Pacing smooths the principal's starts at about its current rate, it does not shed them:
 * the in-flight cap still sets how much it may hold. Every other principal starts at once.
 *
 * All state is in process memory, per extension and replica, and bounded by the principals that
 * started or were held back in the last two windows.
 */
export class UnaryPacing {
  /** Starts per principal in the current window. */
  private current = new Map<string, number>();
  /** Principals pacing held back in the current window. */
  private deferred = new Set<string>();
  /** The start budget per window of each principal, from the previous window. */
  private budgets = new Map<string, number>();
  /** Each paced principal's next start slot (virtual time). */
  private readonly next = new Map<string, number>();
  /** When each principal held back by pacing may next start, until it does. */
  private readonly due = new Map<string, number>();

  constructor(
    private readonly saturation: LoopSaturation,
    private readonly dominant: (principal: string) => boolean,
  ) {
    saturation.onWindow((_utilization, _target, now) => {
      const budgets = new Map<string, number>();
      for (const principal of new Set([...this.current.keys(), ...this.deferred])) {
        const grown = Math.max(
          CAP_FLOOR,
          Math.ceil((this.current.get(principal) ?? 0) * (1 + CAP_INCREASE)),
        );
        budgets.set(
          principal,
          this.deferred.has(principal) ? Math.max(grown, this.budget(principal)) : grown,
        );
      }
      this.budgets = budgets;
      this.current = new Map();
      this.deferred = new Set();
      for (const [principal, at] of this.next) {
        if (now - at >= 2 * LOOP_WINDOW_MS) this.next.delete(principal);
      }
    });
  }

  /** The start budget per window of a paced principal. */
  budget(principal: string): number {
    return this.budgets.get(principal) ?? CAP_FLOOR;
  }

  private interval(principal: string): number {
    return LOOP_WINDOW_MS / this.budget(principal);
  }

  /**
   * When `principal` may start its next unary call: `now` unless it is dominant and its next
   * pacing slot is still ahead. A principal held back is remembered until it starts, for
   * {@link UnaryPacing.nextDue}.
   */
  eligibleAt(principal: string, now = this.saturation.now()): number {
    this.saturation.advance(now);
    if (!this.dominant(principal)) {
      this.due.delete(principal);
      return now;
    }
    const at = this.next.get(principal);
    if (at === undefined || at <= now) return now;
    this.deferred.add(principal);
    this.due.set(principal, at);
    return at;
  }

  /** Records a unary start of `principal`. */
  started(principal: string, now = this.saturation.now()): void {
    this.saturation.advance(now);
    this.current.set(principal, (this.current.get(principal) ?? 0) + 1);
    this.due.delete(principal);
    if (!this.dominant(principal)) {
      this.next.delete(principal);
      return;
    }
    const interval = this.interval(principal);
    // Virtual time: a late start takes the slot it was due, not one counted from its lateness.
    this.next.set(principal, Math.max(this.next.get(principal) ?? now, now - interval) + interval);
  }

  /**
   * The earliest time a principal held back by pacing may start, or Infinity. Times already
   * past are forgotten: their principal was retried by the admission pass that reads this.
   */
  nextDue(now = this.saturation.now()): number {
    let next = Number.POSITIVE_INFINITY;
    for (const [principal, at] of this.due) {
      if (at <= now) this.due.delete(principal);
      else next = Math.min(next, at);
    }
    return next;
  }
}
