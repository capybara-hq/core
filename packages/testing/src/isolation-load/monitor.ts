import pg from "pg";
import { now } from "./clock.js";
import { engineGet } from "./environment.js";
import type { HostSnapshot, MetricPoint } from "./host-metrics.js";

/**
 * Resource sampling during one arm, once a second: process CPU and memory, the PostgreSQL backends
 * of the arm's database, the sandbox containers on the dedicated Engine (count, memory and CPU),
 * and a snapshot of the isolated host's own §7 metrics (queue time, lanes, lane starts, cold
 * waits, rejections), which the report reads for the steady window (`host-metrics.ts`).
 */

export interface MonitorResult {
  kernel: { cpuCores: number; rssPeakBytes: number; rssMeanBytes: number };
  postgres: { peakBackends: number; meanBackends: number; peakByLogin: Record<string, number> };
  sandboxes?: {
    peakCount: number;
    meanCount: number;
    peakMemoryBytes: number;
    meanCpuCores: number;
    peakCpuCores: number;
  };
  /** Snapshots of the isolated host's metrics, one per tick and one at stop. */
  host: HostSnapshot[];
  laneCpu?: { at: number; laneId: string; cores: number; throttledFraction: number }[];
}

const SANDBOX_FILTER = encodeURIComponent(
  JSON.stringify({ label: ["com.capybara.extension-sandbox=1"] }),
);

interface Stats {
  memory_stats?: { usage?: number };
  cpu_stats?: {
    cpu_usage?: { total_usage?: number };
    throttling_data?: { throttled_time?: number };
  };
}

export function startMonitor(opts: {
  adminUrl: string;
  database: string;
  engineSocket?: string | undefined;
  /** Reads the isolated host's metrics (absent: none are sampled). */
  hostMetrics?: { collect(): Promise<MetricPoint[]> } | undefined;
  intervalMs?: number;
}): { stop(): Promise<MonitorResult> } {
  const interval = opts.intervalMs ?? 1_000;
  const cpuStart = process.cpuUsage();
  const wallStart = now();
  const rss: number[] = [];
  const backends: number[] = [];
  const peakByLogin: Record<string, number> = {};
  const counts: number[] = [];
  const memory: number[] = [];
  const cpu: number[] = [];
  const host: HostSnapshot[] = [];
  const laneCpu: NonNullable<MonitorResult["laneCpu"]> = [];
  const previousCpu = new Map<string, { at: number; usage: number; throttled: number }>();
  const client = new pg.Client({ connectionString: opts.adminUrl });
  const connected = client.connect().then(
    () => true,
    () => false,
  );
  let busy = false;

  const sampleEngine = async (socket: string) => {
    const list = await engineGet(socket, `/containers/json?filters=${SANDBOX_FILTER}`);
    if (list.status !== 200) return;
    const containers = JSON.parse(list.body) as {
      Id: string;
      Labels: Record<string, string>;
    }[];
    counts.push(containers.length);
    let bytes = 0;
    let cores = 0;
    for (const { Id, Labels } of containers) {
      const stats = await engineGet(socket, `/containers/${Id}/stats?stream=false&one-shot=true`);
      if (stats.status !== 200) continue;
      const parsed = JSON.parse(stats.body) as Stats;
      bytes += parsed.memory_stats?.usage ?? 0;
      const usage = parsed.cpu_stats?.cpu_usage?.total_usage;
      const at = now();
      const before = previousCpu.get(Id);
      if (usage !== undefined) {
        const throttled = parsed.cpu_stats?.throttling_data?.throttled_time ?? 0;
        if (before && at > before.at) {
          const durationNs = (at - before.at) * 1e6;
          const used = (usage - before.usage) / durationNs;
          cores += used;
          const laneId = Labels?.["com.capybara.extension-sandbox.owner"];
          if (laneId)
            laneCpu.push({
              at,
              laneId,
              cores: used,
              throttledFraction: (throttled - before.throttled) / durationNs,
            });
        }
        previousCpu.set(Id, { at, usage, throttled });
      }
    }
    memory.push(bytes);
    cpu.push(cores);
  };

  const sampleHost = async () => {
    if (!opts.hostMetrics) return;
    const at = now();
    host.push({ at, points: await opts.hostMetrics.collect() });
  };

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      rss.push(process.memoryUsage().rss);
      await sampleHost();
      if (await connected) {
        const rows = await client.query<{ login: string; n: number }>(
          "SELECT usename AS login, count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 GROUP BY usename",
          [opts.database],
        );
        let total = 0;
        for (const { login, n } of rows.rows) {
          total += n;
          peakByLogin[login] = Math.max(peakByLogin[login] ?? 0, n);
        }
        backends.push(total);
      }
      if (opts.engineSocket) await sampleEngine(opts.engineSocket);
    } catch {
      // One failed sample leaves a gap; the next tick samples again.
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), interval);
  void tick();

  const mean = (values: number[]) =>
    values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
  const peak = (values: number[]) => values.reduce((max, value) => Math.max(max, value), 0);

  return {
    async stop() {
      clearInterval(timer);
      await sampleHost().catch(() => {});
      const cpuUsed = process.cpuUsage(cpuStart);
      const elapsed = Math.max(1, now() - wallStart);
      await client.end().catch(() => {});
      return {
        kernel: {
          cpuCores: (cpuUsed.user + cpuUsed.system) / 1000 / elapsed,
          rssPeakBytes: peak(rss),
          rssMeanBytes: mean(rss),
        },
        postgres: { peakBackends: peak(backends), meanBackends: mean(backends), peakByLogin },
        ...(opts.engineSocket && {
          sandboxes: {
            peakCount: peak(counts),
            meanCount: mean(counts),
            peakMemoryBytes: peak(memory),
            meanCpuCores: mean(cpu),
            peakCpuCores: peak(cpu),
          },
        }),
        host,
        laneCpu,
      };
    },
  };
}
