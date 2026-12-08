import { mkdir, writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { monitorEventLoopDelay, type PerformanceEntry, PerformanceObserver } from "node:perf_hooks";
import type { Phase } from "./process-metrics.js";

const sampling = {
  samplingInterval: 32 * 1024,
  includeObjectsCollectedByMajorGC: true,
  includeObjectsCollectedByMinorGC: true,
};
const LOOP_TICK_MS = 10;
const LONG_DELAY_MS = 20;

/** Observe one heavy window with all timestamps relative to the same performance time origin. */
export function kernelHeapProfile(directory: string) {
  const session = new Session();
  session.connect();

  const gcEntries: Array<{ startTime: number; duration: number; detail: unknown }> = [];
  const collectGc = (entries: PerformanceEntry[]) => {
    for (const entry of entries) {
      const { startTime, duration } = entry;
      const { detail } = entry as PerformanceEntry & { detail: unknown };
      gcEntries.push({ startTime, duration, detail });
    }
  };
  const gcObserver = new PerformanceObserver((list) => collectGc(list.getEntries()));

  const delay = monitorEventLoopDelay({ resolution: 1 });
  const delayWindows: Array<Record<string, number>> = [];
  const delays: Array<{ due: number; observed: number; lateMs: number }> = [];
  let tick: NodeJS.Timeout | undefined;
  let sampleWindow: NodeJS.Timeout | undefined;
  let start: number | undefined;
  let windowStart = 0;
  let nextDue = 0;

  function recordWindow() {
    const end = performance.now();
    const { external, arrayBuffers, heapUsed } = process.memoryUsage();
    if (delay.count > 0) {
      delayWindows.push({
        start: windowStart,
        end,
        count: delay.count,
        p50Ms: delay.percentile(50) / 1e6,
        p99Ms: delay.percentile(99) / 1e6,
        maxMs: delay.max / 1e6,
        external,
        arrayBuffers,
        heapUsed,
      });
    }
    delay.reset();
    windowStart = end;
  }

  function stopMeasuring() {
    clearInterval(tick);
    clearInterval(sampleWindow);
    gcObserver.disconnect();
    delay.disable();
  }

  return {
    async transition(phase: Phase | null) {
      if (start !== undefined) {
        const end = performance.now();
        recordWindow();
        collectGc(gcObserver.takeRecords());
        stopMeasuring();
        const { profile } = await session.post("HeapProfiler.stopSampling");
        await Promise.all([
          writeFile(
            join(directory, "kernel-isolated-0-heavy.heapprofile"),
            JSON.stringify(profile),
          ),
          writeFile(
            join(directory, "kernel-isolated-0-heavy-heap.json"),
            JSON.stringify({
              node: process.version,
              pid: process.pid,
              timeOrigin: performance.timeOrigin,
              start,
              end,
              sampling,
              gcEntries,
              delayWindows,
              delays,
            }),
          ),
        ]);
        start = undefined;
      }
      if (phase !== "steady-b") return;
      await mkdir(directory, { recursive: true });
      await session.post("HeapProfiler.startSampling", sampling);
      start = performance.now();
      windowStart = start;
      nextDue = start + LOOP_TICK_MS;
      delay.enable();
      gcObserver.observe({ entryTypes: ["gc"] });
      tick = setInterval(() => {
        const observed = performance.now();
        const lateMs = observed - nextDue;
        if (lateMs >= LONG_DELAY_MS) delays.push({ due: nextDue, observed, lateMs });
        nextDue = observed + LOOP_TICK_MS;
      }, LOOP_TICK_MS).unref();
      sampleWindow = setInterval(recordWindow, 1_000).unref();
    },
    close() {
      stopMeasuring();
      session.disconnect();
    },
  };
}
