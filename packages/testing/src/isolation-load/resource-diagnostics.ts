import { readFile } from "node:fs/promises";
import type { ProcessPhase } from "./process-metrics.js";
import { summarize } from "./stats.js";

export type CpuPressure = { someUs: number | null; fullUs: number | null };
export type SchedulerWait = { started: string; waitNs: number };
export type ServiceWait = {
  backend: "service-probe" | "kernel" | "extension" | "other";
  state: string | null;
  type: string | null;
  event: string | null;
  backends: number;
};

export interface ResourceSnapshot {
  at: number;
  host: CpuPressure | null;
  scheduler: Record<string, SchedulerWait | null>;
  postgresWaits: ServiceWait[] | null;
}

export interface PressureSample {
  at: number;
  pressure: CpuPressure | null;
  worker: SchedulerWait | null;
  supervisor: SchedulerWait | null;
}

export function parseCpuPressure(text: string): CpuPressure | null {
  const total = (mode: "some" | "full") => {
    const line = text.split("\n").find((entry) => entry.startsWith(`${mode} `));
    const value = line?.match(/\btotal=(\d+)\b/)?.[1];
    return value === undefined ? null : Number(value);
  };
  const someUs = total("some");
  const fullUs = total("full");
  return someUs === null && fullUs === null ? null : { someUs, fullUs };
}

export function parseSchedulerWait(text: string): number | null {
  const fields = text.trim().split(/\s+/);
  const wait = fields[1];
  return wait !== undefined && /^\d+$/.test(wait) ? Number(wait) : null;
}

function delta(first: number | null | undefined, last: number | null | undefined): number | null {
  return first == null || last == null || last < first ? null : last - first;
}

export function pressureDelta(first: CpuPressure | null, last: CpuPressure | null): CpuPressure {
  return {
    someUs: delta(first?.someUs, last?.someUs),
    fullUs: delta(first?.fullUs, last?.fullUs),
  };
}

export function schedulerWaitDelta(
  first: SchedulerWait | null,
  last: SchedulerWait | null,
): number | null {
  if (!first || !last || first.started !== last.started) return null;
  return delta(first.waitNs, last.waitNs);
}

export async function readCpuPressure(path: string): Promise<CpuPressure | null> {
  if (process.platform !== "linux") return null;
  return readFile(path, "utf8").then(parseCpuPressure, () => null);
}

let schedulerStatsEnabled: Promise<boolean> | undefined;

export async function readSchedulerWait(pid: number): Promise<SchedulerWait | null> {
  if (process.platform !== "linux") return null;
  schedulerStatsEnabled ??= readFile("/proc/sys/kernel/sched_schedstats", "utf8").then(
    (value) => value.trim() === "1",
    () => false,
  );
  if (!(await schedulerStatsEnabled)) return null;
  try {
    const [stat, sched] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      readFile(`/proc/${pid}/schedstat`, "utf8"),
    ]);
    const started = stat
      .slice(stat.lastIndexOf(") ") + 2)
      .trim()
      .split(/\s+/)[19];
    const waitNs = parseSchedulerWait(sched);
    return started && waitNs !== null ? { started, waitNs } : null;
  } catch {
    return null;
  }
}

export async function readSandboxScheduler(pid: number) {
  const children = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch(() => "");
  const worker = Number(children.trim().split(/\s+/)[0]);
  const [supervisor, child] = await Promise.all([
    readSchedulerWait(pid),
    worker > 0 ? readSchedulerWait(worker) : null,
  ]);
  return { supervisor, worker: child };
}

function between<T extends { at: number }>(samples: T[], phase: ProcessPhase): T[] {
  return samples.filter(({ at }) => at >= phase.start && at <= phase.end);
}

function aggregate<T, V, R>(
  samples: T[],
  pick: (point: T) => V | null,
  compare: (first: V | null, last: V | null) => R,
) {
  const values = samples.map(pick).filter((value) => value !== null);
  return {
    samples: values.length,
    delta: compare(values[0] ?? null, values.length > 1 ? (values.at(-1) ?? null) : null),
  };
}

export interface ServiceProbe {
  phase: ProcessPhase["phase"];
  service: "redis" | "postgres";
  latencyMs: number | null;
}

export function summarizeServiceProbes(probes: ServiceProbe[][]) {
  return probes.map((rows, replica) => ({
    replica,
    phases: (["warmup", "steady-a", "steady-b"] as const).map((phase) => ({
      phase,
      services: (["redis", "postgres"] as const).map((service) => {
        const own = rows.filter((row) => row.phase === phase && row.service === service);
        return {
          service,
          ...summarize(own.flatMap(({ latencyMs }) => (latencyMs === null ? [] : [latencyMs]))),
          failed: own.filter(({ latencyMs }) => latencyMs === null).length,
        };
      }),
    })),
  }));
}

