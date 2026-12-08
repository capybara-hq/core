import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { constants, type PerformanceEntry, PerformanceObserver } from "node:perf_hooks";
import { getHeapSpaceStatistics, setFlagsFromString } from "node:v8";
import type { Phase } from "./process-metrics.js";
import { SCHED_SAMPLER_SOURCE } from "./sched-sampler.js";

/**
 * Stall attribution of one replica's heavy phase (plan 2.7a-3): every event is stamped on the
 * host's monotonic clock (`process.hrtime`, CLOCK_MONOTONIC on Linux), the same clock as the CPU
 * profile's sample ticks and the scheduler sampler, so timer gaps, collections, profile samples and
 * scheduler state line up without wall-clock conversion.
 */

const LOOP_TICK_MS = 10;
const LONG_DELAY_MS = 20;
const HEAP_EVERY_MS = 1_000;
/** A source signal is reported once this many composites depend on it at the same time. */
const LONG_LIVED_DEPENDANTS = 256;

export const monotonicMs = (): number => Number(process.hrtime.bigint()) / 1e6;

export interface StallGcEntry {
  /** Monotonic start in ms. */
  start: number;
  durationMs: number;
  /** perf_hooks `detail.kind` (`constants.NODE_PERFORMANCE_GC_*`: 1 minor, 4 major, 8 incremental, 16 weak callbacks). */
  kind: number;
  flags: number;
}

export interface StallTimerGap {
  /** Monotonic ms when the 10 ms tick was due and when it ran. */
  due: number;
  observed: number;
  lateMs: number;
}

export interface HeapSample {
  at: number;
  /** Used bytes per V8 heap space. */
  spaces: Record<string, number>;
  afterMajorGc?: true;
}

export interface CompositeSource {
  /** First stack that composed over the source once it passed the reporting threshold. */
  stack: string;
  maxDependants: number;
  composites: number;
}

export interface AbortSignalAnyStats {
  calls: number;
  /** Composites built over at least one source that already had LONG_LIVED_DEPENDANTS dependants. */
  overLongLived: number;
  sources: CompositeSource[];
}

export interface StallRecord {
  node: string;
  pid: number;
  /** Monotonic window of the heavy phase. */
  start: number;
  end: number;
  /** Monotonic ms minus `performance.now()`, at start and at end (the alignment error is the difference). */
  performanceOffsetMs: [number, number];
  gcEntries: StallGcEntry[];
  timerGaps: StallTimerGap[];
  heap: HeapSample[];
  abortSignalAny: AbortSignalAnyStats;
  sampler: "running" | "unavailable";
}

function dependantsSymbol(signal: AbortSignal): symbol | undefined {
  return Object.getOwnPropertySymbols(signal).find((s) => s.description === "kDependantSignals");
}

/**
 * Wraps `AbortSignal.any` in this process to count compositions and find the long-lived sources
 * that collect dependants (diagnostic pass only; the wrapper adds a little CPU per call).
 */
export function instrumentAbortSignalAny(): { stats(): AbortSignalAnyStats; restore(): void } {
  const original = AbortSignal.any;
  const sources = new WeakMap<AbortSignal, CompositeSource>();
  const reported: CompositeSource[] = [];
  let calls = 0;
  let overLongLived = 0;
  let symbol: symbol | undefined;
  AbortSignal.any = function any(signals: Iterable<AbortSignal>): AbortSignal {
    calls++;
    const list = [...signals];
    let longLived = false;
    for (const source of list) {
      symbol ??= dependantsSymbol(source);
      const size = symbol
        ? ((source as unknown as Record<symbol, Set<unknown> | undefined>)[symbol]?.size ?? 0)
        : 0;
      if (size < LONG_LIVED_DEPENDANTS) continue;
      longLived = true;
      let entry = sources.get(source);
      if (!entry) {
        entry = { stack: new Error().stack ?? "", maxDependants: size, composites: 0 };
        sources.set(source, entry);
        reported.push(entry);
      }
      entry.composites++;
      if (size > entry.maxDependants) entry.maxDependants = size;
    }
    if (longLived) overLongLived++;
    return original.call(AbortSignal, list);
  };
  return {
    stats: () => ({
      calls,
      overLongLived,
      sources: [...reported].sort((a, b) => b.composites - a.composites).slice(0, 20),
    }),
    restore: () => {
      AbortSignal.any = original;
    },
  };
}

