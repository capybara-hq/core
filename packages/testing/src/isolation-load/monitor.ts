import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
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
  cfs?: {
    samples: {
      at: number;
      laneId: string;
      quota: string;
      usageUsec: number;
      nrPeriods: number;
      nrThrottled: number;
      throttledUsec: number;
    }[];
    errors: Record<string, string>;
    updated: string[];
  };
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
  connectorLanes?: ReadonlySet<string> | undefined;
  experimentalConnectorCpus?: 2 | undefined;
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
  const cfs: NonNullable<MonitorResult["cfs"]> = { samples: [], errors: {}, updated: [] };
  const cgroupPaths = new Map<string, string>();
  const updated = new Set<string>();
  const docker = promisify(execFile);

  const sampleCfs = async (socket: string, id: string, laneId: string) => {
    try {
      if (opts.experimentalConnectorCpus === 2 && !updated.has(id)) {
        await docker("docker", ["--host", `unix://${socket}`, "update", "--cpus", "2", id], {
          timeout: 3_000,
        });
        updated.add(id);
        cfs.updated.push(laneId);
      }
      let group = cgroupPaths.get(id);
      if (group === undefined) {
        const inspect = await engineGet(socket, `/containers/${id}/json`);
        if (inspect.status !== 200) throw new Error(`Container inspect answered ${inspect.status}`);
        const pid = (JSON.parse(inspect.body) as { State?: { Pid?: number } }).State?.Pid;
        if (!pid || !Number.isSafeInteger(pid)) throw new Error("No running container PID");
        const membership = await readFile(`/proc/${pid}/cgroup`, "utf8");
        const path = membership
          .split("\n")
          .find((line) => line.startsWith("0::/"))
          ?.slice(3);
        if (!path) throw new Error("No unified cgroup path");
        group = join("/sys/fs/cgroup", path);
        cgroupPaths.set(id, group);
      }
      const [cpu, quota] = await Promise.all([
        readFile(join(group, "cpu.stat"), "utf8"),
        readFile(join(group, "cpu.max"), "utf8"),
      ]);
      const fields = Object.fromEntries(
        cpu
          .trim()
          .split("\n")
          .map((line) => {
            const [key, raw] = line.trim().split(/\s+/);
            return [key, Number(raw)];
          }),
      );
      const { usage_usec, nr_periods, nr_throttled, throttled_usec } = fields;
      if (
        [usage_usec, nr_periods, nr_throttled, throttled_usec].some(
          (value) => !Number.isFinite(value),
        )
      ) {
        throw new Error("Incomplete cpu.stat");
      }
      cfs.samples.push({
        at: now(),
        laneId,
        quota: quota.trim(),
        usageUsec: usage_usec as number,
        nrPeriods: nr_periods as number,
        nrThrottled: nr_throttled as number,
        throttledUsec: throttled_usec as number,
      });
      delete cfs.errors[laneId];
    } catch (error) {
      cfs.errors[laneId] = error instanceof Error ? error.message : String(error);
    }
  };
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
      Names: string[];
    }[];
    counts.push(containers.length);
    let bytes = 0;
    let cores = 0;
    for (const { Id, Names } of containers) {
      // The owner label identifies the supervisor incarnation. The engine
      // container name carries the lane ID assigned by that supervisor.
      const laneId = Names?.find((name) => name.startsWith("/capybara-extension-"))?.slice(
        "/capybara-extension-".length,
      );
      if (laneId && opts.connectorLanes?.has(laneId)) await sampleCfs(socket, Id, laneId);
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
        cfs,
      };
    },
  };
}
