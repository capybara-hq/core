import { renderChannelStart } from "../channel-windows.js";
import { renderExpectations } from "../expectation-run.js";
import type { BucketSummary, HostMetricsReport } from "../host-metrics.js";
import type { RevocationResult } from "../revocation.js";
import { round } from "../stats.js";
import { mib, ms, ratio, reasons } from "./helpers.js";
import {
  renderArmStagesAndResources,
  renderFairness,
  renderHeavyDiagnostics,
  renderPlacement,
} from "./render-diagnostics.js";
import {
  type ArmReport,
  type BudgetResult,
  type IsolationLoadReport,
  MAX_CROSSING_SHARE,
  MIN_PRE_HEAVY,
  type Overhead,
  WORKLOAD_NAMES,
} from "./types.js";
import { brokenReason } from "./validity.js";

function budgetValue(result: BudgetResult): string {
  if (result.value === null) return "n/a";
  if (result.unit === "ms") return ms(result.value);
  if (result.unit === "ratio") return ratio(result.value);
  return String(result.value);
}

function renderMetadata(lines: string[], report: IsolationLoadReport): void {
  const load = report.load;
  if (report.source) {
    lines.push(
      `- Checkout: ${report.source.checkout ?? "unavailable"}. Main base: ${report.source.mainBase ?? "unavailable"}.`,
    );
  }
  if (report.diagnosticsEnabled !== undefined) {
    lines.push(`- Diagnostic probes: ${report.diagnosticsEnabled ? "on" : "off"}`);
  }
  if (report.upstreamMode) lines.push(`- MCP upstream topology: ${report.upstreamMode}`);
  lines.push(
    `- Host: ${report.host.platform}/${report.host.arch}, ${report.host.cpus} CPUs, ${mib(report.host.memoryBytes)}, Node ${report.host.node}`,
    `- Isolation: ${report.isolation.available ? `real supervisor, guard and per-lane PostgreSQL gate (image ${report.isolation.image})` : `not run (${report.isolation.reason})`}`,
  );
  if (report.capacity) {
    const c = report.capacity.resolved;
    lines.push(
      `- Capacity: \`${JSON.stringify(report.capacity.config)}\` -> preset ${c.preset}: ${c.servingLanes} serving lanes (${c.maxLanesPerGroup} per group), class ${c.laneClass}, ${c.maxQueued} queued (${c.maxQueuedPerLane} per group), ${c.preflightsPerOrg} preflights per org, ${c.maxQueueWaitMs} ms queue wait, ${c.ingressFramesPerSecond} frames/s standard ingress`,
    );
  }
  if (load) {
    lines.push(
      `- Load: ${load.org}, ${load.members} members (Zipf) plus ${load.heavyPrincipals} heavy principal(s) x ${load.offered.heavyConcurrency}; ${load.replicas} replicas; ${load.durationMs / 1000} s steady per arm after ${load.warmupMs / 1000} s warm-up`,
      "- Isolated model scheduling uses the synthetic driver account for each stream.",
      `- Offered: ${load.offered.modelStreams} concurrent model streams (${load.model.streamLength} deltas at ${load.model.tokensPerSecond}/s), ${load.offered.toolInvocationsPerSecond} connector calls/s, ${load.offered.inboundEventsPerSecond} inbound channel events/s; ${load.cold.bursts} cold-grant bursts of ${load.cold.burstSize}`,
    );
  }
}

function renderBudgetsSection(lines: string[], report: IsolationLoadReport): void {
  lines.push(
    "",
    "## Budgets (D3, advisory)",
    "",
    "| Budget | Target | Value | Result | Note |",
    "| --- | --- | ---: | --- | --- |",
  );
  for (const budget of report.budgets) {
    lines.push(
      `| ${budget.label} | ${budget.target} | ${budgetValue(budget)} | ${budget.status} | ${budget.note ?? ""} |`,
    );
  }
  if (report.expectations) lines.push("", ...renderExpectations(report.expectations));
  if (report.calibrationFailure !== undefined) {
    lines.push(
      "",
      "## Hardware-derived expectations",
      "",
      `**No data:** the calibration failed (${report.calibrationFailure}); every latency row is judged a miss.`,
    );
  }
}