/** Starts the /proc sampler as its own process, so it keeps sampling while this event loop stalls. */
function startSampler(path: string, tid: number): ChildProcess | undefined {
  if (process.platform !== "linux") return undefined;
  return spawn(process.execPath, ["-e", SCHED_SAMPLER_SOURCE, String(tid), path], {
    stdio: ["pipe", "ignore", "inherit"],
  });
}

/** Records the heavy phase (`steady-b`) of the replica it runs in. */
export function stallRecorder(directory: string) {
  const session = new Session();
  session.connect();
  let active = false;
  let record: StallRecord | undefined;
  let tick: NodeJS.Timeout | undefined;
  let heapTimer: NodeJS.Timeout | undefined;
  let sampler: ChildProcess | undefined;
  let any: ReturnType<typeof instrumentAbortSignalAny> | undefined;
  const offset = () => monotonicMs() - performance.now();

  const heapSample = (afterMajorGc?: true): HeapSample => ({
    at: monotonicMs(),
    spaces: Object.fromEntries(
      getHeapSpaceStatistics().map((space) => [space.space_name, space.space_used_size]),
    ),
    ...(afterMajorGc && { afterMajorGc }),
  });

  const observer = new PerformanceObserver((list) => collect(list.getEntries()));
  const collect = (entries: PerformanceEntry[]) => {
    if (!record) return;
    const shift = record.performanceOffsetMs[0];
    for (const entry of entries) {
      const detail = (entry as PerformanceEntry & { detail?: { kind?: number; flags?: number } })
        .detail;
      const kind = detail?.kind ?? 0;
      record.gcEntries.push({
        start: entry.startTime + shift,
        durationMs: entry.duration,
        kind,
        flags: detail?.flags ?? 0,
      });
      // The observer runs in a task after the collection: the used size here is what survived.
      if (kind === constants.NODE_PERFORMANCE_GC_MAJOR) record.heap.push(heapSample(true));
    }
  };

  const stopTimers = () => {
    clearInterval(tick);
    clearInterval(heapTimer);
    observer.disconnect();
  };

  async function finish() {
    if (!record) return;
    collect(observer.takeRecords());
    stopTimers();
    setFlagsFromString("--no-trace-gc-nvp");
    record.end = monotonicMs();
    record.performanceOffsetMs[1] = offset();
    record.abortSignalAny = any?.stats() ?? { calls: 0, overLongLived: 0, sources: [] };
    any?.restore();
    any = undefined;
    sampler?.stdin?.end();
    sampler = undefined;
    const { profile } = await session.post("Profiler.stop");
    await Promise.all([
      writeFile(join(directory, "stall-heavy.cpuprofile"), JSON.stringify(profile)),
      writeFile(join(directory, "stall-heavy.json"), JSON.stringify(record)),
    ]);
    record = undefined;
  }

  return {
    async transition(phase: Phase | null) {
      if (active) {
        active = false;
        await finish();
      }
      if (phase !== "steady-b") return;
      await mkdir(directory, { recursive: true });
      await session.post("Profiler.enable");
      await session.post("Profiler.setSamplingInterval", { interval: 1_000 });
      const start = monotonicMs();
      record = {
        node: process.version,
        pid: process.pid,
        start,
        end: start,
        performanceOffsetMs: [offset(), 0],
        gcEntries: [],
        timerGaps: [],
        heap: [heapSample()],
        abortSignalAny: { calls: 0, overLongLived: 0, sources: [] },
        sampler: "unavailable",
      };
      sampler = startSampler(join(directory, "stall-sched.jsonl"), process.pid);
      if (sampler) record.sampler = "running";
      any = instrumentAbortSignalAny();
      // trace-gc-nvp prints one line per collection to stdout, which the harness keeps as the
      // replica log; the analysis picks the lines out of it.
      setFlagsFromString("--trace-gc-nvp");
      observer.observe({ entryTypes: ["gc"] });
      // Profiler start blocks the loop once; the gap clock starts after it.
      await session.post("Profiler.start");
      let due = monotonicMs() + LOOP_TICK_MS;
      tick = setInterval(() => {
        const observed = monotonicMs();
        const lateMs = observed - due;
        if (lateMs >= LONG_DELAY_MS) record?.timerGaps.push({ due, observed, lateMs });
        due = observed + LOOP_TICK_MS;
      }, LOOP_TICK_MS).unref();
      heapTimer = setInterval(() => record?.heap.push(heapSample()), HEAP_EVERY_MS).unref();
      active = true;
    },
    close() {
      stopTimers();
      any?.restore();
      sampler?.stdin?.end();
      session.disconnect();
    },
  };
}
