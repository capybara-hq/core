import { channel } from "node:diagnostics_channel";
import { mkdir, writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { availableParallelism, cpus } from "node:os";
import { join } from "node:path";
import { type PerformanceEntry, PerformanceObserver } from "node:perf_hooks";
import type { Phase } from "./process-metrics.js";

type CapturedPhase = "steady-a" | "steady-b";

export function kernelPhaseProfile(directory: string) {
  const session = new Session();
  session.connect();
  const requests = channel("undici:request:create");
  const connects = channel("undici:client:beforeConnect");
  let active: CapturedPhase | undefined;
  let gcEntries: Array<{ startTime: number; duration: number; detail: unknown }> = [];
  let requestCount = 0;
  let connectCount = 0;

  const collectGc = (entries: PerformanceEntry[]) => {
    for (const entry of entries) {
      const { startTime, duration } = entry;
      const { detail } = entry as PerformanceEntry & { detail: unknown };
      gcEntries.push({ startTime, duration, detail });
    }
  };
  const observer = new PerformanceObserver((list) => collectGc(list.getEntries()));
  const onRequest = () => {
    requestCount++;
  };
  const onConnect = () => {
    connectCount++;
  };

  return {
    async transition(next: Phase | null) {
      if (active) {
        collectGc(observer.takeRecords());
        observer.disconnect();
        requests.unsubscribe(onRequest);
        connects.unsubscribe(onConnect);
        const { profile } = await session.post("Profiler.stop");
        await Promise.all([
          writeFile(
            join(directory, `kernel-isolated-0-${active}.cpuprofile`),
            JSON.stringify(profile),
          ),
          writeFile(
            join(directory, `kernel-isolated-0-${active}.json`),
            JSON.stringify({
              node: process.version,
              pid: process.pid,
              phase: active,
              timeOrigin: performance.timeOrigin,
              platform: process.platform,
              arch: process.arch,
              cpus: availableParallelism(),
              cpuModel: cpus()[0]?.model,
              requestCount,
              connectCount,
              gcEntries,
            }),
          ),
        ]);
        active = undefined;
      }
      if (next !== "steady-a" && next !== "steady-b") return;

      await mkdir(directory, { recursive: true });
      if (next === "steady-a") {
        await session.post("Profiler.enable");
        await session.post("Profiler.setSamplingInterval", { interval: 1_000 });
      }
      gcEntries = [];
      requestCount = 0;
      connectCount = 0;
      active = next;
      observer.observe({ entryTypes: ["gc"] });
      requests.subscribe(onRequest);
      connects.subscribe(onConnect);
      await session.post("Profiler.start");
    },
    close() {
      observer.disconnect();
      requests.unsubscribe(onRequest);
      connects.unsubscribe(onConnect);
      session.disconnect();
    },
  };
}
