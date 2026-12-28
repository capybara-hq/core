import { appliesToStep, reasons, shortWindow } from "./helpers.js";
import {
  type ArmReport,
  type BudgetResult,
  ISOLATED_CHANNEL_BACKLOG,
  ISOLATED_MODEL_FAILURE,
  type IsolationLoadReport,
  LANE_STOP,
  STEP_BUDGETS,
} from "./types.js";

/**
 * Why a correctness-only run (`smoke`) failed, if it did: a failed call in either arm (a refusal,
 * a broken stream, a lost channel delivery), or a revocation that never reached the sibling
 * replica. Latency is not judged.
 */
export function correctnessFailure(report: IsolationLoadReport): string | undefined {
  for (const arm of [report.arms.control, report.arms.isolated]) {
    if (!arm) continue;
    const failed = arm.samples.failed;
    if (failed > 0) {
      const why = reasons(arm.rejections.byReason);
      return `smoke: ${failed} failed calls in the ${arm.kind} arm${why ? ` (${why})` : ""}`;
    }
  }
  if (!report.isolation.available) return undefined;
  const revocation = report.revocation;
  if (revocation.status !== "measured")
    return `smoke: the sibling-replica revocation was not measured: ${revocation.reason}`;
  if (revocation.latencyMs === null || revocation.reason !== "refused")
    return `smoke: the sibling replica never refused the revoked grant (${revocation.reason ?? "no error"})`;
  return undefined;
}

function isAllowedNullWindowRow(id: string, row: BudgetResult): boolean {
  if (
    row.value === null &&
    row.status === "PASS" &&
    id.startsWith("lane-start-") &&
    row.nullPolicy === "no-lane-start"
  ) {
    return true;
  }
  if (row.value === null && row.status === "MISS") {
    return (
      (id === "cold-p99" && row.nullPolicy === "cold-sample-floor") ||
      (id === "warm-p99" && row.nullPolicy === "warm-sample-floor") ||
      row.nullPolicy === "expectation-no-data"
    );
  }
  return false;
}

function checkWindowBudgetRow(
  phase: "steady" | "burst",
  id: string,
  rows: BudgetResult[] | undefined,
): string | undefined {
  const row = rows?.[0];
  const reason = `${phase} comparison unusable for ${id}`;
  // A window the expectation found saturated, or invalid by a lane stop, is a result, not
  // missing data (#1519, ruling on #2287).
  if (
    (row?.status === "invalid: host saturated" || row?.status === LANE_STOP) &&
    rows?.length === 1
  ) {
    return undefined;
  }
  if (row && row.status !== "PASS" && row.status !== "MISS") {
    return `${reason} (${row.status})${row.note ? `: ${row.note}` : ""}`;
  }
  if (!row || rows?.length !== 1) return `${reason} (expected one result)`;
  if (Number.isFinite(row.value) || isAllowedNullWindowRow(id, row)) return undefined;
  return `${reason} (missing or nonfinite measurement)`;
}

// A combined result can hide an empty or saturated burst. Validate both
// windows before accepting even an isolated overload as a bisection point.
function unusableWindow({ load, windows, isolation }: IsolationLoadReport): string | undefined {
  if (!windows)
    return load?.burstOffered && isolation.available ? "ramp windows missing" : undefined;
  for (const phase of ["steady", "burst"] as const) {
    for (const id of STEP_BUDGETS) {
      if (!appliesToStep(id, phase, load)) continue;
      const issue = checkWindowBudgetRow(
        phase,
        id,
        windows[phase]?.filter((b) => b.id === id),
      );
      if (issue) return issue;
    }
  }
  return undefined;
}

type ChannelWindowEntry = ArmReport["channel"]["windows"][number];

function isChannelWindowInvalid(
  w: ChannelWindowEntry | undefined,
  phase: "steady-a" | "steady-b",
  edits: number,
): w is undefined {
  return (
    !w ||
    w.phase !== phase ||
    !w.scheduled ||
    w.issued !== w.scheduled ||
    !w.accepted ||
    w.issued !== w.eventual + w.failed ||
    w.editCounts.some((n) => n !== edits) ||
    w.updates !== w.completed * edits ||
    !w.completed ||
    w.completed > w.accepted ||
    w.completed > w.eventual ||
    !w.digest
  );
}

interface ChannelEvidenceCheck {
  error?: string | undefined;
  isolatedBacklog?: string | undefined;
}

