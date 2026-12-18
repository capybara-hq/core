import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { now } from "./clock.js";
import { engineGet } from "./environment.js";
import {
  type PressureSample,
  readCpuPressure,
  readSandboxScheduler,
} from "./resource-diagnostics.js";

export interface LaneCpuSample {
  laneId: string;
  at: number;
  quota: string;
  usageUsec: number;
  periods: number;
  throttledPeriods: number;
  throttledUsec: number;
  diagnostics?: Omit<PressureSample, "at">;
}

const sandboxName = /^\/capybara-extension-([a-f0-9-]{36})$/;

export function createLaneCpuSampler(socket: string, diagnostics = false) {
  const groups = new Map<string, { path: string; pid: number }>();
  return async (container: {
    Id: string;
    Names?: string[];
  }): Promise<LaneCpuSample | undefined> => {
    if (process.platform !== "linux") return;
    const laneId = container.Names?.flatMap((name) => sandboxName.exec(name)?.[1] ?? [])[0];
    if (!laneId) return;
    try {
      let group = groups.get(container.Id);
      if (!group) {
        const inspect = await engineGet(socket, `/containers/${container.Id}/json`);
        if (inspect.status !== 200) return;
        const pid = (JSON.parse(inspect.body) as { State?: { Pid?: number } }).State?.Pid;
        if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return;
        const membership = await readFile(`/proc/${pid}/cgroup`, "utf8");
        const path = membership
          .split("\n")
          .find((line) => line.startsWith("0::/"))
          ?.slice(3);
        if (!path) return;
        group = { path: join("/sys/fs/cgroup", path), pid };
        groups.set(container.Id, group);
      }
      const [stat, quota] = await Promise.all([
        readFile(join(group.path, "cpu.stat"), "utf8"),
        readFile(join(group.path, "cpu.max"), "utf8"),
      ]);
      const counters = new Map(
        stat
          .trim()
          .split("\n")
          .map((line) => {
            const [name, raw] = line.trim().split(/\s+/);
            return [name, Number(raw)] as const;
          }),
      );
      const usageUsec = counters.get("usage_usec");
      const periods = counters.get("nr_periods");
      const throttledPeriods = counters.get("nr_throttled");
      const throttledUsec = counters.get("throttled_usec");
      if (
        usageUsec === undefined ||
        periods === undefined ||
        throttledPeriods === undefined ||
        throttledUsec === undefined ||
        ![usageUsec, periods, throttledPeriods, throttledUsec].every(Number.isFinite)
      )
        return;
      let resources: LaneCpuSample["diagnostics"];
      if (diagnostics) {
        const [pressure, scheduler] = await Promise.all([
          readCpuPressure(join(group.path, "cpu.pressure")),
          readSandboxScheduler(group.pid),
        ]);
        resources = { pressure, ...scheduler };
      }
      return {
        laneId,
        ...(resources && { diagnostics: resources }),
        at: now(),
        quota: quota.trim(),
        usageUsec,
        periods,
        throttledPeriods,
        throttledUsec,
      };
    } catch {
      // A lane can exit between the Engine list and the read; cgroup v2 can also be unavailable.
      return undefined;
    }
  };
}

export type LaneCpuPhase = {
  quota: string;
  periods: number;
  throttledPeriods: number;
  throttledFraction: number | null;
  throttledUsec: number;
  /**
   * Throttled time per elapsed time: the same at any CFS period, unlike `throttledFraction`
   * (#1519, sandboxes moved from 100 ms to 10 ms periods).
   */
  throttledShare: number;
  meanCores: number;
};

/**
 * Per lane, its cgroup CPU before and during the heavy phase. `readyAt` (from `laneReadyTimes`)
 * adds `heavyAfterReady`: the heavy phase from the lane's first sample at or after it was ready,
 * so a lane started during the phase is not charged for its own start-up burst.
 */
export function summarizeLaneCpu(
  samples: readonly LaneCpuSample[],
  window: { start: number; end: number },
  heavyStartedAt: number,
  readyAt: ReadonlyMap<string, number> = new Map(),
) {
  const byLane = new Map<string, LaneCpuSample[]>();
  for (const sample of samples) {
    const lane = byLane.get(sample.laneId);
    if (lane) lane.push(sample);
    else byLane.set(sample.laneId, [sample]);
  }
  function delta(
    samples: readonly LaneCpuSample[],
    start: number,
    end: number,
  ): LaneCpuPhase | null {
    const inside = samples.filter(({ at }) => at >= start && at < end);
    const first = inside[0];
    const last = inside.at(-1);
    if (!first || !last || last.at <= first.at) return null;
    const periods = last.periods - first.periods;
    const throttledPeriods = last.throttledPeriods - first.throttledPeriods;
    return {
      quota: last.quota,
      periods,
      throttledPeriods,
      throttledFraction: periods > 0 ? throttledPeriods / periods : null,
      throttledUsec: last.throttledUsec - first.throttledUsec,
      throttledShare: (last.throttledUsec - first.throttledUsec) / ((last.at - first.at) * 1_000),
      meanCores: (last.usageUsec - first.usageUsec) / ((last.at - first.at) * 1_000),
    };
  }
  return [...byLane].map(([laneId, lane]) => {
    const ready = readyAt.get(laneId);
    const heavy = delta(lane, heavyStartedAt, window.end);
    return {
      laneId,
      readyAt: ready === undefined ? null : new Date(ready).toISOString(),
      baseline: delta(lane, window.start, heavyStartedAt),
      heavy,
      heavyAfterReady:
        ready === undefined || ready <= heavyStartedAt ? heavy : delta(lane, ready, window.end),
    };
  });
}
