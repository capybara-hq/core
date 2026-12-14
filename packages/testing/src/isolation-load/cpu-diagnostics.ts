import { cpus, loadavg } from "node:os";

type LoadAverage = { oneMinute: number; fiveMinutes: number; fifteenMinutes: number };

export interface RunnerCpu {
  logicalCpus: number;
  meanBusyPercent: number | null;
  peakBusyPercent: number | null;
  loadSamples: number;
  meanLoad: LoadAverage;
  peakLoad: LoadAverage;
}

export function cpuTicks() {
  return cpus().reduce(
    (total, { times }) => ({
      idle: total.idle + times.idle,
      busy: total.busy + times.user + times.nice + times.sys + times.irq,
    }),
    { idle: 0, busy: 0 },
  );
}

export function busyPercent(start: ReturnType<typeof cpuTicks>, end: ReturnType<typeof cpuTicks>) {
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

/** Host-wide CPU and load during the heavy phase, including processes outside the harness. */
export function monitorRunnerCpu(): () => RunnerCpu {
  const runnerStart = cpuTicks();
  let previousRunner = runnerStart;
  let peakBusy: number | null = null;
  const load = [sampleLoad()];
  const sample = () => {
    const current = cpuTicks();
    const busy = busyPercent(previousRunner, current);
    if (busy !== null) peakBusy = Math.max(peakBusy ?? 0, busy);
    previousRunner = current;
    load.push(sampleLoad());
  };
  const timer = setInterval(sample, 1_000);
  timer.unref();
  let result: RunnerCpu | undefined;
  return () => {
    if (result) return result;
    clearInterval(timer);
    sample();
    result = {
      logicalCpus: cpus().length,
      meanBusyPercent: busyPercent(runnerStart, previousRunner),
      peakBusyPercent: peakBusy,
      loadSamples: load.length,
      meanLoad: loadSummary(load, (values) => values.reduce((a, b) => a + b, 0) / values.length),
      peakLoad: loadSummary(load, (values) => Math.max(...values)),
    };
    return result;
  };
}
