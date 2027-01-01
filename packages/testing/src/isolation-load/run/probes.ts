import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { arch, cpus, platform, totalmem } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { engineGet } from "../../isolation/engine.js";
import type { Arm } from "../arm.js";
import { cgroupPlacementProblem, readCgroupPlacement } from "../cgroup-placement.js";
import { referenceDaemonsProblem, referenceHostProblem } from "../environment.js";
import type { LeakMetrics } from "../expectation.js";
import { type Infra, upstreamUrls } from "../infra.js";
import type { IsolationLoadProfile } from "../profile.js";
import { evaluateBudgets, type IsolationLoadReport, renderMarkdown } from "../report.js";
import { readCpuPressure } from "../resource-diagnostics.js";
import { checkSiblingRevocation, type RevocationResult } from "../revocation.js";

export interface PressureReading {
  at: number;
  totalUs: number;
}

export const NOTES = [
  "Queue time, saturation (lanes by state, lane utilization), lane starts, cold waits and rejections by reason come from the isolated host's own §7 metrics (`capybara.isolation.*`, plan task 1.2c), read in each replica through an in-memory OpenTelemetry reader over the steady window and summed over the arm. Histogram percentiles are bucket upper bounds.",
  "Added overhead stays a harness measurement, because it compares the two arms: latency is monotonic time from the replica accepting the request to the registered handler settling. The driver timestamps IPC send and receive for phase/fence classification and round-trip diagnostics. Dispatch uses the fixture entry stamp on the same host. First delta uses replica acceptance and consumer delivery on the replica clock. Kernel admission and transport are measured from replica acceptance, outside driver IPC.",
  "Inbound queue + IPC takes the p95 of driver round trip minus replica latency for paired successful warm member connector calls. It includes queues outside the replica handler and IPC in both directions.",
  "Both arms use the reported capacity. The harness selects standard lanes explicitly unless overridden to keep the original standard-lane comparison reproducible.",
  "Isolation is forced through test config only: the isolated arm declares the packed fixture archives in `extensions` without fixture trust and with `extensionHost.isolation` set; the control arm loads the same fixture sources in process. The capability catalog is untouched.",
  "Both model arms resolve isolation-load-model through ProviderRegistry and prepareModelStream. The replica checks placement and counts logical deltas through verified EOF. Both channel arms use channel@1 connect/onEvent, send and update. Channel dispatch includes fake-platform injection through callback entry. Delivery ends after the last edit. Only the connector uses a tool.",
  "Both model arms read the same paced SSE endpoint through ctx.net. The isolated model archive is bound to the reviewed revision by SHA-512.",
  "Cold-grant probes are bursts of concurrent connector calls right after fencing the replica's cached grants for the org (the catalog-hint path), spread over the steady window. Background calls on that replica during a fence are kept out of the warm figures.",
  "Each Node process measures its own CPU and event-loop delay at its local phase boundaries. Kernel resources summarize the replica processes. Driver, shared fake upstream, guard, and isolated sandboxes are outside that kernel total. Replica RSS peak is the sum of individual peaks.",
  "Misses are advisory (ruled 2026-12-04): the run fails only when the harness cannot produce data.",
];

const SANDBOX_FILTER = encodeURIComponent(
  JSON.stringify({ label: ["com.capybara.extension-sandbox=1"] }),
);

export const NOT_MEASURED: LeakMetrics = {
  kernelHeapAfterGcBytes: null,
  kernelHandles: null,
  lanes: null,
  pgBackends: null,
};

export function sourceRevision(): { checkout: string | null; mainBase: string | null } {
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return null;
    }
  };
  return {
    checkout: git("rev-parse", "HEAD"),
    mainBase: git("merge-base", "HEAD", "refs/remotes/origin/main"),
  };
}

export function hostInfo(): IsolationLoadReport["host"] {
  return {
    platform: platform(),
    arch: arch(),
    node: process.version,
    cpus: cpus().length,
    memoryBytes: totalmem(),
  };
}

export async function writeReport(outDir: string, report: IsolationLoadReport): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(outDir, "report.md"), renderMarkdown(report));
}

