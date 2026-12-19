import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Sample } from "./driver.js";
import { checkout, closeAgents, measureTogether, startAgents } from "./scale.js";
import { aliases } from "./scale-agent.js";
import { rejectExternalServices } from "./scale-services.js";
import type { Measurement } from "./scale-worker.js";
import { type Summary, summarize } from "./stats.js";

/**
 * The 4.3b reference round (#1519, maintainer ruling 2026-12-19: it need not be this rigorous; a
 * rough reference value, no errors and basically smooth use are enough). Two hosts, one replica
 * each, N members per replica: the normal load for 10 min, then double it for 10 min and back to
 * N for 10 min on the same stack. No gate and no admission: the round reports what it measured
 * (errors, refusals, hangs, latency per phase and per minute, CPU and memory) for the coordinator
 * to read. Fairness is left out by the coordinator's ruling.
 */
export const SCALE_REFERENCE = {
  members: 500,
  normalMs: 10 * 60_000,
  overloadMs: 10 * 60_000,
  recoveryMs: 10 * 60_000,
} as const;

/** What one phase of one arm did, from the raw driver samples. */
export interface PhaseSummary {
  /** Every call the driver issued in the phase (member and heavy, every workload). */
  attempts: number;
  ok: number;
  /** Failed calls by reason (`overloaded`, `refused`, `deadline`, ...). */
  failed: Record<string, number>;
  /** Calls that hit the driver's deadline or were aborted outside a grant fence. */
  hung: number;
  /** `overloaded` refusals and how long the caller waited for them (issue to answer). */
  refusals: { count: number; endToEnd: Summary };
  /** Successful warm member connector calls: replica acceptance to handler reply. */
  connector: Summary;
  /** The same calls from the caller's side (issue to answer). */
  connectorEndToEnd: Summary;
  /** Successful warm model streams: replica acceptance to the first delta. */
  modelFirstDelta: Summary;
  /** Warm member connector latency by minute of the phase. */
  minutes: (Summary & { minute: number })[];
}

const MINUTE = 60_000;

export function summarizePhase(samples: readonly Sample[]): PhaseSummary {
  const failed: Record<string, number> = {};
  let hung = 0;
  const refusals: number[] = [];
  for (const s of samples) {
    if (s.ok) continue;
    const reason = s.reason ?? "error";
    failed[reason] = (failed[reason] ?? 0) + 1;
    if (reason === "deadline" || (reason === "aborted" && s.kind !== "fenced")) hung++;
    if (reason === "overloaded") refusals.push(s.endedAt - s.issuedAt);
  }
  const warm = samples.filter(
    (s) => s.ok && s.kind === "warm" && s.principal === "member" && s.workload === "connector",
  );
  const start = Math.min(...samples.map((s) => s.issuedAt));
  const byMinute = new Map<number, number[]>();
  for (const s of warm) {
    const minute = Math.floor((s.issuedAt - start) / MINUTE);
    byMinute.set(minute, [...(byMinute.get(minute) ?? []), s.latencyMs]);
  }
  return {
    attempts: samples.length,
    ok: samples.filter((s) => s.ok).length,
    failed,
    hung,
    refusals: { count: refusals.length, endToEnd: summarize(refusals) },
    connector: summarize(warm.map((s) => s.latencyMs)),
    connectorEndToEnd: summarize(warm.map((s) => s.endedAt - s.issuedAt)),
    modelFirstDelta: summarize(
      samples
        .filter((s) => s.ok && s.kind === "warm" && s.workload === "model")
        .map((s) => s.firstDeltaMs ?? Number.NaN),
    ),
    minutes: [...byMinute.entries()]
      .sort(([a], [b]) => a - b)
      .map(([minute, values]) => ({ minute, ...summarize(values) })),
  };
}

/** The measured phases of one arm: `steady-a` and `steady-b` (warm-up and traced calls left out). */
export function summarizePhases(samples: readonly Sample[]) {
  const of = (phase: Sample["phase"]) =>
    summarizePhase(samples.filter((s) => s.phase === phase && !s.traced));
  return { "steady-a": of("steady-a"), "steady-b": of("steady-b") };
}
export type ArmPhases = ReturnType<typeof summarizePhases>;

const ms = (value: number | null) => (value === null ? "n/a" : `${value.toFixed(1)} ms`);
const reasons = (failed: Record<string, number>) =>
  Object.entries(failed)
    .sort(([, a], [, b]) => b - a)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(", ") || "none";
const gib = (bytes: number | null | undefined) =>
  typeof bytes === "number" ? `${(bytes / 2 ** 30).toFixed(2)} GiB` : "n/a";

interface Step {
  label: string;
  members: string;
  rows: Measurement[];
}

function phaseRows(step: Step, names: Record<"steady-a" | "steady-b", string>) {
  const lines: string[] = [];
  for (const [host, row] of step.rows.entries())
    for (const arm of ["isolated", "control"] as const) {
      const phases = row.phases?.[arm];
      if (!phases) continue;
      for (const phase of ["steady-a", "steady-b"] as const) {
        const p = phases[phase];
        if (p.attempts === 0) continue;
        lines.push(
          `| ${host + 1} | ${arm} | ${names[phase]} | ${p.attempts} | ${reasons(p.failed)} | ${p.refusals.count} (p99 ${ms(p.refusals.endToEnd.p99)}) | ${p.hung} | ${ms(p.connector.p50)} / ${ms(p.connector.p95)} / ${ms(p.connector.p99)} | ${ms(p.connectorEndToEnd.p99)} | ${ms(p.modelFirstDelta.p95)} |`,
        );
      }
    }
  return lines;
}

