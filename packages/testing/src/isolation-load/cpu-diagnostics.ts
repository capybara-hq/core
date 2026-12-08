import { AsyncLocalStorage, createHook } from "node:async_hooks";
import { cpus, loadavg } from "node:os";
import { cpuUsage, threadCpuUsage } from "node:process";

type LoadAverage = { oneMinute: number; fiveMinutes: number; fifteenMinutes: number };

export interface HeavyPhaseCpu {
  durationMs: number;
  runner: {
    logicalCpus: number;
    meanBusyPercent: number | null;
    peakBusyPercent: number | null;
    loadSamples: number;
    meanLoad: LoadAverage;
    peakLoad: LoadAverage;
  };
  /** Combined kernel replicas, harness driver and fake servers in the same Node process. */
  sharedProcessCores: number;
  /** CPU attributed to each replica's async callbacks on the shared JavaScript thread. */
  replicaThreadCores: number[];
}

function cpuTicks() {
  return cpus().reduce(
    (total, { times }) => ({
      idle: total.idle + times.idle,
      busy: total.busy + times.user + times.nice + times.sys + times.irq,
    }),
    { idle: 0, busy: 0 },
  );
}

function busyPercent(start: ReturnType<typeof cpuTicks>, end: ReturnType<typeof cpuTicks>) {
  const busy = end.busy - start.busy;
  const ticks = busy + end.idle - start.idle;
  return ticks > 0 && busy >= 0 ? (100 * busy) / ticks : null;
}

function sampleLoad(): LoadAverage {
  const [oneMinute = 0, fiveMinutes = 0, fifteenMinutes = 0] = loadavg();
  return { oneMinute, fiveMinutes, fifteenMinutes };
}

function loadSummary(samples: readonly LoadAverage[], stat: (values: number[]) => number) {
  return {
    oneMinute: stat(samples.map((s) => s.oneMinute)),
    fiveMinutes: stat(samples.map((s) => s.fiveMinutes)),
    fifteenMinutes: stat(samples.map((s) => s.fifteenMinutes)),
  };
}

/** The two replicas share a thread. Attribute CPU at async callback boundaries during heavy load. */
export function replicaCpuDiagnostics(replicas: number, readThreadCpu = threadCpuUsage) {
  const context = new AsyncLocalStorage<number>();
  let stop: (() => HeavyPhaseCpu) | undefined;
  return {
    run<T>(replica: number, work: () => T): T {
      return context.run(replica, work);
    },
    start(): () => HeavyPhaseCpu {
      const startedAt = performance.now();
      const processStart = cpuUsage();
      const runnerStart = cpuTicks();
      let previousRunner = runnerStart;
      let peakBusy: number | null = null;
      const load = [sampleLoad()];
      const replicaMicros = Array.from({ length: replicas }, () => 0);
      const stack: (number | undefined)[] = [];
      let currentReplica: number | undefined;
      let previousThread: NodeJS.CpuUsage | undefined;
      const switchTo = (replica: number | undefined) => {
        if (currentReplica === replica) return;
        const currentThread = readThreadCpu();
        if (currentReplica !== undefined && previousThread !== undefined) {
          const used =
            currentThread.user + currentThread.system - previousThread.user - previousThread.system;
          replicaMicros[currentReplica] = (replicaMicros[currentReplica] ?? 0) + used;
        }
        currentReplica = replica;
        previousThread = currentThread;
      };
      const hook = createHook({
        before() {
          const replica = context.getStore();
          stack.push(replica);
          switchTo(replica);
        },
        after() {
          stack.pop();
          switchTo(stack.at(-1));
        },
      }).enable();
      const sample = () => {
        const current = cpuTicks();
        const busy = busyPercent(previousRunner, current);
        if (busy !== null) peakBusy = Math.max(peakBusy ?? 0, busy);
        previousRunner = current;
        load.push(sampleLoad());
      };
      const timer = setInterval(sample, 1_000);
      timer.unref();
      let result: HeavyPhaseCpu | undefined;
      stop = () => {
        if (result) return result;
        clearInterval(timer);
        switchTo(undefined);
        hook.disable();
        sample();
        const durationMs = Math.max(1, performance.now() - startedAt);
        const process = cpuUsage(processStart);
        result = {
          durationMs,
          runner: {
            logicalCpus: cpus().length,
            meanBusyPercent: busyPercent(runnerStart, previousRunner),
            peakBusyPercent: peakBusy,
            loadSamples: load.length,
            meanLoad: loadSummary(
              load,
              (values) => values.reduce((a, b) => a + b, 0) / values.length,
            ),
            peakLoad: loadSummary(load, (values) => Math.max(...values)),
          },
          sharedProcessCores: (process.user + process.system) / (durationMs * 1_000),
          replicaThreadCores: replicaMicros.map((used) => used / (durationMs * 1_000)),
        };
        return result;
      };
      return stop;
    },
    close() {
      stop?.();
    },
  };
}
