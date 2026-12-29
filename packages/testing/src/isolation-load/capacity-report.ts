import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CapacityReport, MixResult } from "./capacity.js";
import { renderChannelStart } from "./channel-windows.js";
import { expectationRulesHash } from "./expectation.js";
import { LATENCY_ROWS } from "./expectation-run.js";
import { renderPreflight } from "./kernel-trace.js";

const GIB = 1024 ** 3;

const fixed = (value: number | null | undefined, digits = 1) =>
  value === null || value === undefined ? "n/a" : value.toFixed(digits);
const percent = (value: number | null | undefined) =>
  value === null || value === undefined ? "n/a" : `${(value * 100).toFixed(1)}%`;
const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;

function formatStopNote(stop: MixResult["stop"]): string {
  if (stop === "saturated") {
    return " **The host saturated first:** a step was `invalid: host saturated`, so the sustainable load is the last valid passing step.";
  }
  if (stop === "lane-stop") {
    return " **A lane stop held the ramp:** a step was `invalid: lane stop over grace` twice in a row (an idle reap took the grace or longer), so the sustainable load is the last valid passing step.";
  }
  return "";
}

function formatMemoryPlanStatus(withinPlan: boolean | null): string {
  if (withinPlan === null) return "n/a";
  return withinPlan ? "within 20%" : "**outside 20%: update §4**";
}

function renderMixSustainable(lines: string[], s: NonNullable<MixResult["sustainable"]>): void {
  const measured = s.measuredRating
    ? `${s.measuredRating.steady} steady, ${s.measuredRating.burst} burst; rating **${s.measuredRating.rating}**${s.measuredRating.rating < s.rating.rating * 0.9 ? " (below the offered rating: the offered load was not sustained)" : ""}`
    : "n/a";
  lines.push(
    "",
    `### Sustainable load: ${s.lowerBound ? `≥ ${s.members} members (lower bound: the ramp reached its step cap without a miss)` : `${s.members} members`}`,
    "",
    "| Quantity | Steady | Burst |",
    "| --- | ---: | ---: |",
    `| Concurrent isolated calls (streams + unary in flight) | ${fixed(s.concurrentCalls.steady)} | ${fixed(s.concurrentCalls.burst)} |`,
    `| Concurrent streams | ${s.streams.steady} | ${s.streams.burst} |`,
    `| Connector invocations/s (measured) | ${fixed(s.invocationsPerSecond.steady)} | ${fixed(s.invocationsPerSecond.burst)} |`,
    `| Broker callbacks/s | ${fixed(s.callbacksPerSecond.steady)} | ${fixed(s.callbacksPerSecond.burst)} |`,
    "",
    `- Members under §1, from the offered runs: ${s.rating.steady} by the 2% steady load, ${s.rating.burst} by the 3% burst; rating **${s.rating.rating}**.`,
    `- From the measured concurrent runs (streams in flight ÷ streams per run): ${measured}.`,
    `- Lanes: peak ${fixed(s.lanes.peak, 0)}, mean ${fixed(s.lanes.mean)}.`,
    `- Memory: ${fixed(s.memory.perLaneMiB, 0)} MiB per lane (§4: 80–300 MiB, ${formatMemoryPlanStatus(s.memory.withinPlan)}), ${fixed(s.memory.nodeMiB, 0)} MiB for the node (kernel RSS peak plus sandboxes).`,
    `- Kernel CPU: ${fixed(s.kernelCpuCores, 2)} cores. PostgreSQL backends peak: ${s.postgresBackendsPeak}.`,
  );
}

function renderMixDetails(lines: string[], mix: MixResult): void {
  const f = mix.fairness;
  if (f) {
    lines.push(
      "",
      `### Fairness at ${f.members} members${f.atSustainable ? "" : " (no step was sustainable: the ramp's first step)"}`,
      "",
      `Members' connector p95 rise with one heavy principal: isolated ${percent(f.memberRise)}, in-process control ${percent(f.controlRise)}.${f.overBudget ? " **Above 20%: a fix task before phase 3.**" : ""}`,
      "",
      // The heavy demand and the control's validity, as the 2026-12-18 ruling judges them (#1519).
      `Heavy principal: ${f.heavyRate === null ? "closed loop (diagnostic only)" : `fixed demand of ${f.heavyRate} calls/s`}.${f.controlRise !== null && f.controlRise > 0.2 ? " **The control rose over 20%: the comparison is invalid.**" : ""}`,
    );
  }
  const o = mix.observations;
  if (o) {
    lines.push(
      "",
      "### Observations for 2.2g–2.2i (record only)",
      "",
      `1. Heavy principal's throughput (successful calls in the heavy phase): ${o.heavyCalls.capOn} with the adaptive cap, ${o.heavyCalls.capOff ?? "n/a"} with it off (${percent(o.heavyCalls.change)}).`,
      `2. Adaptive cap: loop targets ${o.loopTargets.adaptiveCap}% (cap) and ${o.loopTargets.callbacks}% (callbacks); constants ×${o.constants.decrease}, +${o.constants.increase}, floor ${o.constants.floor}. The cap held in ${percent(o.inFlight.cappedShare)} of ${o.inFlight.windows} windows; principal deferrals ${o.principalDeferrals ?? "n/a"}, of which adaptive ${o.adaptiveDeferrals ?? "n/a"}. Heavy in-flight per window: ${
        Object.entries(o.inFlight.distribution)
          .map(([count, windows]) => `${count}: ${windows}`)
          .join(", ") || "n/a"
      }.`,
      `3. Oscillation (review L2): ${fixed(o.inFlight.swingsPerMinute)} swings per minute between capped and uncapped windows. A high rate argues for judging dominance on demand (reserved plus queued calls).`,
      `4. Preflight (the parked join-pending-grant patch): ${o.callbacksPerCall === null ? "" : `${fixed(o.callbacksPerCall)} callbacks per call. `}Cold and fenced outcomes and the share of preflight time in the grant check are in the table below.`,
    );
    if (o.preflight) renderPreflight(lines, o.preflight);
  }
}