function renderModelWindowsSection(
  lines: string[],
  report: IsolationLoadReport,
  control: ArmReport | undefined,
  isolated: ArmReport | undefined,
): void {
  if (!control?.modelWindows) return;
  const w = control.modelWindows;
  lines.push(
    "",
    "## Model windows",
    "",
    `Budgets use complete pre-heavy streams (minimum ${MIN_PRE_HEAVY} per arm). Control connector p95 from warmup to pre-heavy: ${ms(w.warmupConnector.p95)} to ${ms(w.preHeavyConnector.p95)}.`,
    "",
    "| Window | Arm | Samples | First delta p95 | Mean deltas/s |",
    "| --- | --- | ---: | ---: | ---: |",
  );
  for (const arm of [control, isolated]) {
    if (!arm?.modelWindows) continue;
    for (const [label, window] of [
      ["Pre-heavy", arm.modelWindows.preHeavy],
      ["Heavy phase (diagnostic only)", arm.modelWindows.heavy],
    ] as const) {
      lines.push(
        `| ${label} | ${arm.kind} | ${window.firstDelta.count} | ${ms(window.firstDelta.p95)} | ${round(window.deltasPerSecond.mean) ?? "n/a"} |`,
      );
    }
  }
  lines.push(
    "",
    "| Arm | Warm issued | Completed before heavy | Crossing | Fenced |",
    "| --- | ---: | ---: | ---: | ---: |",
  );
  for (const arm of [control, isolated]) {
    if (!arm?.modelWindows) continue;
    const armWindow = arm.modelWindows;
    lines.push(
      `| ${arm.kind} | ${armWindow.issued.firstDelta.count} | ${armWindow.preHeavy.firstDelta.count} | ${armWindow.crossing} | ${armWindow.fenced} |`,
    );
  }
  const check = report.overhead?.sensitivity;
  if (check) {
    lines.push(
      "",
      `All issued: added p95 ${ms(check.addedP95Ms)}, throughput loss ${ratio(check.throughputLoss)}. Extreme-rank upper bound for added p95 (diagnostic only): ${ms(check.upperP95Ms)}. Maximum crossing share per arm: ${ratio(MAX_CROSSING_SHARE)}.`,
    );
  }
  const diagnostic = report.overhead?.heavyModel;
  if (diagnostic) {
    lines.push(
      "",
      `Heavy phase (diagnostic only): added p95 ${ms(diagnostic.addedP95Ms)}, throughput loss ${ratio(diagnostic.throughputLoss)}.${diagnostic.saturated ? " Invalid due to control saturation." : ""}`,
    );
  }
}

function renderChannelSection(lines: string[], report: IsolationLoadReport): void {
  lines.push(
    "",
    "## Channel cold start by replica",
    "",
    "First dispatch includes gateway connection and callback delivery. The §1 lane budget uses admission to initialize above plain container startup on the same Engine.",
    "",
  );
  for (const arm of [report.arms.control, report.arms.isolated]) {
    if (arm) {
      for (const c of arm.channelColdStarts) lines.push(`- ${renderChannelStart(arm.kind, c)}`);
    }
  }
  lines.push("", "## Channel delivery (channel@1)", "");
  for (const arm of [report.arms.control, report.arms.isolated]) {
    if (!arm) continue;
    lines.push(
      `- ${arm.kind} deliveries completed within their issue windows included ${arm.channel.callbacks} inbound callbacks, ${arm.channel.sends} sends and ${arm.channel.updates} updates.`,
    );
    for (const w of arm.channel.windows) {
      lines.push(
        `- ${arm.kind} ${w.phase} scheduled ${w.scheduled}, issued ${w.issued}, missed ${w.missed}, accepted ${w.accepted}, completed in window ${w.completed} (${w.completedPerSecond.toFixed(2)}/s), eventual successes ${w.eventual}, failures ${w.failed}. Outstanding at start/middle/end ${w.backlog.join("/")}. Oldest pending peak ${ms(Math.max(...w.pressure.checkpoints.map((c) => c.oldestMs)))}, final deficit ${w.pressure.checkpoints.at(-1)?.deficit}, slow crossings ${w.pressure.slowCrossings}, drain ${ms(w.pressure.drainMs)}. Persistent backlog ${w.pressure.persistent}.`,
        `- ${arm.kind} ${w.phase} ${w.driverSaturated ? "driver-saturated" : "paced"}. Largest due batch ${w.largestDueBatch ?? 0}, late share ${ratio(w.lateFraction)}, lag p95/p99/max ${ms(w.lagMs.p95)}/${ms(w.lagMs.p99)}/${ms(w.maxLagMs)} (p99/max limits ${ms(w.limits.p99)}/${ms(w.limits.max)}), dispatch p95/p99 ${ms(w.dispatchMs.p95)}/${ms(w.dispatchMs.p99)}, last edit p95/p99 ${ms(w.lastEditMs.p95)}/${ms(w.lastEditMs.p99)}.`,
      );
    }
  }
  const streams = report.arms.isolated?.host?.channelStreams;
  if (report.arms.isolated) {
    lines.push(
      `- Isolated channel broker byte frames ${streams?.frames ?? "unavailable"}. Peak open streams observed at sample times ${streams?.peakOpen ?? "unavailable"}. Credit wait is unavailable for pull-based reads.`,
    );
  }
}

