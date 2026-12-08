/**
 * A per-call signal that aborts when any of its sources aborts, for hot paths whose sources
 * outlive the call (a grant, a lane, a client pool's epoch).
 *
 * `AbortSignal.any` keeps a WeakRef to every composite in each source's dependant set and
 * registers it with two FinalizationRegistries. With a long-lived source those entries pile up
 * until a major collection, which then spends its pause clearing JS weak references and runs the
 * cleanup callbacks right after (plan 2.7a-3: about 1 s of blocked event loop per collection at
 * 200 calls/s). A timeout source also keeps the composite strongly reachable until it fires.
 *
 * A linked signal uses plain listeners instead: an abort of a source reaches it synchronously, as
 * with `AbortSignal.any`, and {@link LinkedSignal.dispose} removes the listeners (and the
 * deadline timer) when the call ends, so nothing outlives the call. The owner must call
 * `dispose` on every path that ends the call; until then each source holds the call's
 * controller.
 */
export interface LinkedSignal {
  readonly signal: AbortSignal;
  /** Follows one more source; aborts at once with its reason when it already aborted. */
  follow(source: AbortSignal | null | undefined): void;
  /** Aborts with a `TimeoutError` after `ms`, like `AbortSignal.timeout`, unless disposed first. */
  deadline(ms: number): void;
  /** Aborts it now (an `AbortError` by default, as `AbortController.abort()`) and disposes. */
  abort(reason?: unknown): void;
  /** Stops following the sources and clears the deadline (idempotent). The state is kept. */
  dispose(): void;
}

export function linkSignals(sources: Iterable<AbortSignal | null | undefined> = []): LinkedSignal {
  const controller = new AbortController();
  const followed: AbortSignal[] = [];
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    for (const source of followed) source.removeEventListener("abort", onAbort);
    followed.length = 0;
  };
  const abort = (reason?: unknown) => {
    if (controller.signal.aborted) return;
    controller.abort(reason);
    // An aborted signal never changes again: nothing left to follow.
    dispose();
  };
  function onAbort(this: AbortSignal) {
    abort(this.reason);
  }

  const link: LinkedSignal = {
    signal: controller.signal,
    follow(source) {
      if (source == null || disposed) return;
      if (source.aborted) {
        abort(source.reason);
        return;
      }
      followed.push(source);
      source.addEventListener("abort", onAbort, { once: true });
    },
    deadline(ms) {
      if (disposed) return;
      clearTimeout(timer);
      timer = setTimeout(
        () => abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
        Math.max(0, ms),
      );
      timer.unref();
    },
    abort,
    dispose,
  };
  for (const source of sources) link.follow(source);
  return link;
}
