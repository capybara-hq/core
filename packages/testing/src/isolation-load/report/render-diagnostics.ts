import { renderPreflight } from "../kernel-trace.js";
import { STAGE_LABELS } from "../member-stages.js";
import { renderResources } from "../resource-diagnostics.js";
import type { Summary } from "../stats.js";
import { ms, ratio } from "./helpers.js";
import type { ArmReport, IsolationLoadReport } from "./types.js";

function renderReplicaAdmission(
  lines: string[],
  diagnostics: NonNullable<ArmReport["admissionDiagnostics"]>[number],
): void {
  const { replica, member, memberBaseline, memberDispatch, admission, pgByLane } = diagnostics;
  const pair = (timing: Summary) => `${ms(timing.p50)} / ${ms(timing.p95)}`;
  lines.push(
    "",
    `### Isolated replica ${replica}`,
    "",
    `Heavy principal reserved up to ${diagnostics.heavyPrincipalReserved} calls. Its selected lane held up to ${diagnostics.selectedLaneReserved} of ${diagnostics.laneSlots} unary slots. The serving revision had ${diagnostics.readySlots.min}–${diagnostics.readySlots.max} ready unary slots on this replica against its ${diagnostics.configuredSlots}-slot configured ceiling.`,
    "",
    "| Warm member connector call | Baseline p50 / p95 | Heavy phase p50 / p95 |",
    "| --- | ---: | ---: |",
    `| Dispatch total | ${pair(memberDispatch.baseline)} | ${pair(memberDispatch.heavy)} |`,
    `| Admission total | ${pair(admission.baseline)} | ${pair(admission.heavy)} |`,
    `| Host preflight | ${pair(memberBaseline.preflightMs)} | ${pair(member.preflightMs)} |`,
    `| Fair admission wait | ${pair(memberBaseline.fairQueueMs)} | ${pair(member.fairQueueMs)} |`,
    `| Slot reservation to send | ${pair(memberBaseline.laneAdmissionMs)} | ${pair(member.laneAdmissionMs)} |`,
    `| Request transport to handler start | ${pair(memberBaseline.requestTransportMs)} | ${pair(member.requestTransportMs)} |`,
    `| Child handler | ${pair(memberBaseline.childMs)} | ${pair(member.childMs)} |`,
    `| Handler finish to harness response | ${pair(memberBaseline.responseTransportMs)} | ${pair(member.responseTransportMs)} |`,
  );
  if (pgByLane.length > 0) {
    lines.push(
      "",
      "| Lane | Child-reported PG acquire p95 without heavy (n) | Child-reported PG acquire p95 with heavy (n) |",
      "| --- | ---: | ---: |",
    );
    for (const lane of pgByLane) {
      lines.push(
        `| ${lane.laneId.slice(0, 8)} | ${ms(lane.baseline.p95)} (${lane.baseline.count}) | ${ms(lane.heavy.p95)} (${lane.heavy.count}) |`,
      );
    }
  }
}

