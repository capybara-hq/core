import { request } from "node:http";
import pg from "pg";
import { now } from "./clock.js";
import type { InFlight } from "./driver.js";
import { engineGet } from "./environment.js";

/**
 * Resource and saturation sampling during one arm. Until the isolated host exports the §7 metrics
 * (task 1.2c), everything here is measured from outside the kernel: process CPU and memory, the
 * PostgreSQL backends of the arm's database, the sandbox containers on the dedicated Engine
 * (count, memory and CPU) and their launches from the Engine's event stream, and the harness's
 * own in-flight counts per replica and workload.
 */

/** A sandbox launch as the Engine saw it: container create to start. */
export interface Launch {
  startedAt: number;
  endedAt: number;
}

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
  launches: Launch[];
  /** In-flight samples per `replica:workload`. */
  inFlight: Record<string, number[]>;
}

const SANDBOX_FILTER = encodeURIComponent(
  JSON.stringify({ label: ["com.capybara.extension-sandbox=1"] }),
);

interface Stats {
  memory_stats?: { usage?: number };
  cpu_stats?: { cpu_usage?: { total_usage?: number } };
}

/** Follows the Engine's container events; pairs create and start by container id. */
function followLaunches(socket: string, launches: Launch[]): () => void {
  const created = new Map<string, number>();
  const filters = encodeURIComponent(
    JSON.stringify({
      type: ["container"],
      event: ["create", "start"],
      label: ["com.capybara.extension-sandbox=1"],
    }),
  );
  const req = request({ socketPath: socket, path: `/v1.44/events?filters=${filters}` }, (res) => {
    let buffered = "";
    res.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      let line = buffered.indexOf("\n");
      while (line >= 0) {
        const text = buffered.slice(0, line).trim();
        buffered = buffered.slice(line + 1);
        line = buffered.indexOf("\n");
        if (!text) continue;
        try {
          const event = JSON.parse(text) as { Action?: string; id?: string; timeNano?: number };
          if (!event.id || event.timeNano === undefined) continue;
          const at = event.timeNano / 1e6;
          if (event.Action === "create") created.set(event.id, at);
          else if (event.Action === "start") {
            const startedAt = created.get(event.id);
            created.delete(event.id);
            if (startedAt !== undefined) launches.push({ startedAt, endedAt: at });
          }
        } catch {
          // A partial or foreign line: the next one is independent.
        }
      }
    });
    res.on("error", () => {});
  });
  req.on("error", () => {});
  req.end();
  return () => req.destroy();
}

export function startMonitor(opts: {
  adminUrl: string;
  database: string;
  inFlight: InFlight;
  engineSocket?: string | undefined;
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
  const inFlight: Record<string, number[]> = {};
  const launches: Launch[] = [];
  const previousCpu = new Map<string, { at: number; usage: number }>();
  const client = new pg.Client({ connectionString: opts.adminUrl });
  const connected = client.connect().then(
    () => true,
    () => false,
  );
  const unfollow = opts.engineSocket ? followLaunches(opts.engineSocket, launches) : () => {};
  let busy = false;

  const sampleEngine = async (socket: string) => {
    const list = await engineGet(socket, `/containers/json?filters=${SANDBOX_FILTER}`);
    if (list.status !== 200) return;
    const containers = JSON.parse(list.body) as { Id: string }[];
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

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      rss.push(process.memoryUsage().rss);
      for (const [key, value] of opts.inFlight.snapshot()) {
        let series = inFlight[key];
        if (!series) {
          series = [];
          inFlight[key] = series;
        }
        series.push(value);
      }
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
      unfollow();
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
        launches,
        inFlight,
      };
    },
  };
}