function renderLatencySection(
  lines: string[],
  control: ArmReport | undefined,
  isolated: ArmReport | undefined,
): void {
  lines.push("", "## Latency by workload", "");
  lines.push(
    "| Workload | Arm | Calls | Failed | Warm p50 | Warm p95 | Warm p99 | Dispatch p95 |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const workload of WORKLOAD_NAMES) {
    for (const arm of [control, isolated]) {
      if (!arm) continue;
      const w = arm.workloads[workload];
      lines.push(
        `| ${workload} | ${arm.kind} | ${w.calls} | ${w.failures} | ${ms(w.warm.p50)} | ${ms(w.warm.p95)} | ${ms(w.warm.p99)} | ${ms(w.dispatch.p95)} |`,
      );
    }
  }
}

function renderOverheadSection(lines: string[], o: Overhead, control: ArmReport | undefined): void {
  lines.push(
    "",
    "## Added overhead (isolated minus in-process)",
    "",
    "| Quantity | p50 | p95 | p99 |",
    "| --- | ---: | ---: | ---: |",
    `| Connector call, warm | ${ms(o.warm.p50)} | ${ms(o.warm.p95)} | ${ms(o.warm.p99)} |`,
    `| Connector call, cold grant | ${ms(o.cold.p50)} | ${ms(o.cold.p95)} | ${ms(o.cold.p99)} |`,
    `| Dispatch (issue to handler start), connector | ${ms(o.queue.p50)} | ${ms(o.queue.p95)} | ${ms(o.queue.p99)} |`,
    `| Model stream, warm | ${ms(o.byWorkload.model.warm.p50)} | ${ms(o.byWorkload.model.warm.p95)} | ${ms(o.byWorkload.model.warm.p99)} |`,
    `| Model time to first delta${control?.modelWindows ? " (pre-heavy)" : ""} | ${ms(o.modelFirstDelta.p50)} | ${ms(o.modelFirstDelta.p95)} | ${ms(o.modelFirstDelta.p99)} |`,
    `| Channel event through last edit, warm | ${ms(o.byWorkload.channel.warm.p50)} | ${ms(o.byWorkload.channel.warm.p95)} | ${ms(o.byWorkload.channel.warm.p99)} |`,
    "",
    `Model stream throughput loss${control?.modelWindows ? " (pre-heavy)" : ""}: ${ratio(o.modelThroughputLoss)}.`,
  );
}