function checkArmChannelEvidence(
  arm: ArmReport,
  control: ArmReport,
  edits: number,
): ChannelEvidenceCheck {
  const { calls, failures } = arm.workloads.channel;
  const { windows, callbacks, sends, updates } = arm.channel;
  let isolatedBacklog: string | undefined;
  for (const [index, phase] of (["steady-a", "steady-b"] as const).entries()) {
    const w = windows[index];
    if (w?.driverSaturated) {
      return { error: `channel driver-saturated in the ${arm.kind} arm (${phase})` };
    }
    if (isChannelWindowInvalid(w, phase, edits)) {
      return { error: `channel delivery evidence missing in the ${arm.kind} arm (${phase})` };
    }
    const controlWindow = control.channel.windows[index];
    if (w.digest !== controlWindow?.digest || w.scheduled !== controlWindow?.scheduled) {
      return { error: `channel schedule mismatch in ${phase}` };
    }
    if (w.pressure.persistent) {
      if (arm.kind === "control") {
        return { error: `channel backlog persists in the control arm (${phase})` };
      }
      isolatedBacklog ??= `${ISOLATED_CHANNEL_BACKLOG} (${phase})`;
    }
  }
  const totalsMismatch =
    windows.length !== 2 ||
    calls !== windows.reduce((n, w) => n + w.issued, 0) ||
    failures !== windows.reduce((n, w) => n + w.failed, 0) ||
    callbacks !== windows.reduce((n, w) => n + w.completed, 0) ||
    sends !== callbacks ||
    updates !== callbacks * edits;
  if (totalsMismatch) {
    return { error: `channel delivery evidence missing in the ${arm.kind} arm` };
  }
  return { isolatedBacklog };
}

function checkChannelEvidence(
  report: IsolationLoadReport,
  control: ArmReport,
  isolated: ArmReport | undefined,
): ChannelEvidenceCheck {
  if (!report.load || report.load.offered.inboundEventsPerSecond <= 0) return {};
  if (!report.load.channel) return { error: "channel configuration missing" };
  if (report.isolation.available && !isolated) {
    return { error: "channel samples missing in the isolated arm" };
  }
  const edits = report.load.channel.updatesPerInbound;
  let isolatedBacklog: string | undefined;
  for (const arm of [control, isolated]) {
    if (!arm) continue;
    const armCheck = checkArmChannelEvidence(arm, control, edits);
    if (armCheck.error) return { error: armCheck.error };
    isolatedBacklog ??= armCheck.isolatedBacklog;
  }
  const { calls, failures } = control.workloads.channel;
  if (failures) {
    return { error: `the control arm failed ${failures} of ${calls} channel deliveries` };
  }
  if (isolatedBacklog && control.samples.failed > 0) {
    return { error: "the control arm failed calls during isolated channel backlog" };
  }
  return { isolatedBacklog };
}

function checkModelEvidence(
  report: IsolationLoadReport,
  control: ArmReport,
  isolated: ArmReport | undefined,
  isolatedBacklog: string | undefined,
): string | undefined {
  const expectsModels =
    (report.load?.offered.modelStreams ?? 1) > 0 ||
    (report.load?.burstOffered?.modelStreams ?? 0) > 0;
  if (!expectsModels) return undefined;
  if (report.isolation.available && !isolated) return "model samples missing in the isolated arm";
  for (const arm of [control, isolated]) {
    if (!arm) continue;
    const { calls, failures, warm } = arm.workloads.model;
    if (
      !calls ||
      !warm.count ||
      arm.model.firstDelta.count !== warm.count ||
      arm.model.deltasPerSecond.count !== warm.count
    ) {
      return `model samples missing in the ${arm.kind} arm (${calls} steady calls, ${failures} failed, ${warm.count} warm successes, ${arm.model.firstDelta.count} first deltas, ${arm.model.deltasPerSecond.count} rates)`;
    }
    if (failures > 0) {
      const reason =
        arm.kind === "isolated"
          ? ISOLATED_MODEL_FAILURE
          : "model samples incomplete in the control arm";
      return `${reason} (${failures} of ${calls} steady calls failed)`;
    }
  }
  if (isolated && report.profile === "ci" && !isolatedBacklog) {
    for (const arm of [control, isolated]) {
      const shortage = shortWindow(arm);
      if (shortage) return shortage;
    }
  }
  return undefined;
}

/** Why the run produced no usable data, if it did not: the only case that fails the run. */
export function brokenReason(report: IsolationLoadReport): string | undefined {
  if (report.status === "skipped") return undefined;
  const control = report.arms.control;
  if (!control || control.samples.ok === 0) {
    return "the in-process control arm produced no successful calls";
  }
  const isolated = report.arms.isolated;
  const unusable = unusableWindow(report);
  if (unusable) return unusable;
  const channelCheck = checkChannelEvidence(report, control, isolated);
  if (channelCheck.error) return channelCheck.error;
  // Missing measurements take priority over load shedding, even at the capacity knee.
  const modelError = checkModelEvidence(report, control, isolated, channelCheck.isolatedBacklog);
  if (modelError) return modelError;
  if (channelCheck.isolatedBacklog) return channelCheck.isolatedBacklog;
  if (isolated && report.load?.channel && report.load.offered.inboundEventsPerSecond > 0) {
    const { calls, failures } = isolated.workloads.channel;
    if (failures) return `the isolated arm failed ${failures} of ${calls} channel deliveries`;
  }
  if (report.isolation.available && (!isolated || isolated.samples.ok === 0)) {
    return `the isolated arm produced no successful calls${
      isolated
        ? ` (${Object.entries(isolated.rejections.byReason)
            .map(([r, n]) => `${r}: ${n}`)
            .join(", ")})`
        : ""
    }`;
  }
  if (report.correctnessOnly) return correctnessFailure(report);
  return undefined;
}