export function summarizeResources(
  samples: ResourceSnapshot[],
  lanes: (PressureSample & { laneId: string })[],
  phases: ProcessPhase[],
  labels: string[],
) {
  return phases.map((phase) => {
    const within = between(samples, phase);
    const activeLanes = new Map<string, PressureSample[]>();
    for (const sample of between(lanes, phase)) {
      const grouped = activeLanes.get(sample.laneId);
      if (grouped) grouped.push(sample);
      else activeLanes.set(sample.laneId, [sample]);
    }
    const groupWaits = new Map<string, ServiceWait>();
    for (const sample of within) {
      for (const row of sample.postgresWaits ?? []) {
        const key = JSON.stringify([row.backend, row.state, row.type, row.event]);
        const prior = groupWaits.get(key);
        groupWaits.set(key, { ...row, backends: row.backends + (prior?.backends ?? 0) });
      }
    }
    return {
      phase: phase.phase,
      host: aggregate(within, (row) => row.host, pressureDelta),
      scheduler: labels.map((label) => ({
        label,
        ...aggregate(within, (row) => row.scheduler[label] ?? null, schedulerWaitDelta),
      })),
      postgresWaits: {
        samples: within.filter((row) => row.postgresWaits !== null).length,
        events: [...groupWaits.values()].sort((a, b) => b.backends - a.backends),
      },
      lanes: [...activeLanes].map(([laneId, lane]) => ({
        laneId,
        pressure: aggregate(lane, (row) => row.pressure, pressureDelta),
        worker: aggregate(lane, (row) => row.worker, schedulerWaitDelta),
        supervisor: aggregate(lane, (row) => row.supervisor, schedulerWaitDelta),
      })),
    };
  });
}

export function renderResources(
  lines: string[],
  arm: {
    kind: string;
    resourceDiagnostics?: ReturnType<typeof summarizeResources>;
    serviceProbes?: ReturnType<typeof summarizeServiceProbes>;
  },
): void {
  if (!arm.resourceDiagnostics || !arm.serviceProbes) return;
  const milliseconds = (value: number | null, scale: number) =>
    value === null ? "n/a" : (value / scale).toFixed(2);
  lines.push("", `## ${arm.kind} shared resource diagnostics`, "");
  for (const phase of arm.resourceDiagnostics) {
    lines.push(
      "",
      `### ${phase.phase}`,
      "",
      "| Resource | CPU PSI some (ms) | CPU PSI full (ms) | Run-queue wait (ms) | Samples |",
      "| --- | ---: | ---: | ---: | ---: |",
      `| Host | ${milliseconds(phase.host.delta.someUs, 1e3)} | not applicable | n/a | ${phase.host.samples} |`,
    );
    for (const row of phase.scheduler) {
      lines.push(`| ${row.label} | n/a | n/a | ${milliseconds(row.delta, 1e6)} | ${row.samples} |`);
    }
    for (const row of phase.lanes) {
      const lane = row.laneId.slice(0, 8);
      lines.push(
        `| Lane ${lane} cgroup | ${milliseconds(row.pressure.delta.someUs, 1e3)} | ${milliseconds(row.pressure.delta.fullUs, 1e3)} | n/a | ${row.pressure.samples} |`,
        `| Lane ${lane} worker | n/a | n/a | ${milliseconds(row.worker.delta, 1e6)} | ${row.worker.samples} |`,
        `| Lane ${lane} supervisor | n/a | n/a | ${milliseconds(row.supervisor.delta, 1e6)} | ${row.supervisor.samples} |`,
      );
    }
    lines.push(
      "",
      `PostgreSQL wait events (${phase.postgresWaits.samples} snapshots, counts are backend observations)`,
      "",
      "| Backend category | State | Wait type | Wait event | Observations |",
      "| --- | --- | --- | --- | ---: |",
    );
    for (const row of phase.postgresWaits.events) {
      lines.push(
        `| ${row.backend} | ${row.state ?? "n/a"} | ${row.type ?? "n/a"} | ${row.event ?? "n/a"} | ${row.backends} |`,
      );
    }
  }
  lines.push(
    "",
    "| Replica | Phase | Client probe | Successes | Errors | p50 (ms) | p95 (ms) | p99 (ms) |",
    "| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const row of arm.serviceProbes) {
    for (const phase of row.phases) {
      for (const service of phase.services) {
        lines.push(
          `| ${row.replica} | ${phase.phase} | ${service.service} | ${service.count} | ${service.failed} | ${service.p50 ?? "n/a"} | ${service.p95 ?? "n/a"} | ${service.p99 ?? "n/a"} |`,
        );
      }
    }
  }
}
