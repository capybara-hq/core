import { mkdir, writeFile } from "node:fs/promises";
import { arch, cpus, platform, totalmem } from "node:os";
import { join } from "node:path";
import { type CapacityConfig, resolveCapacity } from "@capybara-hq/kernel";
import { withRedis } from "../containers.js";
import { type Arm, type ArmKind, startArm } from "./arm.js";
import { classify, drive } from "./driver.js";
import { dockerUnavailable, type IsolationProfile, probeIsolationProfile } from "./environment.js";
import { installHostMetrics } from "./host-metrics.js";
import { type Infra, startInfra } from "./infra.js";
import { startMonitor } from "./monitor.js";
import { defineProfile, type IsolationLoadProfile } from "./profile.js";
import {
  type ArmReport,
  armReport,
  brokenReason,
  evaluateBudgets,
  type IsolationLoadReport,
  overheadOf,
  renderMarkdown,
} from "./report.js";
import { checkSiblingRevocation, type RevocationResult } from "./revocation.js";

export interface RunOptions {
  profile: IsolationLoadProfile;
  /** Directory for report.json, report.md, the per-arm samples and the kernel logs. */
  outDir: string;
  /** Overrides the profile's steady duration per arm (local smoke runs). */
  durationMs?: number;
  warmupMs?: number;
  coldBursts?: number;
  /** Runs only the in-process arm, for harness development on hosts without the isolation profile. */
  controlOnly?: boolean;
  seed?: number;
  /** `extensionHost.capacity` of the isolated arm (default: none, the `standard` preset). */
  capacity?: CapacityConfig;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Progress lines. */
  log?: (line: string) => void;
}

/**
 * Why the isolated arm does not run yet: split database mode refuses isolated extensions
 * (`isolated_auth`) and single mode gives them no dedicated login, until the isolated gate
 * authenticates to PostgreSQL for the child (extension login provisioning plan, task 3b).
 * Re-enable with task 3b: set this to `undefined` (and drop the workflow's allowance).
 */
export const ISOLATED_ARM_GATED: string | undefined =
  "the isolated arm is off until the isolated gate authenticates for the child (isolated_auth; re-enable with task 3b)";

export interface RunResult {
  report: IsolationLoadReport;
  /** Set when the harness itself failed to produce data: the CLI exits non-zero. */
  broken?: string;
}

/** The runner implemented here: one deployment of one org on one replica count, no scenarios. */
export function assertRunnable(profile: IsolationLoadProfile): void {
  const deployment = profile.deployments[0];
  if (
    profile.replicas.length !== 1 ||
    profile.deployments.length !== 1 ||
    deployment?.orgs.length !== 1 ||
    profile.burst !== undefined ||
    profile.scenarios.rollingUpgrade ||
    profile.scenarios.revisionCutover
  ) {
    throw new Error(
      `The ${profile.name} profile is not implemented (task 4.1e/4.3a): this runner drives one org on one replica count without a burst, rolling upgrade or revision cutover`,
    );
  }
}

const NOTES = [
  "Queue time, saturation (lanes by state, lane utilization), lane starts, cold waits and rejections by reason come from the isolated host's own §7 metrics (`capybara.isolation.*`, plan task 1.2c), read in process through an in-memory OpenTelemetry reader over the steady window and summed over the arm's replicas. Histogram percentiles are bucket upper bounds.",
  "Added overhead stays a harness measurement, because it compares the two arms: latency is timed around each tool handler invocation on the replica, and dispatch is issue to the fixture handler's first line, both stamped with the host's wall clock (the sandbox shares it), so it holds grant check, admission wait, lane start and transport.",
  "The capacity line names the isolated arm's `extensionHost.capacity`; with none set it is the `standard` preset, which equals the isolated host's limits before presets existed.",
  "Isolation is forced through test config only: the isolated arm declares the packed fixture archives in `extensions` without fixture trust and with `extensionHost.isolation` set; the control arm loads the same fixture sources in process. The capability catalog is untouched.",
  "Model providers and channels cannot run isolated on this base (their contracts have no codec yet), so those workloads are fixture tools with the same I/O shape: paced server-sent deltas from startFakeModelServer, and a card plus updates on startFakeChannelServer.",
  "Both arms receive the caller's effective config, as the tool pipeline passes it (none for these fixtures); neither resolves config in the adapter, so the config work is equal and cancels out of the added overhead.",
  "Cold-grant probes are bursts of concurrent connector calls right after fencing the replica's cached grants for the org (the catalog-hint path), spread over the steady window. Background calls on that replica during a fence are kept out of the warm figures.",
  "Kernel CPU and memory are the harness process: both replicas of the arm, the driver and the fake servers. The Engine guard runs as its own process and is not included.",
  "Misses are advisory (ruled 2026-12-04): the run fails only when the harness cannot produce data.",
];

function hostInfo(): IsolationLoadReport["host"] {
  return {
    platform: platform(),
    arch: arch(),
    node: process.version,
    cpus: cpus().length,
    memoryBytes: totalmem(),
  };
}

async function writeReport(outDir: string, report: IsolationLoadReport): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(outDir, "report.md"), renderMarkdown(report));
}

function skippedReport(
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
      budgets: profile.budgets,
      revocation: { status: "skipped", reason },
      skipReason: reason,
    }),
    notes: [],
  };
}

