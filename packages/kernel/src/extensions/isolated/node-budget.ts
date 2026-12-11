import type { NodeBudgetView, SandboxClass } from "./engine-admission.js";

/** How often a replica reads its node's budget (also its heartbeat to the guard). */
export const NODE_BUDGET_INTERVAL_MS = 5_000;
/** A reading older than this never blocks a lane start. */
export const NODE_BUDGET_STALE_MS = 15_000;

export interface NodeBudgetReaderOptions {
  read: () => Promise<NodeBudgetView>;
  intervalMs?: number;
  staleMs?: number;
  now?: () => number;
  onError?: (err: unknown) => void;
}

/**
 * One replica's view of its node's sandbox budget (plan task 3.1b): reads the guard every
 * {@link NODE_BUDGET_INTERVAL_MS} while started. The reading is a hint for lane scale-up and the
 * `node_sandbox_bytes` gauge; the guard stays the authority on every launch. The reads also keep
 * this process counted as a live owner for the guard's floors.
 *
 * Its timer is node-local supervision, like the lane timers: it holds no shared state, and is
 * stopped on shutdown.
 */
export class NodeBudgetReader {
  private last: { view: NodeBudgetView; at: number } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private reading: Promise<void> | undefined;

  constructor(private readonly options: NodeBudgetReaderOptions) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.refresh();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** One read now; concurrent callers share it. Never rejects. */
  refresh(): Promise<void> {
    this.reading ??= this.options
      .read()
      .then(
        (view) => {
          this.last = { view, at: this.now() };
        },
        (err: unknown) => this.options.onError?.(err),
      )
      .finally(() => {
        this.reading = undefined;
        if (this.running) {
          clearTimeout(this.timer);
          this.timer = setTimeout(
            () => void this.refresh(),
            this.options.intervalMs ?? NODE_BUDGET_INTERVAL_MS,
          );
          this.timer.unref?.();
        }
      });
    return this.reading;
  }

  /**
   * Whether the last fresh reading admits a sandbox of `laneClass` for this process. True without
   * a reading or with a stale one: then the guard alone decides.
   */
  admits(laneClass: SandboxClass): boolean {
    const fresh = this.fresh();
    return fresh === undefined || fresh.admits[laneClass];
  }

  /** The node's reserved and budget bytes for the gauge, from a fresh reading. */
  bytes(): { usedBytes: number; budgetBytes: number } | undefined {
    const fresh = this.fresh();
    return fresh && { usedBytes: fresh.reservedBytes, budgetBytes: fresh.budgetBytes };
  }

  private fresh(): NodeBudgetView | undefined {
    if (!this.last) return undefined;
    const age = this.now() - this.last.at;
    return age > (this.options.staleMs ?? NODE_BUDGET_STALE_MS) ? undefined : this.last.view;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
