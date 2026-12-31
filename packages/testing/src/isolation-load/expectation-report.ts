import { RULES } from "./expectation.js";
import type { ExpectationReport } from "./expectation-run.js";

/** The kinds with a tail row (the lane start rows judge a lane start sample, not a call). */
export const TAIL_KINDS = ["warm", "cold", "first-delta"] as const;

const ms = (value: number | null | undefined) =>
  value === null || value === undefined ? "n/a" : `${value.toFixed(3)} ms`;
const pct = (value: number | null | undefined) =>
  value === null || value === undefined ? "n/a" : `${(value * 100).toFixed(1)}%`;

function formatLeakOver(over: boolean | null): string {
  if (over === null) return "n/a";
  return over ? "yes" : "no";
}

function renderCalibrationSection(lines: string[], report: ExpectationReport): void {
  const after = report.after;
  for (const kind of ["warm", "cold", "first-delta"] as const) {
    const b = report.before.chainIdle[kind];
    const a = after?.chainIdle[kind];
    lines.push(
      `| idle chain (${kind}) | ${ms(b?.p50)} | ${ms(b?.p99)} | ${ms(a?.p50)} | ${ms(a?.p99)} | ${b?.count ?? 0} |`,
    );
  }
  const lane = report.before.laneStart;
  lines.push(
    `| lane start | ${ms(lane?.p50)} | ${ms(lane?.p99)} | - | - | ${lane?.count ?? 0} |`,
    `| CPU probe | ${ms(report.before.cpu.p50)} | ${ms(report.before.cpu.p99)} | ${ms(after?.cpu.p50)} | ${ms(after?.cpu.p99)} | ${report.before.cpu.count} |`,
    "",
    "| Path component | p50 | p99 | Ratio p50 | Ratio p99 | Pin p50 | Pin p99 | Status |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  const pin = (v: number | null) => (v === null ? "unset" : v.toFixed(3));
  const ratio = (v: number | null) => (v === null ? "n/a" : v.toFixed(4));
  for (const c of report.before.components) {
    lines.push(
      `| ${c.component} | ${ms(c.p50)} | ${ms(c.p99)} | ${ratio(c.ratioP50)} | ${ratio(c.ratioP99)} | ${pin(c.pin.p50)} | ${pin(c.pin.p99)} | ${c.status}${c.note ? `: ${c.note}` : ""} |`,
    );
  }
  if (report.drift) {
    lines.push(
      "",
      `Recalibration after the run: ${report.drift.ok ? "within" : "**over**"} the ${pct(RULES.recalibrationDrift)} pin on every p50.`,
      "",
      "| Probe | p50 before | p50 after | Change |",
      "| --- | ---: | ---: | ---: |",
      ...report.drift.rows.map(
        (r) =>
          `| ${r.name} | ${ms(r.before)} | ${ms(r.after)} | ${pct(r.change)}${r.over ? " (over)" : ""} |`,
      ),
    );
  }
  for (const v of report.variants ?? []) {
    const label =
      v.name === "pins"
        ? "pinned values of the components above their pins"
        : "post-run values of the drifted components";
    const flipped = (report.flips ?? []).some((f) => f.includes(`the ${v.name} values`));
    lines.push(
      "",
      `Judged again with the ${label} (${v.components.join(", ")}): ${flipped ? "a verdict flips, so the run is no data" : "no verdict flips, so the run stays valid"}.`,
    );
  }
  if (report.flips?.length) {
    lines.push("", "Flipped verdicts:", "", ...report.flips.map((f) => `- ${f}`));
  }
}

function renderWindowSection(lines: string[], w: ExpectationReport["windows"][number]): void {
  lines.push(
    "",
    `### Window: ${w.window}`,
    "",
    `Expectations written ${w.sealed.writtenAt}, SHA-256 \`${w.sealed.sha256}\` (calibration \`${w.sealed.calibrationSha256}\`). Isolated-arm chain samples (recorded, unused): ${w.isolatedChainSamples}.`,
    `Validity: ${w.validity.status}; control rise ${pct(w.validity.controlRise)} (pin ${pct(RULES.controlRise)}), control-arm CPU pressure ${pct(w.validity.cpuPressure)} (pin ${pct(RULES.cpuPressure)})${w.validity.reason ? `: ${w.validity.reason}` : ""}.`,
    "",
    "| Kind | Loaded chain N | Q95 | Q99 | Path term | E_95 | E_99 | Note |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const e of w.sealed.expectations) {
    const terms = e.path.terms.map((t) => `${t.component} ${t.m}×${ms(t.p50)}`).join(", ");
    const note = e.noData ?? "";
    lines.push(
      `| ${e.kind} | ${e.chain.count} | ${ms(e.chain.q95)} | ${ms(e.chain.q99)} | ${ms(e.path.total)} (${terms}) | ${ms(e.e95)} | ${ms(e.e99)} | ${note} |`,
    );
  }
  const variantNames = [...new Set(w.rows.flatMap((r) => r.variants?.map((v) => v.name) ?? []))];
  lines.push(
    "",
    `| Row | Measured | E |${variantNames.map((n) => ` E (${n}) | Result (${n}) |`).join("")} 4 vCPU reference | Result | Reasons |`,
    `| --- | ---: | ---: |${variantNames.map(() => " ---: | --- |").join("")} ---: | --- | --- |`,
    ...w.rows.map((r) => {
      const cells = variantNames
        .map((n) => {
          const v = r.variants?.find((x) => x.name === n);
          return ` ${ms(v?.expectation)} | ${v?.status ?? "n/a"} |`;
        })
        .join("");
      const reasons = [...r.verdict.reasons, ...(r.verdict.note ? [r.verdict.note] : [])];
      return `| ${r.id} | ${ms(r.measured)} | ${ms(r.verdict.expectation)} |${cells} ${r.reference} ms | ${r.verdict.status} | ${reasons.join("; ")} |`;
    }),
    "",
    `Leak check (${RULES.leakDelayMs / 1000} s after the burst, at most ${pct(RULES.leakRise)} above the window's start): ${w.leak.status}.`,
    "",
    "| Metric | Start | After | Over | Note |",
    "| --- | ---: | ---: | --- | --- |",
    ...w.leak.rows.map(
      (r) =>
        `| ${r.metric} | ${r.start ?? "not measured"} | ${r.after ?? "not measured"} | ${formatLeakOver(r.over)} | ${r.note ?? ""} |`,
    ),
    "",
    "Each replica's heap is read after a forced full GC, before the window's measurement starts. The lanes' heap after GC is report-only, not a verdict input, and not measured yet.",
    "",
    "The net handler's T_c is its own work; the upstream's time it excludes is its own external stage (External).",
    "",
    "| Kind | Component | m | Median T_c | L_c | External | Status |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- |",
  );
  for (const [kind, check] of Object.entries(w.pathStages)) {
    for (const r of check?.rows ?? []) {
      const comp = r.component === "net-handler" ? "net-handler (own work)" : r.component;
      const ext = r.externalMedian === undefined ? "" : ms(r.externalMedian);
      lines.push(
        `| ${kind} | ${comp} | ${r.m} | ${ms(r.median)} | ${ms(r.limit)} | ${ext} | ${r.status} |`,
      );
    }
  }
  lines.push(
    "",
    "| Kind | Call | Duration | Excess | GC | Stalls | Throttled | Waits | Path | External | Verdict |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const [kind, rows] of Object.entries(w.tails)) {
    for (const t of rows ?? []) {
      lines.push(
        `| ${kind} | ${t.id} | ${ms(t.durationMs)} | ${ms(t.excessMs)} | ${ms(t.own.gc)} | ${ms(t.own.stalls)} | ${ms(t.own.throttled)} | ${ms(t.own.waits)} | ${ms(t.own.path)} | ${ms(t.externalMs)} | ${t.verdict}${t.note ? ` (${t.note})` : ""} |`,
      );
    }
  }
  lines.push(
    "",
    "Kernel lock waits are report-only and not timed. This does not relax the verdict: a tail whose time sits in an unmeasured lock wait is not attributed to a known stage, so its stage coverage falls below 90% and it is unattributed, which still misses the row.",
  );
}

/** The report section "Hardware-derived expectations" (capacity spec §1, item 6). */
export function renderExpectations(report: ExpectationReport): string[] {
  const lines = [
    "## Hardware-derived expectations",
    "",
    `Inventory and pins SHA-256: \`${report.rulesSha256}\`. Mode: ${report.mode}; pin gate: ${report.before.pinGate}.`,
    `Run: ${report.usable ? "usable" : `**no data** (${report.reasons.join("; ")})`}.`,
    "",
    "### Calibration",
    "",
    "| Probe | Before p50 | Before p99 | After p50 | After p99 | Samples |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  renderCalibrationSection(lines, report);
  for (const w of report.windows) renderWindowSection(lines, w);
  const traced = report.tracedWindow;
  lines.push(
    "",
    "### Traced sub-window",
    "",
    traced
      ? `T_c and the tail tables come from the step's traced sub-window, before the untraced verdict windows at the same load: ${(traced.durationMs / 1000).toFixed(1)} s, ${traced.complete ? `complete (at least ${RULES.tracedTails} tail samples per tail row)` : `**partial attribution**: stopped at its ${RULES.tracedWindowMaxMs / 1000} s maximum`}; tail samples ${TAIL_KINDS.map((k) => `${k} ${traced.tails[k]}`).join(", ")}. For information only, never a verdict input: the control arm's warm p95 ${ms(traced.controlP95)} in the sub-window, ${ms(traced.verdictControlP95)} in the verdict windows.`
      : "No traced sub-window: T_c and the tail tables come from the windows themselves (a diagnostics run traces every isolated call).",
    "",
    "Tracing runs the kernel's diagnostic channels and a 10 ms event-loop stall timer in every replica of both arms alike, only while the sub-window is open; the verdict windows run untraced.",
  );
  const gaps = report.childCodingGaps;
  if (gaps) {
    lines.push(
      "",
      `Traced calls left out of T_c and the tails because the child sent no frame coding report (a lane started before tracing misses its first traced call's decode): ${TAIL_KINDS.map((k) => `${k} ${gaps[k]}`).join(", ")}.`,
    );
  }
  const stop = report.laneStop;
  if (stop) {
    lines.push(
      "",
      `Lane stop check (the reaper's tick to the container gone, below the ${RULES.laneStopGraceMs / 1000} s grace): ${stop.count === 0 ? "no idle reap observed" : `${stop.count} idle reap(s), longest ${ms(stop.maxMs)}`}; ${stop.ok ? "ok" : "**the step is invalid**"}.`,
    );
  }
  lines.push(
    "",
    "Raw calibration and loaded chain samples: `calibration-before.json`, `calibration-after.json`, `chain-samples.json`; the sealed expectations: `expectations.json`.",
  );
  return lines;
}