/** Host CPU and memory, kernel CPU and RSS, both arms (the kernel figures cover the whole arm). */
function resourceRows(step: Step) {
  return step.rows.map((row, host) => {
    const busy = row.hostResources.samples
      .map((s) => s.busyPercent)
      .filter((v): v is number => v !== null);
    const memory = row.hostResources.samples.map((s) => s.nonFreeBytes);
    const kernel = (arm: "control" | "isolated") => {
      const k = row.usage[arm].kernel;
      return `${k.cpuCores.toFixed(2)} cores, RSS peak ${gib(k.rssPeakBytes)}`;
    };
    return `| ${host + 1} | ${step.label} | ${Math.max(...busy).toFixed(0)}% | ${gib(Math.max(...memory))} | ${kernel("isolated")} | ${kernel("control")} |`;
  });
}

export function renderReference(report: {
  revision: string;
  hosts: number;
  normal: Measurement[];
  overload: Measurement[];
}) {
  const n = SCALE_REFERENCE.members;
  const steps: Step[] = [
    { label: "normal", members: `${n}`, rows: report.normal },
    { label: "overload → recovery", members: `${2 * n} → ${n}`, rows: report.overload },
  ];
  const lines = [
    "# 4.3b reference round",
    "",
    `Revision ${report.revision}, ${report.hosts} hosts with one replica each, ${n} members per replica as N. Maintainer ruling 2026-12-19: a reference value, not a gate. The round is read as "no errors, basically smooth, does not collapse at 2x".`,
    "",
    "Latency is the warm member connector call from replica acceptance to the handler's reply, p50 / p95 / p99. End-to-end is the same call from the driver's side, issue to answer. A hung call hit the driver's deadline, or was aborted outside a grant fence.",
    "",
    "## Calls and latency by phase",
    "",
    "| Host | Arm | Phase | Calls | Failed (by reason) | Overloaded refusals | Hung | Connector p50 / p95 / p99 | End-to-end p99 | Model first delta p95 |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...phaseRows(steps[0] as Step, { "steady-a": `N=${n}`, "steady-b": `N burst` }),
    ...phaseRows(steps[1] as Step, { "steady-a": `2N=${2 * n}`, "steady-b": `back to N=${n}` }),
    "",
    "## Recovery after 2N (isolated, warm connector p95 / p99 by minute)",
    "",
    "| Host | Phase | Minute | Calls | p95 | p99 |",
    "|---|---|---|---|---|---|",
  ];
  for (const [host, row] of report.overload.entries())
    for (const phase of ["steady-a", "steady-b"] as const)
      for (const m of row.phases?.isolated[phase].minutes ?? [])
        lines.push(
          `| ${host + 1} | ${phase === "steady-a" ? "2N" : "N"} | ${m.minute + 1} | ${m.count} | ${ms(m.p95)} | ${ms(m.p99)} |`,
        );
  lines.push(
    "",
    "## CPU and memory",
    "",
    "| Host | Step | Host CPU peak | Host memory peak (non-free) | Isolated kernel | Control kernel |",
    "|---|---|---|---|---|---|",
    ...steps.flatMap(resourceRows),
    "",
  );
  return lines.join("\n");
}

/** The controller: two hosts, normal, then overload and recovery. */
export async function runScaleReference(out: string) {
  rejectExternalServices(process.env);
  const targets = aliases(process.env.CAPYBARA_SCALE_AGENTS ?? "");
  if (targets.length !== 2) throw new Error("The reference round runs on two hosts");
  const revision = checkout();
  const { peers } = await startAgents(targets, revision);
  await mkdir(out, { recursive: true });
  const n = SCALE_REFERENCE.members;
  const report: Parameters<typeof renderReference>[0] = {
    revision,
    hosts: targets.length,
    normal: [],
    overload: [],
  };
  const save = async () => {
    await writeFile(join(out, "scale-reference.json"), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(join(out, "scale-reference.md"), renderReference(report));
  };
  let step = "normal";
  try {
    report.normal = await measureTogether(peers, { task: "normal", members: n });
    await save();
    step = "overload";
    report.overload = await measureTogether(peers, { task: "overload", members: 2 * n });
    await save();
    console.log(`Reference round written to ${join(out, "scale-reference.md")}`);
  } catch (error) {
    // The step's failure is the cause: a cleanup failure after it must not replace it. The agents'
    // own error text stays on their hosts (journal and failed-steps), never relayed here.
    await save().catch(() => {});
    await closeAgents(peers).catch(() => {});
    throw new Error(
      `Scale reference step ${step} failed: ${error instanceof Error ? error.message : "unknown error"}; the agent journals and failed-steps on the hosts hold the cause`,
    );
  }
  await save();
  await closeAgents(peers);
}