function renderHostMetricsDetails(lines: string[], host: HostMetricsReport): void {
  const bucket = (b: BucketSummary) =>
    `${b.count} | ${ms(b.mean)} | ${ms(b.p50)} | ${ms(b.p95)} | ${ms(b.p99)}`;
  lines.push(
    "| Histogram | Count | Mean | p50 | p95 | p99 |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    `| Queue time (\`capybara.isolation.queue_seconds\`) | ${bucket(host.queue)} |`,
    `| Queue time, fast path | ${bucket(host.queueByPath.fast)} |`,
    `| Queue time, queued path | ${bucket(host.queueByPath.queued)} |`,
    `| Call overhead, warm (\`call_overhead_seconds\`) | ${bucket(host.overhead.warm)} |`,
    `| Call overhead, cold | ${bucket(host.overhead.cold)} |`,
    `| Lane start (\`lane_start_seconds\`) | ${bucket(host.laneStarts.seconds)} |`,
    "",
    "Percentiles are bucket upper bounds.",
    "",
    "| Plugin | Peak lanes | Mean lanes | Peak busy lanes | Peak utilization | Mean utilization |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const [plugin, sat] of Object.entries(host.saturation).sort()) {
    lines.push(
      `| ${plugin} | ${sat.peakLanes} | ${sat.meanLanes} | ${sat.peakBusyLanes} | ${ratio(sat.peakUtilization)} | ${ratio(sat.meanUtilization)} |`,
    );
  }
  lines.push(
    "",
    `Rejections (\`capybara.isolation.rejections\`): ${host.rejections.total}${host.rejections.total ? ` (${reasons(host.rejections.byReason)})` : ""}. Lane starts: ${host.laneStarts.total}${host.laneStarts.total ? ` (${reasons(host.laneStarts.byReason)})` : ""}. Cold-wait: ${host.coldWait.calls} of ${host.coldWait.total} admitted calls. Stream frames: ${host.streamFrames}.`,
    ...(host.callbackPressure
      ? [
          `Callback admissions and refusals by plugin/method/source — ${reasons(host.callbackPressure) || "none"}.`,
        ]
      : []),
    `Lane exits: ${reasons(host.laneExits) || "none"}. Failed lane starts: ${reasons(host.laneStartFailures) || "none"}.`,
  );
  if (host.preflightRefusals === null) {
    lines.push("Preflight refusal breakdown incomplete due to missing or invalid counters.");
  } else if (host.preflightRefusals?.length) {
    lines.push(
      "",
      "Preflight refusals by replica. Full means the wait queue was full. Timeout includes expired deadlines.",
      "",
      "| Replica | Last blocking limit | Refusal cause | Count |",
      "| --- | --- | --- | ---: |",
      ...host.preflightRefusals.map(
        ({ replica, limit, cause, count }) =>
          `| ${replica ?? "unknown"} | ${limit} | ${cause} | ${count} |`,
      ),
      "",
    );
  }
}

function renderIsolatedHostSection(
  lines: string[],
  report: IsolationLoadReport,
  isolated: ArmReport,
): void {
  const host = isolated.host;
  lines.push("", "## Isolated host metrics (§7, steady window)", "");
  if (report.callbackWindows) {
    for (const phase of ["steady", "burst"] as const) {
      const counts = report.callbackWindows[phase];
      lines.push(`- ${phase} callbacks — ${counts ? reasons(counts) || "none" : "missing"}`);
    }
  }
  if (!host) {
    lines.push("No isolated host metrics were recorded in the steady window.");
  } else {
    renderHostMetricsDetails(lines, host);
  }
  const deferrals = isolated.fairness.principalDeferrals;
  if (deferrals !== null && deferrals !== undefined) {
    lines.push(`Connector calls deferred by the principal cap during heavy load: ${deferrals}.`);
  }
  const failed = Object.entries(isolated.rejections.byReason);
  lines.push(
    "",
    `Failed calls as the harness saw them: ${isolated.rejections.total}${failed.length ? ` (${reasons(isolated.rejections.byReason)})` : ""}.`,
    `Heavy principal: ${isolated.heavy.calls} calls, ${isolated.heavy.failures} failed; other members' connector p95 ${ms(isolated.fairness.withoutHeavyP95)} without, ${ms(isolated.fairness.withHeavyP95)} with it.`,
  );
}

function renderResourcesSection(
  lines: string[],
  control: ArmReport | undefined,
  isolated: ArmReport | undefined,
): void {
  lines.push(
    "",
    "## Resources",
    "",
    "| Arm | Kernel CPU (cores) | Kernel RSS peak | PG backends peak | Sandboxes peak | Sandbox memory peak | Sandbox CPU peak |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const arm of [control, isolated]) {
    if (!arm) continue;
    const r = arm.resources;
    lines.push(
      `| ${arm.kind} | ${r.kernel.cpuCores.toFixed(2)} | ${mib(r.kernel.rssPeakBytes)} | ${r.postgres.peakBackends} | ${r.sandboxes?.peakCount ?? "-"} | ${r.sandboxes ? mib(r.sandboxes.peakMemoryBytes) : "-"} | ${r.sandboxes ? r.sandboxes.peakCpuCores.toFixed(2) : "-"} |`,
    );
  }
}

function renderFairnessByReplicaSection(
  lines: string[],
  control: ArmReport | undefined,
  isolated: ArmReport | undefined,
): void {
  lines.push(
    "",
    "## Fairness by replica",
    "",
    "| Arm | Replica | Heavy calls | Member p95 baseline | Member p95 heavy | Member p95 rise |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const arm of [control, isolated]) {
    if (!arm) continue;
    lines.push(
      `| ${arm.kind} | all | ${arm.heavy.calls} | ${ms(arm.fairness.withoutHeavyP95)} | ${ms(arm.fairness.withHeavyP95)} | ${ratio(arm.fairness.rise)} |`,
    );
    for (const view of arm.fairnessByReplica ?? []) {
      lines.push(
        `| ${arm.kind} | ${view.replica} | ${view.heavyCalls} | ${ms(view.withoutHeavyP95)} | ${ms(view.withHeavyP95)} | ${ratio(view.rise)} |`,
      );
    }
  }
}