export function renderHeavyDiagnostics(
  lines: string[],
  control: ArmReport | undefined,
  isolated: ArmReport | undefined,
): void {
  if (!control && !isolated) return;
  lines.push("", "## Heavy-phase diagnostics", "");
  if (control) {
    lines.push(
      `In-process control member connector p95 was ${ms(control.fairness.withoutHeavyP95)} without heavy load and ${ms(control.fairness.withHeavyP95)} with it.`,
    );
  }
  for (const arm of [control, isolated]) {
    const cpu = arm?.runnerCpu;
    if (!arm || !cpu) continue;
    const runner = cpu;
    const load = (sample: typeof runner.meanLoad) =>
      [sample.oneMinute, sample.fiveMinutes, sample.fifteenMinutes]
        .map((value) => value.toFixed(2))
        .join(" / ");
    const formatPercent = (value: number | null) => (value === null ? "-" : `${value.toFixed(1)}%`);
    lines.push(
      "",
      `- ${arm.kind} runner CPU busy mean / peak ${formatPercent(runner.meanBusyPercent)} / ${formatPercent(runner.peakBusyPercent)} across ${runner.logicalCpus} logical CPUs. Heavy-phase mean load averages (1 / 5 / 15 minutes) ${load(runner.meanLoad)} and peaks ${load(runner.peakLoad)}.`,
    );
  }
  for (const diagnostics of isolated?.admissionDiagnostics ?? []) {
    renderReplicaAdmission(lines, diagnostics);
  }
  if (isolated?.laneCpu?.length) {
    lines.push(
      "",
      "| Sandbox lane | Baseline throttled periods | Heavy phase throttled periods | Heavy phase CPU cores |",
      "| --- | ---: | ---: | ---: |",
    );
    const throttled = (phase: NonNullable<ArmReport["laneCpu"]>[number]["baseline"]) =>
      phase ? `${phase.throttledPeriods}/${phase.periods}` : "—";
    for (const { laneId, baseline, heavy } of isolated.laneCpu) {
      lines.push(
        `| ${laneId.slice(0, 8)} | ${throttled(baseline)} | ${throttled(heavy)} | ${heavy?.meanCores.toFixed(3) ?? "—"} |`,
      );
    }
  }
  lines.push(
    "",
    "Runner CPU includes all processes, including the isolated children and PostgreSQL. Percentiles describe each stage separately.",
    "This baseline has no C3 PostgreSQL multiplexer.",
  );
}

function placementVerdict(pass: boolean | null): string {
  if (pass === null) return "no data";
  return pass ? "PASS" : "MISS";
}

export function renderPlacement(
  lines: string[],
  placement: NonNullable<ArmReport["placement"]>,
): void {
  const percent = (value: number | null | undefined) =>
    value == null ? "n/a" : `${(value * 100).toFixed(1)}%`;
  const { limits } = placement;
  lines.push(
    "",
    "## Lane placement acceptance (plan 2.2g)",
    "",
    `Overall: ${placementVerdict(placement.pass)}. Member time inside its lane is the child handler minus the brokered kv, SQL and net spans (needs diagnostics).`,
    "",
    "| Replica | Heavy | In-lane p95 baseline | In-lane p95 heavy | Limit | Result | Handler p95 rise |",
    "| ---: | --- | ---: | ---: | ---: | --- | ---: |",
  );
  for (const row of placement.inLane) {
    const rowResult = row.heavy
      ? placementVerdict(row.pass)
      : `${placementVerdict(row.pass)} (reference)`;
    lines.push(
      `| ${row.replica} | ${row.heavy ? "yes" : "no"} | ${ms(row.baselineMs)} | ${ms(row.heavyMs)} | ${ms(row.limitMs)} | ${rowResult} | ${percent(row.handlerRise)} |`,
    );
  }
  lines.push(
    "",
    `Lanes serving warm connector calls in the heavy phase. Lanes with members must stay at or below ${percent(limits.laneThrottled)} of their time throttled and ${percent(limits.laneCpuOfQuota)} CPU of quota, judged after the lane was ready (its first handler start); the whole phase is a reference.`,
    "",
    "| Lane | Replicas | Heavy calls | Member calls | Ready | CPU / quota after ready | Throttled time after ready | Throttled periods after ready | CPU / quota whole phase | Throttled time whole phase | Result |",
    "| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const lane of placement.lanes) {
    lines.push(
      `| ${lane.laneId.slice(0, 8)} | ${lane.replicas.join(", ")} | ${lane.heavyCalls} | ${lane.memberCalls} | ${lane.readyAt ?? "n/a"} | ${percent(lane.afterReady?.cpuOfQuota)} | ${percent(lane.afterReady?.throttledShare)} | ${percent(lane.afterReady?.throttledFraction)} | ${percent(lane.wholePhase?.cpuOfQuota)} | ${percent(lane.wholePhase?.throttledShare)} | ${lane.memberCalls === 0 ? "not judged" : placementVerdict(lane.pass)} |`,
    );
  }
  lines.push(
    "",
    `Report item: loaded replica's member handler p95 rise minus the unloaded replica's: ${placement.replicaDifference === null ? "n/a" : `${(placement.replicaDifference * 100).toFixed(1)} pp`}.`,
  );
}

