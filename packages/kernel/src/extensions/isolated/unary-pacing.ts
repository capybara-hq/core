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
 * at most `budget` per window, one every `LOOP_WINDOW_MS / budget` ms, where the budget is its
 * previous window's starts plus {@link CAP_INCREASE}, never under {@link CAP_FLOOR}. Pacing
 * smooths the principal's starts at about its current rate, it does not shed them: the in-flight
 * cap still sets how much it may hold. Every other principal starts at once.
 *
 * All state is in process memory, per extension and replica, and bounded by the principals that
 * started in the last two windows.
 */
export class UnaryPacing {
  /** Starts per principal in the current window. */
  private current = new Map<string, number>();
  /** Starts per principal in the previous window. */
  private previous = new Map<string, number>();
  /** The last start of each paced principal. */
  private readonly last = new Map<string, number>();
  /** When each principal held back by pacing may next start, until it does. */
  private readonly due = new Map<string, number>();

  constructor(
    private readonly saturation: LoopSaturation,
    private readonly dominant: (principal: string) => boolean,
  ) {
    saturation.onWindow((_utilization, _target, now) => {
      this.previous = this.current;
      this.current = new Map();
      for (const [principal, at] of this.last) {
        if (now - at >= 2 * LOOP_WINDOW_MS) this.last.delete(principal);
      }
    });
  }

  /** The start budget per window of a paced principal. */
  budget(principal: string): number {
    const previous = this.previous.get(principal) ?? 0;
    return Math.max(CAP_FLOOR, Math.ceil(previous * (1 + CAP_INCREASE)));
  }

  /**
   * When `principal` may start its next unary call: `now` unless it is dominant and its last
   * start was less than one pacing interval ago. A principal held back is remembered until it
   * starts, for {@link UnaryPacing.nextDue}.
   */
  eligibleAt(principal: string, now = this.saturation.now()): number {
    this.saturation.advance(now);
    if (!this.dominant(principal)) {
      this.due.delete(principal);
      return now;
    }
    const last = this.last.get(principal);
    if (last === undefined) return now;
    const at = last + LOOP_WINDOW_MS / this.budget(principal);
    if (at <= now) return now;
    this.due.set(principal, at);
    return at;
  }

  /** Records a unary start of `principal`. */
  started(principal: string, now = this.saturation.now()): void {
    this.saturation.advance(now);
    this.current.set(principal, (this.current.get(principal) ?? 0) + 1);
    this.due.delete(principal);
    if (this.dominant(principal)) this.last.set(principal, now);
    else this.last.delete(principal);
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