function renderProcessMeasurementsSection(
  lines: string[],
  control: ArmReport | undefined,
  isolated: ArmReport | undefined,
): void {
  lines.push(
    "",
    "## Process measurements",
    "",
    "| Arm | Process | PID | Phase | CPU cores | Main thread CPU cores | Loop delay p50 | Loop delay p99 | Max loop delay | Inbound queue + IPC p95 |",
    "| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const arm of [control, isolated]) {
    for (const process of arm?.processes ?? []) {
      const label = process.replica === undefined ? process.role : `replica ${process.replica}`;
      const member = arm?.fairnessByReplica?.find((row) => row.replica === process.replica);
      for (const phase of process.phases) {
        const delay = phase.eventLoopDelayMs;
        lines.push(
          `| ${arm?.kind} | ${label} | ${phase.pid} | ${phase.phase} | ${phase.cpuCores.toFixed(2)} | ${phase.mainThreadCpuCores.toFixed(2)} | ${ms(delay.p50)} | ${ms(delay.p99)} | ${ms(delay.max)} | ${ms(member?.ipcAndQueueP95Ms?.[phase.phase])} |`,
        );
      }
    }
  }
}

function renderResourcesAndReplicaTables(
  lines: string[],
  control: ArmReport | undefined,
  isolated: ArmReport | undefined,
): void {
  renderResourcesSection(lines, control, isolated);
  if (!control && !isolated) return;
  renderFairnessByReplicaSection(lines, control, isolated);
  renderProcessMeasurementsSection(lines, control, isolated);
}

function formatRevocationSummary(revocation: RevocationResult): string {
  if (revocation.status === "skipped") return `SKIPPED (${revocation.reason})`;
  const outcome =
    revocation.latencyMs === null
      ? `no refusal within ${Math.round(revocation.waitedMs)} ms${revocation.reason ? ` (last error: ${revocation.reason})` : ""}`
      : `${ms(revocation.latencyMs)} (${revocation.reason ?? "refused"})`;
  return `${outcome}, grant epoch ${revocation.epoch.before} -> ${revocation.epoch.after}`;
}

/** The Markdown summary: the budget table first, then the measurements behind it. */
export function renderMarkdown(report: IsolationLoadReport): string {
  const lines: string[] = [];
  lines.push(`# Isolation load: \`${report.profile}\` profile`, "");
  if (report.correctnessOnly) {
    lines.push(
      "**smoke: correctness only.** Both arms, zero failed calls, the revocation refused on the sibling replica, channel and model streams complete. The budgets below are recorded, not judged.",
      "",
    );
  }
  if (report.status === "skipped") {
    lines.push(`**SKIPPED:** ${report.skipReason ?? "no reason given"}`, "");
    return lines.join("\n");
  }
  renderMetadata(lines, report);
  renderBudgetsSection(lines, report);
  const control = report.arms.control;
  const isolated = report.arms.isolated;
  renderModelWindowsSection(lines, report, control, isolated);
  renderChannelSection(lines, report);
  renderLatencySection(lines, control, isolated);
  if (report.overhead) renderOverheadSection(lines, report.overhead, control);
  if (isolated) renderIsolatedHostSection(lines, report, isolated);
  if (report.fairnessChecks) renderFairness(lines, report.fairnessChecks);
  if (report.arms.isolated?.placement) renderPlacement(lines, report.arms.isolated.placement);
  renderHeavyDiagnostics(lines, control, isolated);
  renderResourcesAndReplicaTables(lines, control, isolated);
  for (const arm of [control, isolated]) renderArmStagesAndResources(lines, arm);
  lines.push("", `Sibling-replica revocation: ${formatRevocationSummary(report.revocation)}.`);
  if (report.notes.length > 0) {
    lines.push("", "## How this was measured", "");
    for (const note of report.notes) lines.push(`- ${note}`);
  }
  const reason = brokenReason(report);
  if (reason) lines.push("", `**Incomplete run:** ${reason}.`);
  lines.push("");
  return lines.join("\n");
}