export function renderFairness(
  lines: string[],
  checks: NonNullable<IsolationLoadReport["fairnessChecks"]>,
): void {
  const { admission, comparison } = checks;
  const result = (pass: boolean) => (pass ? "PASS" : "MISS");
  lines.push(
    "",
    "## Fair queue acceptance",
    "",
    `Local admission: ${result(admission.pass)}. Principal cap: ${admission.principalCap}. Connector deferrals: ${admission.deferrals ?? "no data"}.`,
    "",
    "| Heavy replica | Heavy max in flight | Member stage | Baseline p95 | Heavy p95 | Increase | Limit | Result |",
    "| --- | ---: | --- | ---: | ---: | ---: | ---: | --- |",
  );
  for (const replica of admission.replicas) {
    for (const [stage, timing] of [
      ["Fair queue wait", replica.fairQueue],
      ["Reservation to send", replica.reservationToSend],
    ] as const) {
      lines.push(
        `| ${replica.replica} | ${replica.heavyMaxInFlight} | ${stage} | ${ms(timing.baselineMs)} | ${ms(timing.heavyMs)} | ${ms(timing.increaseMs)} | ${ms(timing.limitMs)} | ${result(timing.pass)} |`,
      );
    }
  }
  lines.push(
    "",
    `End-to-end p95 rise: isolated ${ratio(comparison.isolatedRise)}, in-process ${ratio(comparison.controlRise)}.`,
    `Isolated rise minus in-process rise: ${comparison.riseDifferencePercentagePoints ?? "no data"} percentage points (limit ${comparison.limitPercentagePoints}), ${result(comparison.pass)}.`,
  );
}

export function renderArmStagesAndResources(lines: string[], arm: ArmReport | undefined): void {
  if (arm?.heavyRate) {
    const h = arm.heavyRate;
    lines.push(
      "",
      `Fixed-rate heavy stream (${arm.kind}): ${h.perSecond}/s, ${h.offered} offered, ${h.sent} sent, ${h.capDrops} dropped at the in-flight cap, ${h.failed} failed.`,
    );
  }
  if (arm) renderResources(lines, arm);
  if (!arm?.memberStages?.length) return;
  lines.push("", `## ${arm.kind} member connector stages`, "");
  lines.push(
    "Times are in ms. Request counts are unitless. Dispatch and handler subspans are nested. Each tail ranks calls separately at p95 (including ties) and uses only complete calls for all its stage means.",
  );
  if (arm.upstreamDropped) lines.push(`MCP observations dropped: ${arm.upstreamDropped}.`);
  for (const row of arm.memberStages) {
    for (const phase of row.phases) {
      lines.push("", `### Replica ${row.replica}, ${phase.phase} (${phase.calls} calls)`, "");
      lines.push("| Stage | Samples | p50 | p95 | p99 |", "| --- | ---: | ---: | ---: | ---: |");
      for (const [stage, values] of Object.entries(phase.stages)) {
        const label = STAGE_LABELS[stage as keyof typeof STAGE_LABELS];
        lines.push(
          `| ${label} | ${values.count} | ${values.p50 ?? "n/a"} | ${values.p95 ?? "n/a"} | ${values.p99 ?? "n/a"} |`,
        );
      }
      const { byReplicaLatency, byDriverRtt } = phase.tails;
      lines.push(
        "",
        `Replica latency tail: ${byReplicaLatency.pairedCalls}/${byReplicaLatency.selectedCalls} paired calls. Driver RTT tail: ${byDriverRtt.pairedCalls}/${byDriverRtt.selectedCalls} paired calls.`,
        "",
        "| Stage | Replica latency tail mean | Driver RTT tail mean |",
        "| --- | ---: | ---: |",
      );
      for (const [stage, mean] of Object.entries(byReplicaLatency.means)) {
        const label = STAGE_LABELS[stage as keyof typeof STAGE_LABELS];
        lines.push(`| ${label} | ${mean ?? "n/a"} | ${byDriverRtt.means[stage] ?? "n/a"} |`);
      }
    }
  }
  if (arm.preflight) renderPreflight(lines, arm.preflight);
}
