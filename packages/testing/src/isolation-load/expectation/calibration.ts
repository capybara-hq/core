import { type Summary, summarize } from "../stats.js";
import {
  CHAIN_KINDS,
  type ChainKind,
  inventoryComponents,
  PATH_COMPONENTS,
  type PathComponent,
  PINS,
  type Pin,
  RULES,
} from "./rules.js";

/** The raw samples of one calibration (milliseconds), kept in the artifacts. */
export interface Calibration {
  at: string;
  /** Idle chain probe per kind (2,000 each). */
  chainIdle: Partial<Record<ChainKind, number[]>>;
  /** Lane start probe (at least 100); the calibration after the run does not repeat it. */
  laneStart?: number[];
  /** SHA-256 over a constant 64 KiB buffer, 1,000 times (2,000 samples). */
  cpu: number[];
  /**
   * Each component alone with its real code, after its warm-up. A component without a benchmark
   * is absent, with the reason in `missing`.
   */
  path: Partial<Record<PathComponent, number[]>>;
  missing?: Partial<Record<PathComponent, string>>;
}

/**
 * `formal`: a `--reference-host` run; pins gate the calibration and an unset pin is no data.
 * `ci`: `ci` and self-test runs; with pins unset the ratios are reported, not gated, and marked.
 */
export type CalibrationMode = "formal" | "ci";

export interface ComponentCalibration {
  component: PathComponent;
  count: number;
  p50: number | null;
  p99: number | null;
  ratioP50: number | null;
  ratioP99: number | null;
  pin: Pin;
  status:
    | "within pin"
    | "above pin"
    | "above pin (gate not applied)"
    | "pin unset"
    | "pin unset (gate not applied)"
    | "missing";
  note?: string;
}

export interface CalibrationCheck {
  /** False: the run is no data, judged a miss. */
  usable: boolean;
  /** Why it is not usable. */
  reasons: string[];
  mode: CalibrationMode;
  /** Whether the pin gate was applied (`ci` with pins unset reports ratios only). */
  pinGate: "applied" | "not applied: pins unset";
  cpu: Summary;
  chainIdle: Partial<Record<ChainKind, Summary>>;
  laneStart: Summary | null;
  components: ComponentCalibration[];
}

const p50Of = (samples: readonly number[] | undefined) =>
  samples && samples.length > 0 ? summarize(samples).p50 : null;

const ratioOf = (value: number | null, base: number | null) =>
  value === null || base === null || base <= 0 ? null : value / base;

function evaluateComponent(
  component: PathComponent,
  calibration: Calibration,
  cpu: Summary,
  pin: Pin,
  gate: boolean,
  reasons: string[],
): ComponentCalibration {
  const samples = calibration.path[component];
  if (!samples) {
    const note = calibration.missing?.[component] ?? "no benchmark";
    reasons.push(`path benchmark missing: ${component} (${note})`);
    return {
      component,
      count: 0,
      p50: null,
      p99: null,
      ratioP50: null,
      ratioP99: null,
      pin,
      status: "missing",
      note,
    };
  }
  const summary = summarize(samples);
  if (summary.count < RULES.pathSamples)
    reasons.push(`path ${component}: ${summary.count} samples, fewer than ${RULES.pathSamples}`);
  const ratioP50 = ratioOf(summary.p50, cpu.p50);
  const ratioP99 = ratioOf(summary.p99, cpu.p99);
  let status: ComponentCalibration["status"];
  if (pin.p50 === null || pin.p99 === null) {
    status = gate ? "pin unset" : "pin unset (gate not applied)";
    if (gate) reasons.push(`pin unset: ${component}`);
  } else if (ratioP50 === null || ratioP99 === null || ratioP50 > pin.p50 || ratioP99 > pin.p99) {
    // a ci or self-test run with a pin still unset reports the ratios without the gate
    status = gate ? "above pin" : "above pin (gate not applied)";
    if (gate) reasons.push(`path ${component}: ratio above its pin`);
  } else {
    status = "within pin";
  }
  return {
    component,
    count: summary.count,
    p50: summary.p50,
    p99: summary.p99,
    ratioP50,
    ratioP99,
    pin,
    status,
  };
}

/** Checks one calibration: sample counts, every inventory component present, ratios vs pins. */
export function checkCalibration(
  calibration: Calibration,
  mode: CalibrationMode,
  options: { laneStart?: boolean; pins?: Readonly<Record<PathComponent, Pin>> } = {},
): CalibrationCheck {
  const pins = options.pins ?? PINS;
  const reasons: string[] = [];
  const cpu = summarize(calibration.cpu);
  if (cpu.count < RULES.cpuSamples)
    reasons.push(`CPU probe: ${cpu.count} samples, fewer than ${RULES.cpuSamples}`);
  const chainIdle: CalibrationCheck["chainIdle"] = {};
  for (const kind of CHAIN_KINDS) {
    const summary = summarize(calibration.chainIdle[kind] ?? []);
    chainIdle[kind] = summary;
    if (summary.count < RULES.idleChainSamples)
      reasons.push(
        `idle chain probe (${kind}): ${summary.count} samples, fewer than ${RULES.idleChainSamples}`,
      );
  }
  let laneStart: Summary | null = null;
  if (options.laneStart !== false) {
    laneStart = summarize(calibration.laneStart ?? []);
    if (laneStart.count < RULES.laneStartSamples)
      reasons.push(
        `lane start probe: ${laneStart.count} samples, fewer than ${RULES.laneStartSamples}`,
      );
  }
  const pinsSet = inventoryComponents().every((c) => pins[c].p50 !== null && pins[c].p99 !== null);
  const gate = mode === "formal" || pinsSet;
  const components = inventoryComponents().map((component) =>
    evaluateComponent(component, calibration, cpu, pins[component], gate, reasons),
  );
  return {
    usable: reasons.length === 0,
    reasons,
    mode,
    pinGate: gate ? "applied" : "not applied: pins unset",
    cpu,
    chainIdle,
    laneStart,
    components,
  };
}

