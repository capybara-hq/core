import { untilAborted } from "../../../until-aborted.js";

/** Host-only emergency transports share one pool per replica, independent of all child lanes. */
export class DeviceCleanupAllowance {
  private erasing = false;
  tryRunErasure<T>(
    work: (track: (pending: Promise<unknown>) => void) => Promise<T>,
    signal: AbortSignal,
    deadline: number,
    observe: (event: "overdue" | "late") => void,
  ): Promise<T> | undefined {
    return this.run(work, signal, deadline, observe, true);
  }
  private active = 0;
  /** The caller stops waiting at its deadline. A non-cooperative transport
   * still occupies its permit until completion, including after lease loss. */
  tryRun<T>(
    work: (track: (pending: Promise<unknown>) => void) => Promise<T>,
    signal: AbortSignal,
    deadline: number,
    observe: (event: "overdue" | "late") => void,
  ): Promise<T> | undefined {
    return this.run(work, signal, deadline, observe, false);
  }
  private run<T>(
    work: (track: (pending: Promise<unknown>) => void) => Promise<T>,
    signal: AbortSignal,
    deadline: number,
    observe: (event: "overdue" | "late") => void,
    erasure: boolean,
  ): Promise<T> | undefined {
    if (erasure && this.erasing) return;
    const release = this.tryAcquire();
    if (!release) return;
    if (erasure) this.erasing = true;
    let reported = false;
    const overdue = () => {
      if (reported) return;
      reported = true;
      observe("overdue");
    };
    // Lease loss can abort the caller before this deadline. Keep observing
    // the underlying work until it exits, even after that early abort.
    const timer = setTimeout(overdue, Math.ceil(Math.max(0, deadline - performance.now())));
    timer.unref();
    const attempts: Promise<unknown>[] = [];
    const pending = Promise.resolve()
      .then(() => work((attempt) => attempts.push(attempt)))
      .finally(async () => {
        await Promise.allSettled(attempts);
        clearTimeout(timer);
        if (erasure) this.erasing = false;
        release();
        if (reported || performance.now() >= deadline || signal.reason?.name === "TimeoutError") {
          overdue();
          observe("late");
        }
      });
    return untilAborted(pending, signal);
  }

  tryAcquire(): (() => void) | undefined {
    if (this.active >= 2) return;
    this.active++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.active--;
    };
  }
}
