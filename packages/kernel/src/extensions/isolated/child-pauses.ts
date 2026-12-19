import { PerformanceObserver } from "node:perf_hooks";

/**
 * Event-loop stalls and GC pauses of an isolated child, per traced invocation (#1519, diagnostics
 * only). The load harness found warm tail calls slow inside the child while every kernel-side
 * stage stayed short; this tells a child GC or scheduling stall apart from the extension's work.
 *
 * Nothing runs until the kernel asks for a traced invocation (`diagnostics` on the invoke frame,
 * set only while a diagnostics subscriber listens): the first one starts a {@link LOOP_SAMPLE_MS}
 * timer and a GC observer, and they stop again once no traced invocation ran for
 * {@link PAUSE_IDLE_MS}. Each sample is O(1) into fixed rings, so a lane in production never pays
 * for it and a traced one pays one short timer callback per sample.
 */

export const LOOP_SAMPLE_MS = 10;
/** About 20 s of loop samples. */
export const LOOP_SAMPLES = 2048;
export const GC_ENTRIES = 256;
export const PAUSE_IDLE_MS = 30_000;

export interface ChildPause {
  /** The longest the child's event loop was blocked while the invocation ran. */
  loopMaxMs: number;
  /** GC pause time that overlapped the invocation, and the number of such pauses. */
  gcMs: number;
  gcCount: number;
}

/** The clock, timer and GC source (a test seam). */
export interface PauseSources {
  now(): number;
  every(run: () => void, ms: number): () => void;
  /** Calls `onEntry` for each GC pause; the returned `flush` delivers pending ones at once. */
  observeGc(onEntry: (startTime: number, duration: number) => void): {
    flush(): void;
    stop(): void;
  };
}

export const nodePauseSources: PauseSources = {
  now: () => performance.now(),
  every(run, ms) {
    const timer = setInterval(run, ms);
    timer.unref();
    return () => clearInterval(timer);
  },
  observeGc(onEntry) {
    const deliver = (entries: PerformanceEntry[]) => {
      for (const entry of entries) onEntry(entry.startTime, entry.duration);
    };
    const observer = new PerformanceObserver((list) => deliver(list.getEntries()));
    observer.observe({ entryTypes: ["gc"] });
    return {
      flush: () => deliver(observer.takeRecords()),
      stop: () => observer.disconnect(),
    };
  },
};

class Ring {
  private readonly at: Float64Array;
  private readonly value: Float64Array;
  private next = 0;
  size = 0;

  constructor(private readonly capacity: number) {
    this.at = new Float64Array(capacity);
    this.value = new Float64Array(capacity);
  }

  push(at: number, value: number): void {
    this.at[this.next] = at;
    this.value[this.next] = value;
    this.next = (this.next + 1) % this.capacity;
    if (this.size < this.capacity) this.size++;
  }

  clear(): void {
    this.next = 0;
    this.size = 0;
  }

  /** Newest first, until `visit` returns false. */
  scan(visit: (at: number, value: number) => boolean): void {
    for (let index = 0; index < this.size; index++) {
      const slot = (this.next - 1 - index + this.capacity) % this.capacity;
      if (!visit(this.at[slot] as number, this.value[slot] as number)) return;
    }
  }
}

export class ChildPauseMonitor {
  /** Loop samples: when the timer fired and how late it was. */
  private readonly loop = new Ring(LOOP_SAMPLES);
  /** GC pauses: when each began and how long it lasted. */
  private readonly gc = new Ring(GC_ENTRIES);
  private stopTimer: (() => void) | undefined;
  private gcSource: ReturnType<PauseSources["observeGc"]> | undefined;
  private lastTick = 0;
  private lastUse = 0;
  private active = 0;

  constructor(private readonly sources: PauseSources = nodePauseSources) {}

  /** Whether the timer and observer run (for tests). */
  get running(): boolean {
    return this.stopTimer !== undefined;
  }

  /** A traced invocation starts: returns its start time. */
  begin(): number {
    const now = this.sources.now();
    this.active++;
    this.lastUse = now;
    this.start(now);
    return now;
  }

  /**
   * The kernel traces calls (a lane started while it does): sampling starts as for a traced
   * invocation and stops the same way, so the lane's first traced invocation is covered too.
   */
  wake(): void {
    const now = this.sources.now();
    this.lastUse = now;
    this.start(now);
  }

  private start(now: number): void {
    if (this.stopTimer) return;
    this.lastTick = now;
    this.gcSource = this.sources.observeGc((start, duration) => this.gc.push(start, duration));
    this.stopTimer = this.sources.every(() => this.tick(), LOOP_SAMPLE_MS);
  }

  /** The traced invocation that began at `start` ends: its pauses. */
  end(start: number): ChildPause {
    const now = this.sources.now();
    this.active = Math.max(0, this.active - 1);
    this.lastUse = now;
    this.gcSource?.flush();
    // A stall still in progress at the end has no sample yet: count how overdue the timer is.
    let loopMaxMs = Math.max(0, now - (this.lastTick + LOOP_SAMPLE_MS));
    // A sample at `at`, `lag` late, means the loop was blocked from `at - lag` to `at`.
    this.loop.scan((at, lag) => {
      // A sample at or before the start covers a stall that ended before the invocation began.
      if (at <= start) return false;
      if (at - lag <= now && lag > loopMaxMs) loopMaxMs = lag;
      return true;
    });
    let gcMs = 0;
    let gcCount = 0;
    this.gc.scan((at, duration) => {
      const overlap = Math.min(now, at + duration) - Math.max(start, at);
      if (overlap > 0) {
        gcMs += overlap;
        gcCount++;
      }
      // GC entries arrive in start order; a pause is far shorter than a second.
      return at + 1_000 >= start;
    });
    return { loopMaxMs, gcMs, gcCount };
  }

  /** Stops sampling at once (the lane closes). */
  stop(): void {
    this.stopTimer?.();
    this.stopTimer = undefined;
    this.gcSource?.stop();
    this.gcSource = undefined;
    this.loop.clear();
    this.gc.clear();
  }

  private tick(): void {
    const now = this.sources.now();
    this.loop.push(now, Math.max(0, now - this.lastTick - LOOP_SAMPLE_MS));
    this.lastTick = now;
    if (this.active === 0 && now - this.lastUse >= PAUSE_IDLE_MS) this.stop();
  }
}