export function skippedReport(
  profile: IsolationLoadProfile,
  startedAt: Date,
  reason: string,
): IsolationLoadReport {
  return {
    harness: "isolation-load",
    version: 1,
    profile: profile.name,
    status: "skipped",
    skipReason: reason,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    host: hostInfo(),
    isolation: { available: false, reason },
    arms: {},
    revocation: { status: "skipped", reason },
    budgets: evaluateBudgets({
      profile: profile.name,
      tokensPerSecond: profile.load.model.tokensPerSecond,
      budgets: profile.budgets,
      revocation: { status: "skipped", reason },
      skipReason: reason,
    }),
    notes: [],
  };
}

/** Running sandbox containers on the isolation Engine; null when the Engine cannot be read. */
export async function countLanes(engineSocket: string): Promise<number | null> {
  return engineGet(engineSocket, `/containers/json?filters=${SANDBOX_FILTER}`).then(
    (answer) => (answer.status === 200 ? (JSON.parse(answer.body) as unknown[]).length : null),
    () => null,
  );
}

/**
 * The leak check's resources (#1519): the lanes and PostgreSQL backends, and every replica's heap
 * after a full GC and open handles, summed. The forced GC may run only before measurement starts
 * (#1519 ruling): a window that opens while another is measured passes `kernel`, the reading
 * taken before the first window, instead of forcing another.
 */
export async function leakMetrics(
  arm: Arm,
  engineSocket: string,
  adminUrl: string,
  kernel?: Pick<LeakMetrics, "kernelHeapAfterGcBytes" | "kernelHandles">,
): Promise<LeakMetrics> {
  const lanes = await countLanes(engineSocket);
  const resources = kernel ? null : await arm.kernelResources().catch(() => null);
  const client = new pg.Client({ connectionString: adminUrl });
  let pgBackends: number | null = null;
  try {
    await client.connect();
    const result = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1",
      [arm.database],
    );
    pgBackends = result.rows[0]?.n ?? null;
  } catch {
    pgBackends = null;
  } finally {
    await client.end().catch(() => {});
  }
  return {
    ...NOT_MEASURED,
    kernelHeapAfterGcBytes: kernel
      ? kernel.kernelHeapAfterGcBytes
      : (resources?.heapAfterGcBytes ?? null),
    kernelHandles: kernel ? kernel.kernelHandles : (resources?.handles ?? null),
    lanes,
    pgBackends,
  };
}

export async function readPressure(): Promise<PressureReading | null> {
  const pressure = await readCpuPressure("/proc/pressure/cpu");
  return pressure?.someUs == null ? null : { at: Date.now(), totalUs: pressure.someUs };
}

/** Refuses a reference-host run on a host that is not set up as one. */
export async function assertReferenceHost(
  env: NodeJS.ProcessEnv,
  engineSocket: string | undefined,
  prodEnv?: Record<string, string>,
): Promise<void> {
  const problem = await referenceHostProblem(env, engineSocket, prodEnv);
  if (problem) throw new Error(`Refusing to run on a reference host: ${problem}`);
  const daemons = await referenceDaemonsProblem(env, engineSocket);
  if (daemons) throw new Error(`Refusing to run on a reference host: ${daemons}`);
  // The kernel under test runs in the production slice layout (#1519).
  const placement = cgroupPlacementProblem(await readCgroupPlacement());
  if (placement) throw new Error(`Refusing to run on a reference host: ${placement}`);
  // The start-slot helpers fall back to a shared Redis only without this.
  process.env.CAPYBARA_TEST_NO_SHARED = "1";
}

export async function probeRevocation(
  arm: Arm,
  infra: Infra,
  deadlineMs: number,
): Promise<RevocationResult> {
  const databaseUrl = new URL(infra.pgAdminUrl);
  databaseUrl.pathname = `/${arm.database}`;
  return checkSiblingRevocation({
    arm,
    databaseUrl: databaseUrl.toString(),
    deadlineMs,
    probe: async (replica) => {
      const result = await arm.call(
        replica,
        "connector",
        { url: upstreamUrls(infra, arm.kind).mcp, key: "revocation" },
        "revocation-probe",
      );
      if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
    },
  });
}