function renderMix(lines: string[], mix: MixResult): void {
  lines.push(
    "",
    `## Mix: ${mix.mix}`,
    "",
    `Run time: ${minutes(mix.durationMs)}. Ramp stopped at: ${mix.stop}.${formatStopNote(mix.stop)}`,
  );
  lines.push(
    "",
    "| Step | Members | Streams (steady / burst) | Invocations/s offered (steady / burst) | Inbound/s offered (steady / burst) | Result | Misses | Step time |",
    "| ---: | ---: | ---: | ---: | ---: | --- | --- | ---: |",
  );
  mix.steps.forEach((step, index) => {
    const { steady, burst } = step.offered;
    lines.push(
      `| ${index + 1} | ${step.members} | ${steady.modelStreams} / ${burst.modelStreams} | ${fixed(steady.toolInvocationsPerSecond)} / ${fixed(burst.toolInvocationsPerSecond)} | ${fixed(steady.inboundEventsPerSecond)} / ${fixed(burst.inboundEventsPerSecond)} | ${step.pass ? "PASS" : "MISS"} | ${step.misses.join(", ") || "—"} | ${minutes(step.durationMs)} |`,
    );
  });
  lines.push(
    "",
    "### Channel cold starts by step",
    "",
    "First dispatch includes the gateway. Lane times are raw measurements. Use a same-Engine plain container baseline for §1.",
    "",
  );
  mix.steps.forEach((step, i) => {
    for (const c of step.channelColdStarts ?? [])
      lines.push(`- Step ${i + 1}, ${renderChannelStart(c.arm, c)}`);
  });
  lines.push(
    "",
    "### Hardware-derived expectations by step",
    "",
    `Inventory and pins SHA-256 \`${expectationRulesHash()}\`. Each step's \`report.md\` holds the full section (calibration, E with its terms and SHA-256, validity, leak check, T_c, tails). The 4 vCPU reference values decide nothing.`,
    "",
    "| Step | Window | Row | Target | Measured | Result | Note |",
    "| ---: | --- | --- | --- | ---: | --- | --- |",
  );
  mix.steps.forEach((step, i) => {
    for (const window of ["steady", "burst"] as const)
      for (const row of step.budgets?.[window] ?? [])
        if (LATENCY_ROWS.some((latency) => latency.id === row.id))
          lines.push(
            `| ${i + 1} | ${window} | ${row.id} | ${row.target} | ${row.value === null ? "n/a" : `${row.value.toFixed(2)} ms`} | ${row.status} | ${row.note ?? ""} |`,
          );
  });
  if (!mix.sustainable) {
    lines.push("", "No sustainable load: the first step already missed a budget.");
    return;
  }
  renderMixSustainable(lines, mix.sustainable);
  renderMixDetails(lines, mix);
}

/** `cpu.weight` per group, e.g. `capybara.slice` 1000, `system.slice` 100, `aegis` 100. */
function cpuWeights(weights: Record<string, number | null>): string {
  const entries = Object.entries(weights);
  if (entries.length === 0) return "no groups read";
  return entries.map(([group, weight]) => `\`${group}\` ${weight ?? "n/a"}`).join(", ");
}

