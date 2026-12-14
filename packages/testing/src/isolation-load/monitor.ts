import pg from "pg";
import { now } from "./clock.js";
import { engineGet } from "./environment.js";
import type { HostSnapshot, MetricPoint } from "./host-metrics.js";
import { createLaneCpuSampler, type LaneCpuSample } from "./lane-cpu.js";
import {
  type ResourceSnapshot,
  readCpuPressure,
  readSchedulerWait,
  type ServiceWait,
} from "./resource-diagnostics.js";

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
  laneCpu?: LaneCpuSample[];
  diagnostics?: ResourceSnapshot[];
}

const SANDBOX_FILTER = encodeURIComponent(
  JSON.stringify({ label: ["com.capybara.extension-sandbox=1"] }),
);

export interface Stats {
  memory_stats?: { usage?: number };
  cpu_stats?: { cpu_usage?: { total_usage?: number } };
}

export function startMonitor(opts: {
  adminUrl: string;
  database: string;
  engineSocket?: string | undefined;
  /** Reads the isolated host's metrics (absent: none are sampled). */
  hostMetrics?: { collect(): Promise<MetricPoint[]> } | undefined;
  intervalMs?: number;
  diagnosticPids?: Record<string, number> | undefined;
}): { stop(kernel: MonitorResult["kernel"]): Promise<MonitorResult> } {
  const interval = opts.intervalMs ?? 1_000;
  const backends: number[] = [];
  const peakByLogin: Record<string, number> = {};
  const counts: number[] = [];
  const memory: number[] = [];
  const cpu: number[] = [];
  const host: HostSnapshot[] = [];
  const laneCpu: LaneCpuSample[] = [];
  const diagnostics: ResourceSnapshot[] = [];
  const sampleLaneCpu = opts.engineSocket
    ? createLaneCpuSampler(opts.engineSocket, opts.diagnosticPids !== undefined)
    : undefined;
  const previousCpu = new Map<string, { at: number; usage: number }>();
  const client = new pg.Client({
    connectionString: opts.adminUrl,
    connectionTimeoutMillis: 5_000,
    query_timeout: 5_000,
  });
  const connected = client.connect().then(
    () => true,
    () => false,
  );
  let sampling: Promise<void> | undefined;

  const sampleEngine = async (socket: string) => {
    const list = await engineGet(socket, `/containers/json?filters=${SANDBOX_FILTER}`);
    if (list.status !== 200) return;
    const containers = JSON.parse(list.body) as { Id: string; Names?: string[] }[];
    if (sampleLaneCpu) {
      for (const sample of await Promise.all(containers.map(sampleLaneCpu))) {
        if (sample) laneCpu.push(sample);
      }
    }
    counts.push(containers.length);
    let bytes = 0;
    let cores = 0;
    for (const { Id } of containers) {
      const stats = await engineGet(socket, `/containers/${Id}/stats?stream=false&one-shot=true`);
      if (stats.status !== 200) continue;
      const parsed = JSON.parse(stats.body) as Stats;
      bytes += parsed.memory_stats?.usage ?? 0;
      const usage = parsed.cpu_stats?.cpu_usage?.total_usage;
      const at = now();
      const before = previousCpu.get(Id);
      if (usage !== undefined) {
        if (before && at > before.at) cores += (usage - before.usage) / 1e6 / (at - before.at);
        previousCpu.set(Id, { at, usage });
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

  const sampleResources = async (pids: Record<string, number>) => {
    const at = now();
    const [pressure, scheduler, waits] = await Promise.all([
      readCpuPressure("/proc/pressure/cpu"),
      Promise.all(
        Object.entries(pids).map(
          async ([label, pid]) => [label, await readSchedulerWait(pid)] as const,
        ),
      ),
      connected.then((ok) =>
        ok
          ? client
              .query<ServiceWait>(
                `SELECT CASE
                      WHEN application_name = 'isolation-load-probe' THEN 'service-probe'
                      WHEN usename = 'capybara_runtime' THEN 'kernel'
                      WHEN starts_with(usename::text, 'cap_ext_') THEN 'extension'
                      ELSE 'other'
                    END AS backend,
                    state, wait_event_type AS type, wait_event AS event, count(*)::int AS backends
               FROM pg_stat_activity
              WHERE datname = $1 AND pid <> pg_backend_pid()
              GROUP BY 1, state, wait_event_type, wait_event`,
                [opts.database],
              )
              .then(
                (result) => result.rows,
                () => null,
              )
          : null,
      ),
    ]);
    diagnostics.push({
      at,
      host: pressure && { someUs: pressure.someUs, fullUs: null },
      scheduler: Object.fromEntries(scheduler),
      postgresWaits: waits,
    });
  };

  const tick = async () => {
    try {
      await sampleHost();
      if (opts.diagnosticPids) await sampleResources(opts.diagnosticPids);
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
    }
  };
  const sample = () => {
    sampling ??= tick().finally(() => {
      sampling = undefined;
    });
  };
  const timer = setInterval(sample, interval);
  sample();

  const mean = (values: number[]) =>
    values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
  const peak = (values: number[]) => values.reduce((max, value) => Math.max(max, value), 0);

  return {
    async stop(kernel) {
      clearInterval(timer);
      await sampling;
      await client.end().catch(() => {});
      return {
        kernel,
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
        ...(opts.diagnosticPids && { diagnostics }),
        ...(laneCpu.length > 0 && { laneCpu }),
      };
    },
  };
}
