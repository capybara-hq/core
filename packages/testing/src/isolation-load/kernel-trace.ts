import type { Sample } from "./driver.js";
import { summarize } from "./stats.js";

/**
 * Preflight outcomes of connector calls by replica, phase, principal and kind (plan 2.2h step 0):
 * whether one principal's calls fill the org's preflight slots and refuse the others'.
 */
export function summarizePreflight(samples: readonly Sample[]) {
  const groups = new Map<string, Sample[]>();
  for (const sample of samples) {
    if (sample.workload !== "connector" || !sample.kernel?.preflight) continue;
    const key = JSON.stringify([sample.replica, sample.phase, sample.principal, sample.kind]);
    const group = groups.get(key);
    if (group) group.push(sample);
    else groups.set(key, [sample]);
  }
  return [...groups]
    .map(([key, rows]) => {
      const [replica, phase, principal, kind] = JSON.parse(key) as [
        number,
        Sample["phase"],
        Sample["principal"],
        Sample["kind"],
      ];
      const held = rows.flatMap((row) =>
        row.kernel?.preflight === "admitted" && row.kernel.preflightMs !== undefined
          ? [row.kernel.preflightMs]
          : [],
      );
      const admitted = rows.filter((row) => row.kernel?.preflight === "admitted");
      const heldTotal = admitted.reduce((sum, row) => sum + (row.kernel?.preflightMs ?? 0), 0);
      const grantTotal = admitted.reduce(
        (sum, row) => sum + (row.kernel?.preflightGrantMs ?? 0),
        0,
      );
      return {
        replica,
        phase,
        principal,
        kind,
        admitted: admitted.length,
        refused: rows.filter((row) => row.kernel?.preflight === "preflight_limit").length,
        heldMs: summarize(held),
        /** Share of the admitted preflights' time spent in the grant check (plan 2.7a observation). */
        grantShare: heldTotal > 0 ? grantTotal / heldTotal : null,
      };
    })
    .sort(
      (a, b) =>
        a.replica - b.replica ||
        a.phase.localeCompare(b.phase) ||
        a.principal.localeCompare(b.principal) ||
        a.kind.localeCompare(b.kind),
    );
}

export function renderPreflight(
  lines: string[],
  rows: ReturnType<typeof summarizePreflight>,
): void {
  if (rows.length === 0) return;
  const ms = (value: number | null) => (value === null ? "n/a" : `${value.toFixed(2)} ms`);
  lines.push(
    "",
    "### Isolated preflight outcomes (connector calls)",
    "",
    "A refusal is `preflight_limit`: the org's preflight slots on that replica were all held.",
    "",
    "| Replica | Phase | Principal | Kind | Admitted | Refused | Held p50 | Held p95 | Grant check share |",
    "| ---: | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const row of rows) {
    lines.push(
      `| ${row.replica} | ${row.phase} | ${row.principal} | ${row.kind} | ${row.admitted} | ${row.refused} | ${ms(row.heldMs.p50)} | ${ms(row.heldMs.p95)} | ${row.grantShare === null ? "n/a" : `${(row.grantShare * 100).toFixed(0)}%`} |`,
    );
  }
}
