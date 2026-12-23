import { performance } from "node:perf_hooks";
import { IsolatedRpcError } from "./rpc.js";

/**
 * Serving preflight slots of one org on one isolated extension and replica (plan 2.2h).
 *
 * A preflight resolves config and checks the grant before a call can queue for a lane. The org
 * has `limit` slots at once. The last {@link preflightHeadroom} of them go only to principals
 * holding none, so one principal (alone or not) holds at most `limit - headroom` and another
 * principal's call still finds a slot.
 *
 * A call that finds no slot waits briefly instead of failing at once: at most
 * {@link PREFLIGHT_WAIT_MS} and never past its own deadline, in a bounded queue served round
 * robin by principal. Each released slot wakes one waiter.
 */

export const PREFLIGHT_WAIT_MS = 50;
/** Calls of one org that may wait for a preflight slot per extension and replica. */
export const PREFLIGHT_WAITERS_PER_ORG = 32;

export function preflightHeadroom(limit: number): number {
  return Math.max(1, Math.ceil(limit / 4));
}

export type PreflightLimit = "org" | "principal";
export type PreflightCause = "full" | "timeout";

/** Thrown when no slot frees in time; `limit` names what was full at the last attempt. */
export type PreflightRefusal = (limit: PreflightLimit, reason: PreflightCause) => Error;

interface Waiter {
  principal: string;
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  /** What blocked this waiter last, for its refusal. */
  blocked: PreflightLimit;
  cleanup: () => void;
}

interface OrgSlots {
  held: number;
  byPrincipal: Map<string, number>;
  /** Waiting calls by principal; the map's order is the round-robin order. */
  waiting: Map<string, Waiter[]>;
  waiters: number;
}

export interface PreflightSlotOptions {
  /** Separate policy release gates use the original hook deadline. Real preflight
   * slots always keep the default short wait. */
  maxWaitMs?: number;
  maxWaiters?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  now?: () => number;
}

export class PreflightSlots {
  private readonly orgs = new Map<string, OrgSlots>();

  constructor(
    private readonly refusal: PreflightRefusal,
    private readonly options: PreflightSlotOptions = {},
  ) {}

  /**
   * Takes a slot for `principal` in `org`, or waits for one. `limit` is read on every attempt
   * (it is hot). `deadlineAt` is on the performance.now() clock.
   */
  acquire(
    org: string,
    principal: string,
    limit: () => number,
    signal?: AbortSignal,
    deadlineAt?: number,
  ): (() => void) | Promise<() => void> {
    if (signal?.aborted) throw new IsolatedRpcError("cancelled");
    const slots = this.slots(org);
    // Waiting principals keep their turn: a new call of the same principal queues behind them.
    const blocked = slots.waiting.has(principal)
      ? "principal"
      : this.blocked(slots, principal, limit());
    if (blocked === undefined) return this.take(org, slots, principal, limit);
    const now = (this.options.now ?? (() => performance.now()))();
    const waitMs = Math.min(
      this.options.maxWaitMs ?? PREFLIGHT_WAIT_MS,
      (deadlineAt ?? Number.POSITIVE_INFINITY) - now,
    );
    if (
      waitMs <= 0 ||
      slots.waiters >= (this.options.maxWaiters?.() ?? PREFLIGHT_WAITERS_PER_ORG)
    ) {
      this.forgetIfIdle(org, slots);
      throw this.refusal(blocked, waitMs <= 0 ? "timeout" : "full");
    }
    return new Promise<() => void>((resolve, reject) => {
      const set = this.options.setTimer ?? ((run, ms) => setTimeout(run, ms).unref());
      const clear = this.options.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout));
      const expire = () => {
        if (this.remove(org, slots, waiter)) reject(this.refusal(waiter.blocked, "timeout"));
      };
      const abort = () => {
        if (this.remove(org, slots, waiter)) reject(new IsolatedRpcError("cancelled"));
      };
      const timer = set(expire, waitMs);
      const waiter: Waiter = {
        principal,
        resolve,
        reject,
        blocked,
        cleanup: () => {
          clear(timer);
          signal?.removeEventListener("abort", abort);
        },
      };
      signal?.addEventListener("abort", abort, { once: true });
      const queue = slots.waiting.get(principal);
      if (queue) queue.push(waiter);
      else slots.waiting.set(principal, [waiter]);
      slots.waiters++;
    });
  }

  /** Slots held in `org` (for tests and metrics). */
  held(org: string): number {
    return this.orgs.get(org)?.held ?? 0;
  }

  waiting(org: string): number {
    return this.orgs.get(org)?.waiters ?? 0;
  }

  private slots(org: string): OrgSlots {
    let slots = this.orgs.get(org);
    if (!slots) {
      slots = { held: 0, byPrincipal: new Map(), waiting: new Map(), waiters: 0 };
      this.orgs.set(org, slots);
    }
    return slots;
  }

  private blocked(slots: OrgSlots, principal: string, limit: number): PreflightLimit | undefined {
    if (slots.held >= limit) return "org";
    // The last slots stay for principals holding none.
    const own = slots.byPrincipal.get(principal) ?? 0;
    if (own > 0 && slots.held >= Math.max(1, limit - preflightHeadroom(limit))) return "principal";
    return undefined;
  }

  private take(org: string, slots: OrgSlots, principal: string, limit: () => number): () => void {
    slots.held++;
    slots.byPrincipal.set(principal, (slots.byPrincipal.get(principal) ?? 0) + 1);
    let holding = true;
    return () => {
      if (!holding) return;
      holding = false;
      slots.held--;
      const own = (slots.byPrincipal.get(principal) ?? 0) - 1;
      if (own <= 0) slots.byPrincipal.delete(principal);
      else slots.byPrincipal.set(principal, own);
      this.wake(org, slots, limit);
      this.forgetIfIdle(org, slots);
    };
  }

  /** Gives the freed slot to one waiter, taking principals in turn. */
  private wake(org: string, slots: OrgSlots, limit: () => number): void {
    const current = limit();
    for (const [principal, queue] of slots.waiting) {
      const waiter = queue[0];
      if (!waiter) continue;
      const blocked = this.blocked(slots, principal, current);
      if (blocked !== undefined) {
        waiter.blocked = blocked;
        continue;
      }
      // Reserve before unlinking the last waiter so remove cannot forget the
      // org between owners when only one slot is available.
      const release = this.take(org, slots, principal, limit);
      this.remove(org, slots, waiter);
      // The served principal goes to the back of the turn order.
      const rest = slots.waiting.get(principal);
      if (rest) {
        slots.waiting.delete(principal);
        slots.waiting.set(principal, rest);
      }
      waiter.resolve(release);
      return;
    }
  }

  private remove(org: string, slots: OrgSlots, waiter: Waiter): boolean {
    const queue = slots.waiting.get(waiter.principal);
    const index = queue?.indexOf(waiter) ?? -1;
    if (!queue || index === -1) return false;
    queue.splice(index, 1);
    if (queue.length === 0) slots.waiting.delete(waiter.principal);
    slots.waiters--;
    waiter.cleanup();
    this.forgetIfIdle(org, slots);
    return true;
  }

  private forgetIfIdle(org: string, slots: OrgSlots): void {
    if (slots.held === 0 && slots.waiters === 0) this.orgs.delete(org);
  }
}
