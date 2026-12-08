import { monitorEventLoopDelay } from "node:perf_hooks";
import { now } from "./clock.js";

export type Phase = "warmup" | "steady-a" | "steady-b";

export interface ProcessPhase {
  pid: number;
  phase: Phase;
  start: number;
  end: number;
  elapsedMs: number;
  cpuCores: number;
  cpu: NodeJS.CpuUsage;
  mainThreadCpuCores: number;
  rssPeakBytes: number;
  rssMeanBytes: number;
  eventLoopDelayMs: { p50: number | null; p99: number | null; max: number | null };
}

export interface ProcessReport {
  role: "driver" | "upstream" | "heavy-upstream" | "replica";
  pid: number;
  replica?: number;
  phases: ProcessPhase[];
}

/** One process owns its clocks, histogram and CPU counters. */
export function processMeter() {
  const delay = monitorEventLoopDelay({ resolution: 1 });
  let active:
    | {
        phase: Phase;
        start: number;
        monotonic: number;
        cpu: NodeJS.CpuUsage;
        threadCpu: NodeJS.CpuUsage;
        rss: number[];
      }
    | undefined;
  const timer = setInterval(() => active?.rss.push(process.memoryUsage.rss()), 1_000).unref();

  function transition(next: Phase | null): ProcessPhase | null {
    let sample: ProcessPhase | null = null;
    const end = now();
    const monotonic = performance.now();
    if (active) {
      delay.disable();
      const elapsedMs = Math.max(0.001, monotonic - active.monotonic);
      const cpu = process.cpuUsage(active.cpu);
      const thread = process.threadCpuUsage(active.threadCpu);
      active.rss.push(process.memoryUsage.rss());
      sample = {
        pid: process.pid,
        phase: active.phase,
        start: active.start,
        end,
        elapsedMs,
        cpu,
        cpuCores: (cpu.user + cpu.system) / elapsedMs / 1_000,
        mainThreadCpuCores: (thread.user + thread.system) / elapsedMs / 1_000,
        rssPeakBytes: active.rss.reduce((peak, n) => Math.max(peak, n), 0),
        rssMeanBytes: active.rss.reduce((sum, n) => sum + n, 0) / active.rss.length,
        eventLoopDelayMs: {
          p50: delay.count ? delay.percentile(50) / 1e6 : null,
          p99: delay.count ? delay.percentile(99) / 1e6 : null,
          max: delay.count ? delay.max / 1e6 : null,
        },
      };
    }
    active = undefined;
    if (next) {
      delay.reset();
      delay.enable();
      active = {
        phase: next,
        start: end,
        monotonic,
        cpu: process.cpuUsage(),
        threadCpu: process.threadCpuUsage(),
        rss: [process.memoryUsage.rss()],
      };
    }
    return sample;
  }

  return {
    transition,
    close() {
      transition(null);
      clearInterval(timer);
    },
  };
}
