/** Pool capabilities needed by {@link LoginBudget} to coordinate shared login slots. */
export interface BudgetedPool {
  limit(): number;
  held(): number;
  waiting(): number;
  closeIdle(): boolean;
  serveWaiter(): void;
}

/**
 * The backend slots of one login in this process, shared by its pools: a draining revision's
 * multiplexer and its successor's open at most `backendsPerLogin` backends together, so the
 * login's connection limit stays `replicas × backendsPerLogin + 2` through an upgrade. The newest
 * pool comes first: a borrow it cannot place closes an older pool's idle backend, and an older
 * pool's backend is closed, not kept, when the newest pool waits. A slot is free once its session
 * ended (the socket closed), not when the close was asked.
 */
export class LoginBudget {
  /** In start order: the last is the newest. */
  readonly pools: BudgetedPool[] = [];

  private limit(): number {
    return this.pools.at(-1)?.limit() ?? 0;
  }

  private used(): number {
    let used = 0;
    for (const pool of this.pools) used += pool.held();
    return used;
  }

  /** Whether `pool` may open one more backend now. */
  acquire(pool: BudgetedPool): boolean {
    if (this.used() < this.limit()) return true;
    if (pool !== this.pools.at(-1)) return false;
    // the newest pool's borrow frees a slot: it is served when that session has ended
    for (const older of this.pools) if (older !== pool && older.closeIdle()) break;
    return false;
  }

  /** Whether a pool newer than `pool` waits for a backend. */
  newerWaiting(pool: BudgetedPool): boolean {
    for (let at = this.pools.length - 1; at >= 0; at--) {
      const other = this.pools[at] as BudgetedPool;
      if (other === pool) return false;
      if (other.waiting() > 0) return true;
    }
    return false;
  }

  /** Free slots go to the waiting borrows, the newest pool's first. */
  freed(): void {
    for (;;) {
      if (this.used() >= this.limit()) return;
      const pool = this.pools.findLast((candidate) => candidate.waiting() > 0);
      if (!pool) return;
      pool.serveWaiter();
    }
  }
}

/** The login budgets of one process (one replica); a test may hold several. */
export class PgLoginBudgets {
  private readonly logins = new Map<string, LoginBudget>();

  /** @internal */
  join(key: string, pool: BudgetedPool): LoginBudget {
    let budget = this.logins.get(key);
    if (!budget) {
      budget = new LoginBudget();
      this.logins.set(key, budget);
    }
    budget.pools.push(pool);
    return budget;
  }

  /** @internal */
  leave(key: string, pool: BudgetedPool): void {
    const budget = this.logins.get(key);
    if (!budget) return;
    const at = budget.pools.indexOf(pool);
    if (at >= 0) budget.pools.splice(at, 1);
    if (budget.pools.length === 0) this.logins.delete(key);
    else budget.freed();
  }
}

export const PROCESS_BUDGETS = new PgLoginBudgets();