/**
 * Runs a profile: the in-process control arm, then (with the isolation profile) the isolated arm
 * on fresh replicas with the same schedule, then the report. Without Docker or, unless
 * `controlOnly`, without the isolation profile it returns a skipped report with the reason.
 */
export async function runIsolationLoad(options: RunOptions): Promise<RunResult> {
  const log = options.log ?? (() => {});
  const startedAt = new Date();
  assertRunnable(options.profile);
  const profile = defineProfile({
    ...options.profile,
    durationMs: options.durationMs ?? options.profile.durationMs,
    warmupMs: options.warmupMs ?? options.profile.warmupMs,
    load: {
      ...options.profile.load,
      cold: {
        ...options.profile.load.cold,
        bursts: options.coldBursts ?? options.profile.load.cold.bursts,
      },
    },
  });
  const org = profile.deployments[0]?.orgs[0];
  const replicas = profile.replicas[0];
  if (!org || replicas === undefined) throw new Error("The profile names no org or replica count");
  const seed = options.seed ?? 1;
  const capacity = options.capacity ?? {};

  let isolation: IsolationProfile | undefined;
  let isolationReason: string | undefined;
  if (options.controlOnly) {
    isolationReason = "control arm only (--control-only)";
  } else if (ISOLATED_ARM_GATED !== undefined) {
    // re-enable with task 3b
    isolationReason = ISOLATED_ARM_GATED;
  } else {
    const probe = await probeIsolationProfile(options.env, options.platform);
    if (!probe.ok) {
      const report = skippedReport(profile, startedAt, probe.reason);
      await writeReport(options.outDir, report);
      return { report };
    }
    isolation = probe.profile;
  }
  const docker = dockerUnavailable();
  if (docker) {
    const report = skippedReport(profile, startedAt, docker);
    await writeReport(options.outDir, report);
    return { report };
  }

  log(
    `Starting PostgreSQL, Valkey and the fake servers${isolation ? ", the guard and HAProxy" : ""}`,
  );
  // Before any kernel starts, so the isolated host's instruments land on the in-memory reader.
  const hostMetrics = installHostMetrics();
  const infra: Infra = await startInfra({ workDir: options.outDir, isolation });
  const arms: Partial<Record<ArmKind, ArmReport>> = {};
  let revocation: RevocationResult = {
    status: "skipped",
    reason: isolationReason ?? "the isolated arm did not run",
  };
  try {
    const runArm = async (kind: ArmKind) => {
      log(`Starting the ${kind} arm (${replicas} replicas)`);
      const arm: Arm = await startArm({
        kind,
        replicas,
        infra,
        workDir: options.outDir,
        capacity,
      });
      try {
        const monitor = startMonitor({
          adminUrl: infra.pgAdminUrl,
          database: arm.database,
          engineSocket: kind === "isolated" ? isolation?.engineSocket : undefined,
          hostMetrics: kind === "isolated" ? hostMetrics : undefined,
        });
        log(`Driving the ${kind} arm for ${(profile.warmupMs + profile.durationMs) / 1000} s`);
        const driven = await drive({
          arm,
          infra,
          profile,
          members: org.members,
          heavyPrincipals: org.heavyPrincipals,
          seed,
        });
        const measured = await monitor.stop();
        const samples = classify(driven);
        await writeFile(
          join(options.outDir, `samples-${kind}.jsonl`),
          samples.map((sample) => JSON.stringify(sample)).join("\n"),
        );
        arms[kind] = armReport(kind, replicas, driven, samples, measured);
        if (kind === "isolated") {
          log("Checking revocation on the sibling replica");
          const databaseUrl = new URL(infra.pgAdminUrl);
          databaseUrl.pathname = `/${arm.database}`;
          revocation = await checkSiblingRevocation({
            arm,
            databaseUrl: databaseUrl.toString(),
            deadlineMs: 3 * profile.budgets.revocationMs,
            probe: async (replica) => {
              await arm.call(
                replica,
                "connector",
                { url: infra.mcp.url, key: "revocation" },
                "revocation-probe",
              );
            },
          });
        }
        return driven.offered;
      } finally {
        await arm.close();
      }
    };

    const offered = await runArm("control");
    if (isolation) {
      await withRedis(infra.redisUrl, (redis) => redis.flushall());
      await runArm("isolated");
    }
    const overhead =
      arms.isolated && arms.control ? overheadOf(arms.isolated, arms.control) : undefined;
    const report: IsolationLoadReport = {
      harness: "isolation-load",
      version: 1,
      profile: profile.name,
      status: "completed",
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      host: hostInfo(),
      isolation: isolation
        ? { available: true, image: isolation.image }
        : { available: false, reason: isolationReason ?? "not configured" },
      load: {
        org: org.name,
        members: org.members,
        heavyPrincipals: org.heavyPrincipals,
        replicas,
        durationMs: profile.durationMs,
        warmupMs: profile.warmupMs,
        offered,
        model: profile.load.model,
        cold: profile.load.cold,
        seed,
      },
      capacity: { config: capacity, resolved: resolveCapacity(capacity) },
      arms,
      ...(overhead && { overhead }),
      revocation,
      budgets: evaluateBudgets({
        budgets: profile.budgets,
        isolated: arms.isolated,
        overhead,
        revocation,
        skipReason: isolationReason,
      }),
      notes: NOTES,
    };
    await writeReport(options.outDir, report);
    const broken = brokenReason(report);
    return { report, ...(broken !== undefined && { broken }) };
  } finally {
    await infra.stop();
  }
}
