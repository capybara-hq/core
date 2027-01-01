import { AsyncLocalStorage } from "node:async_hooks";

// The fence store lives apart from `TransactionHost`: the write fence on every pool
// (`run-write-fence.ts`) reads it, and the host itself reaches the pool through the startup
// activation, which would close an import cycle.

/** How a fence admits the transaction it runs in (`TransactionOptions.admission` in `transaction-host.ts`). */
export interface FenceAdmission {
  /** The transaction asked for shared admission (`admission: "shared"`). */
  shared: boolean;
  /**
   * The ordered authority prelude (`withTransactionFencePrelude`; never with `shared`): the
   * fence runs it exactly once, after its org-level admission (the org row) and before any
   * conversation row, the place of the permission authority locks in the global lock order.
   */
  prelude?: () => Promise<void>;
}

/** The mode a fence admitted a transaction in (a fence returning nothing admits exclusively). */
export type AdmissionMode = "shared" | "exclusive";

/** A fence: checks the caller's authority, takes its admission locks and says in which mode. */
export type TransactionFence = (
  admission: FenceAdmission,
) => Promise<AdmissionMode | undefined> | Promise<void>;

/** A caller's execution authority, checked inside every new transaction before domain writes. */
export const fences = new AsyncLocalStorage<TransactionFence>();

export function withTransactionFence<T>(fence: TransactionFence, fn: () => Promise<T>): Promise<T> {
  return fences.run(fence, fn);
}

/**
 * Whether a fence is installed in this context (a claimed run's `RunExecution.withClaim`). A writer
 * whose transaction must hold the org row before its permission authority locks requires it: only
 * an inherited fence runs the ordered prelude after the org row.
 */
export function hasTransactionFence(): boolean {
  return fences.getStore() !== undefined;
}
