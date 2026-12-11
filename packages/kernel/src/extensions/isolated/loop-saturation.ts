import { performance } from "node:perf_hooks";

/**
 * The replica's event-loop utilization in fixed windows, for one isolated extension's kernel
 * admission (plan 2.2h, 2.2i). It is sampled when admission runs, never by a timer: each call to
 * {@link LoopSaturation.advance} past a window's end closes that window and tells its listeners
 * the utilization. The callback scheduler and the adaptive principal cap use the same
 * measurement through separate instances, each with its own target.
 */

export const LOOP_WINDOW_MS = 250;

export type WindowListener = (utilization: number, target: number, now: number) => void;

export interface LoopSaturationOptions {
  /** Utilization (0–1) above which the replica counts as saturated. */
  target: () => number;
  /** Event-loop utilization since the previous call (0–1). */
  utilization?: () => number;
  now?: () => number;
}

function loopUtilization(): () => number {
  let previous = performance.eventLoopUtilization();
  return () => {
    const current = performance.eventLoopUtilization();
    const delta = performance.eventLoopUtilization(current, previous);
    previous = current;
    return delta.utilization;
  };
}

export class LoopSaturation {
  private start: number;
  private index = 0;
  private readonly listeners: WindowListener[] = [];
  readonly now: () => number;
  private readonly utilization: () => number;

  constructor(private readonly options: LoopSaturationOptions) {
    this.now = options.now ?? (() => performance.now());
    this.utilization = options.utilization ?? loopUtilization();
    this.start = this.now();
  }

  /** When the current window began (performance.now() clock). */
  get windowStart(): number {
    return this.start;
  }

  /** Counts closed windows: a principal can be marked for the current and the next one. */
  get window(): number {
    return this.index;
  }

  onWindow(listener: WindowListener): void {
    this.listeners.push(listener);
  }

  /** Closes the current window if it has run its length. */
  advance(now = this.now()): void {
    if (now - this.start < LOOP_WINDOW_MS) return;
    const utilization = this.utilization();
    const target = this.options.target();
    this.start = now;
    this.index++;
    for (const listener of this.listeners) listener(utilization, target, now);
  }
}