export interface DriftRow {
  name: string;
  before: number | null;
  after: number | null;
  change: number | null;
  over: boolean;
}

/**
 * The calibration repeated after the run (idle chain, CPU probe and `path`) against the one
 * before: a p50 that moved more than 20%, or one that cannot be compared, makes the run no data.
 */
export function recalibrationDrift(
  before: Calibration,
  after: Calibration,
): { ok: boolean; rows: DriftRow[] } {
  const pairs: Array<[string, readonly number[] | undefined, readonly number[] | undefined]> = [
    ...CHAIN_KINDS.map(
      (k) =>
        [`chain ${k}`, before.chainIdle[k], after.chainIdle[k]] as [string, number[], number[]],
    ),
    ["cpu", before.cpu, after.cpu],
    ...inventoryComponents().map(
      (c) => [`path ${c}`, before.path[c], after.path[c]] as [string, number[], number[]],
    ),
  ];
  const rows = pairs.map(([name, a, b]): DriftRow => {
    const p0 = p50Of(a);
    const p1 = p50Of(b);
    const change = p0 === null || p1 === null || p0 <= 0 ? null : Math.abs(p1 - p0) / p0;
    return {
      name,
      before: p0,
      after: p1,
      change,
      over: change === null || change > RULES.recalibrationDrift,
    };
  });
  return { ok: rows.every((row) => !row.over), rows };
}

/** A path component's p50 (the E term) and p99 (`L_c` and the tail's path source). */
export interface PathStat {
  p50: number | null;
  p99: number | null;
}
export type PathStats = Partial<Record<PathComponent, PathStat>>;

/** The p50 and p99 of each benchmarked component. */
export function pathStats(path: Calibration["path"]): PathStats {
  const out: PathStats = {};
  for (const c of PATH_COMPONENTS) {
    const samples = path[c];
    if (!samples || samples.length === 0) continue;
    const { p50, p99 } = summarize(samples);
    out[c] = { p50, p99 };
  }
  return out;
}

/**
 * The components a calibration's pin gate or its drift check could judge differently (coordinator
 * ruling on the 4.3a gate round, 2026-12-19): neither voids a run by itself any more; the run is
 * judged again with the other values, and it is no data only when a verdict flips.
 */
export interface PathVariant {
  /** `pins`: each component above its pin at its pin; `post-run`: the calibration after the run. */
  name: "pins" | "post-run";
  stats: PathStats;
  /** The components whose values differ from the calibration before the run. */
  components: PathComponent[];
}

/**
 * The pinned variant: each component whose ratio is above its pin at the pin's value (pin × the
 * CPU probe's p50 or p99), the others as measured. Undefined when no component is above its pin.
 */
export function pinnedVariant(check: CalibrationCheck, stats: PathStats): PathVariant | undefined {
  const out: PathStats = { ...stats };
  const components: PathComponent[] = [];
  for (const c of check.components) {
    if (c.status !== "above pin" || c.p50 === null || c.p99 === null) continue;
    const cap = (value: number, pin: number | null, cpu: number | null) =>
      pin === null || cpu === null ? value : Math.min(value, pin * cpu);
    out[c.component] = {
      p50: cap(c.p50, c.pin.p50, check.cpu.p50),
      p99: cap(c.p99, c.pin.p99, check.cpu.p99),
    };
    components.push(c.component);
  }
  return components.length === 0 ? undefined : { name: "pins", stats: out, components };
}

const PATH_COMPONENT_SET: ReadonlySet<string> = new Set(PATH_COMPONENTS);

/**
 * The post-run variant: every `path` component whose p50 drifted over its pin, at the values of
 * the calibration after the run. Undefined when none did. A drifted chain or CPU probe enters no
 * `E` term, so it cannot be judged again: the run stays no data then, as before.
 */
export function postRunVariant(
  drift: { rows: DriftRow[] },
  before: PathStats,
  after: Calibration,
): PathVariant | undefined {
  const later = pathStats(after.path);
  const out: PathStats = { ...before };
  const components: PathComponent[] = [];
  for (const row of drift.rows) {
    if (!row.over || !row.name.startsWith("path ")) continue;
    const candidate = row.name.slice("path ".length);
    if (!PATH_COMPONENT_SET.has(candidate)) continue;
    const c = candidate as PathComponent;
    const value = later[c];
    if (!value) continue;
    out[c] = value;
    components.push(c);
  }
  return components.length === 0 ? undefined : { name: "post-run", stats: out, components };
}

/** A drift that no variant can judge again: the chain or CPU probe, or an unreadable p50. */
export function driftBeyondPath(drift: { rows: DriftRow[] }): string[] {
  return drift.rows
    .filter((row) => row.over && (!row.name.startsWith("path ") || row.change === null))
    .map((row) => row.name);
}
