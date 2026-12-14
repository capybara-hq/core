import { freemem, totalmem } from "node:os";
import { busyPercent, cpuTicks } from "./cpu-diagnostics.js";
import { engineGet } from "./environment.js";
import type { Stats } from "./monitor.js";
import type { ArmReport } from "./report.js";

export interface ServiceContainers {
  postgres: string;
  valkey: string;
}

async function readService(id: string) {
  const socket = process.env.DOCKER_HOST?.replace(/^unix:\/\//, "");
  if (!socket || !/^[0-9a-f]{64}$/.test(id)) throw new Error("Missing scale service");
  const reply = await engineGet(socket, `/containers/${id}/stats?stream=false&one-shot=true`);
  if (reply.status !== 200) throw new Error("Missing service stats");
  const stats = JSON.parse(reply.body) as Stats;
  const cpuNs = stats.cpu_stats?.cpu_usage?.total_usage;
  const memoryBytes = stats.memory_stats?.usage;
  if (cpuNs === undefined || memoryBytes === undefined) throw new Error("Incomplete service stats");
  return { cpuNs, memoryBytes };
}

export function armUsage(arm: ArmReport) {
  return {
    kernel: arm.resources.kernel,
    processes: arm.processes
      ?.filter((p) => p.role !== "replica")
      .map(({ role, phases }) => ({
        role,
        phases: phases.map(({ phase, cpuCores, rssPeakBytes }) => ({
          phase,
          cpuCores,
          rssPeakBytes,
        })),
      })),
  };
}

// The controller receives only measurements. Container IDs stay on the service host.
export async function sampleStep<T>(
  containers: ServiceContainers | undefined,
  run: () => Promise<T>,
  read = readService,
) {
  const start = performance.now();
  let previous = cpuTicks();
  const sample = async () => {
    const elapsedMs = performance.now() - start;
    const current = cpuTicks();
    const host = {
      elapsedMs,
      busyPercent: busyPercent(previous, current),
      nonFreeBytes: totalmem() - freemem(),
    };
    previous = current;
    if (!containers) return host;
    const [postgres, valkey] = await Promise.all([
      read(containers.postgres),
      read(containers.valkey),
    ]);
    return { ...host, postgres, valkey };
  };
  const samples = [await sample()];
  let pending: Promise<void> | undefined;
  let unavailable = 0;
  const timer = setInterval(() => {
    if (!pending)
      pending = sample()
        .then(
          (row) => {
            samples.push(row);
          },
          () => {
            unavailable++;
          },
        )
        .finally(() => {
          pending = undefined;
        });
  }, 10000);
  let value: T;
  try {
    value = await run();
  } finally {
    clearInterval(timer);
    await pending;
  }
  samples.push(await sample());
  return { value, samples, unavailable };
}
