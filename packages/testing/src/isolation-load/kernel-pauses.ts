import { readFileSync } from "node:fs";
import { PerformanceObserver } from "node:perf_hooks";
import { now } from "./clock.js";

/**
 * The kernel replica's own pauses (#1519 hardware-derived expectations, tail attribution): its GC
 * pauses (perf_hooks `gc` entries) and its event-loop stalls (a 10 ms timer's late ticks), on the
 * host wall clock, kept for the last two minutes so a traced call reads the ones that overlap it.
 * A stall carries the thread's schedstat run-queue wait over it (Linux; null elsewhere): its wait
 * part, the rest is the loop running. Diagnostics only: started only for a traced isolated arm.
 */

export interface PauseInterval {
  startedAt: number;
  endedAt: number;
}

export interface StallInterval extends PauseInterval {
  /** The thread's run-queue wait (schedstat) over the late tick's period; null off Linux. */
  waitMs: number | null;
}

export interface KernelPauses {
  gc: PauseInterval[];
  stalls: StallInterval[];
}

const TICK_MS = 10;
/** A tick this much later than due is a stall. */
const LATE_MS = 2;
const KEEP_MS = 120_000;

function threadWaitMs(): number | null {
  if (process.platform !== "linux") return null;
  try {
    const wait = Number(readFileSync("/proc/thread-self/schedstat", "utf8").split(" ")[1]);
    return Number.isFinite(wait) ? wait / 1e6 : null;
  } catch {
    return null;
  }
}

/** The pauses that overlap `[from, to]`, in the order recorded. */
export function pausesBetween(pauses: KernelPauses, from: number, to: number): KernelPauses {
  const overlaps = (p: PauseInterval) => p.endedAt > from && p.startedAt < to;
  return { gc: pauses.gc.filter(overlaps), stalls: pauses.stalls.filter(overlaps) };
}

/** Drops what ended before `before`; both lists are in end order. */
export function prunePauses(pauses: KernelPauses, before: number): void {
  for (const list of [pauses.gc, pauses.stalls]) {
    const first = list.findIndex((p) => p.endedAt >= before);
    list.splice(0, first === -1 ? list.length : first);
  }
}

export function recordKernelPauses(): {
  between(from: number, to: number): KernelPauses;
  stop(): void;
} {
  const pauses: KernelPauses = { gc: [], stalls: [] };
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const startedAt = performance.timeOrigin + entry.startTime;
      pauses.gc.push({ startedAt, endedAt: startedAt + entry.duration });
    }
  });
  observer.observe({ entryTypes: ["gc"] });
  let due = now() + TICK_MS;
  let wait = threadWaitMs();
  const timer = setInterval(() => {
    const at = now();
    const waited = threadWaitMs();
    if (at - due > LATE_MS)
      pauses.stalls.push({
        startedAt: due,
        endedAt: at,
        waitMs: waited === null || wait === null ? null : Math.max(0, waited - wait),
      });
    wait = waited;
    due = at + TICK_MS;
    prunePauses(pauses, at - KEEP_MS);
  }, TICK_MS);
  timer.unref();
  return {
    between: (from, to) => pausesBetween(pauses, from, to),
    stop() {
      clearInterval(timer);
      observer.disconnect();
    },
  };
}