/** `system.slice` CPU stall and the lanes slice's CPU use and throttling between two readings. */
function cgroupCounters(counters: CapacityReport["host"]["cgroupCounters"]): string {
  if (!counters) return "cgroup counters not recorded";
  const { start, end } = counters;
  const seconds = (usec: number) => `${(usec / 1e6).toFixed(1)} s`;
  const pressure =
    start.systemPressure && end.systemPressure
      ? `\`system.slice\` CPU pressure some ${seconds(end.systemPressure.someUsec - start.systemPressure.someUsec)}${
          start.systemPressure.fullUsec !== null && end.systemPressure.fullUsec !== null
            ? `, full ${seconds(end.systemPressure.fullUsec - start.systemPressure.fullUsec)}`
            : ""
        }`
      : "`system.slice` CPU pressure n/a";
  const lanes =
    start.lanes && end.lanes
      ? `lanes slice CPU ${seconds(end.lanes.usageUsec - start.lanes.usageUsec)}, throttled ${end.lanes.throttledPeriods - start.lanes.throttledPeriods} of ${end.lanes.periods - start.lanes.periods} periods (${seconds(end.lanes.throttledUsec - start.lanes.throttledUsec)})`
      : "lanes slice `cpu.stat` n/a";
  return `${pressure}; ${lanes}`;
}

export function renderCapacityMarkdown(report: CapacityReport): string {
  const host = report.host;
  const lines: string[] = [`# Isolation capacity: \`${report.profile}\` profile`, ""];
  if (report.status === "skipped") {
    lines.push(`Skipped: ${report.skipReason ?? "no reason given"}.`, "");
    return lines.join("\n");
  }
  const services = host.services;
  lines.push(
    `- Host: ${host.os}, ${host.cpus} vCPU, ${(host.memoryBytes / GIB).toFixed(1)} GiB, Node ${host.node}. ${host.referenceClass ? "Reference class (4 vCPU / 16 GiB ± 10%)." : "**Not reference class: this result is its own row, never the reference row.**"}`,
    `- PostgreSQL: ${services?.postgres ? `${services.postgres.version}, max_connections ${services.postgres.maxConnections}, shared_buffers ${services.postgres.sharedBuffers}` : "unknown"}${host.postgres ? ` on ${host.postgres}` : ", a container on this host"}. Redis: ${services?.redis?.version ?? "unknown"}${host.redis ? ` on ${host.redis}` : ", a container on this host"}.`,
    `- Kernel checkout ${host.source?.checkout ?? "unknown"} (main base ${host.source?.mainBase ?? "unknown"}), runtime image ${host.image ?? "unknown"}.`,
    `- CPU weights: ${host.cgroup ? `harness in \`${host.cgroup.path}\`; ${cpuWeights(host.cgroup.weights)}` : "not recorded (no cgroup v2 path)"}.`,
    `- Over the run: ${cgroupCounters(host.cgroupCounters)}.`,
    `- Replicas: ${report.replicas}. Ramp: from ${report.ramp.startMembers} members, ×${report.ramp.growth} per step, at most ${report.ramp.maxSteps} steps, bisection ${report.ramp.bisect ? "on" : "off"}; each step ${minutes(report.ramp.steadyMs)} steady (2%) plus ${minutes(report.ramp.burstMs)} burst (3%), both arms.`,
    `- Capacity config: \`${JSON.stringify(report.capacity)}\`.`,
    `- Started ${report.startedAt}, finished ${report.finishedAt}.`,
    "",
    "| Mix | Sustainable members | Rating | Run time |",
    "| --- | ---: | ---: | ---: |",
    ...report.mixes.map(
      (mix) =>
        `| ${mix.mix} | ${mix.sustainable ? `${mix.sustainable.lowerBound ? "≥ " : ""}${mix.sustainable.members}` : "none"} | ${mix.sustainable?.rating.rating ?? "n/a"} (measured ${mix.sustainable?.measuredRating?.rating ?? "n/a"}) | ${minutes(mix.durationMs)} |`,
    ),
  );
  const r = report.revocation;
  let revocationSummary: string;
  if (!r) revocationSummary = "not run";
  else if (r.status === "skipped") revocationSummary = `SKIPPED (${r.reason})`;
  else if (r.latencyMs === null)
    revocationSummary = `no refusal within ${Math.round(r.waitedMs)} ms`;
  else
    revocationSummary = `${Math.round(r.latencyMs)} ms (epoch ${r.epoch.before} → ${r.epoch.after})`;
  lines.push(
    "",
    "## Functional gates",
    "",
    `- Revocation on the sibling replica (two replicas on this host): ${revocationSummary}.`,
  );
  if (report.gates)
    lines.push(
      report.gates.failed.length === 0
        ? "- Every functional gate of the round passed."
        : `- ${report.gates.formal ? "**The formal round failed**" : "Failed gates (not a formal round)"}: ${report.gates.failed.join("; ")}.`,
    );
  for (const mix of report.mixes) renderMix(lines, mix);
  lines.push("");
  return lines.join("\n");
}

export async function writeCapacityReport(outDir: string, report: CapacityReport): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "capacity-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(outDir, "capacity-report.md"), renderCapacityMarkdown(report));
}
