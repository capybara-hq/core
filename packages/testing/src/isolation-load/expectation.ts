import { createHash } from "node:crypto";
import { percentile, type Summary, summarize } from "./stats.js";

/**
 * Hardware-derived expectations (isolation capacity spec §1 "Hardware-derived expectations",
 * maintainer ruling 2026-12-19, #1519). A latency row is judged against `E`, computed for each run
 * on the run host from measurements taken before the judged arm:
 *
 *     E_q(x, W) = Q_q(chain_x under W's control load) + Σ_c m_c(x) · p50_c
 *
 * Everything here is pure: the inventory, the pins, the formula, the validity rules and the
 * verdict. The probes that feed it live in `calibration.ts`. Any change to the inventory, a pin or
 * a rule constant changes {@link expectationRulesHash}, and a test pins that hash: such a change
 * needs a coordinator ruling recorded in the ledger (the principle itself, a maintainer ruling).
 */

/** The judged call kinds. */
export const EXPECTATION_KINDS = ["warm", "cold", "first-delta", "lane-start"] as const;
export type ExpectationKind = (typeof EXPECTATION_KINDS)[number];
/** The kinds whose chain probe runs under the control arm's load (lane start has its own probe). */
export const CHAIN_KINDS = ["warm", "cold", "first-delta"] as const;
export type ChainKind = (typeof CHAIN_KINDS)[number];

/** The platform components a call runs: each benchmarked alone with its real code. */
export const PATH_COMPONENTS = [
  "preflight",
  "admission",
  "frame-coding",
  "kv-handler",
  "net-handler",
  "multiplexer-borrow",
  "grant-check",
  // the per-call config versioning only the isolated arm runs (lane-config.ts: the key-sorted
  // JSON, its size check and the HMAC fingerprint); config resolution itself left the inventory:
  // both arms run the same EffectiveConfigs.get (load2 2026-12-19; coordinator ruling)
  "config-fingerprint",
  "supervisor-lane-start",
] as const;
export type PathComponent = (typeof PATH_COMPONENTS)[number];

/**
 * One kind's serial crossings that the isolated arm makes and the in-process control does not,
 * and the platform components it runs (`m_c`). All counts are constants: a judged run never reads
 * a count from its own trace.
 */
export interface InventoryRow {
  /** Round trips between the host and the lane container (256-byte frames in the chain probe). */
  ipc: number;
  /** Round trips between two processes on the kernel host. */
  unix: number;
  /**
   * PostgreSQL round trips of the `SELECT 1` shape: round trips, not statements (pipelined
   * statements answered together count once; coordinator ruling 2026-12-19).
   */
  pgSelect: number;
  /** PostgreSQL indexed row reads (a primary-key read of the calibration table). */
  pgIndexedRow: number;
  path: Partial<Record<PathComponent, number>>;
}

const WARM: InventoryRow = {
  // invoke frame and answer 1; callbacks 5, recorded on the real frame: kv.get, net.fetch,
  // net.read ×2, kv.set (load2 2026-12-19, recorded-warm-call; coordinator ruling: 4 → 5); the
  // lane's PostgreSQL socket: connect 2, one leg per query 2
  ipc: 10,
  unix: 0,
  // round trips (coordinator ruling 2026-12-19), measured by the traced call on load2 at
  // 1d83605ce (2026-12-19, umask 077): the kernel's capacity policy read 1
  // (extension_capacity_overrides; its scope prelude shares the statement's Sync, so it is no
  // round trip of its own), plus the extension's borrows 4 (2 borrows, each a pipelined
  // DISCARD ALL and scope, then the query; #2270 would remove the first) minus the control's
  // statements 2: 1 + 4 - 2
  pgSelect: 3,
  pgIndexedRow: 0,
  path: {
    preflight: 1,
    admission: 1,
    // 12 frames recorded, 6 each way (invoke, 5 callback requests, 5 callback replies, answer),
    // load2 2026-12-19; coordinator ruling (6 → 7 → 12: the kernel codes its callback replies too)
    "frame-coding": 12,
    "kv-handler": 2,
    // net.fetch and the two net.read of the recorded frame (load2 2026-12-19; coordinator
    // ruling: 2 → 3)
    "net-handler": 3,
    "multiplexer-borrow": 2,
    // the call's config version: only the isolated arm keys its config per call (coordinator
    // ruling, load2 2026-12-19); config.prepare runs once per lane and fingerprint, not here
    "config-fingerprint": 1,
  },
};

/**
 * The inventory of the `isolation-load` connector fixture after #2234 (pre-issued lease), from
 * the warm-tail trace and the recorded warm frames of 2026-12-19 (load2). The traced-call
 * container test (`isolation-expectation.container.test.ts`) fails when a traced call differs
 * from it.
 */
export const INVENTORY: Readonly<Record<ExpectationKind, InventoryRow>> = {
  warm: WARM,
  // the cold call's frames are the warm call's: 12, the same types in the same order, sizes
  // within ±1 B; only the invoke starts later (the grant wait), so it inherits frame coding ×12
  // (load2 2026-12-19; coordinator ruling)
  cold: {
    ...WARM,
    // round trips, measured the same way over 10 fenced cold calls, all equal: the grant read 1
    // (extension_revision_grants) and the capacity policy read 1, each with its scope prelude in
    // the same Sync, plus the borrows 4 minus the control's 2, as warm: 2 + 4 - 2. No indexed
    // row reads and no config resolution (PostgreSQL statement log, load2 2026-12-19). The one
    // statement-log sample of 10 with one prelude fewer was the log's window, not the path:
    // the fence starts the grant read just before the call, and there the call's begin marker
    // was logged between the read's pipelined prelude and the read itself, which PostgreSQL
    // logs 3-4 ms later after planning it.
    pgSelect: 4,
    path: { ...WARM.path, "grant-check": 1 },
  },
  "first-delta": {
    // 4 model-stream recordings: 6 frames up to the first delta (invoke, net.fetch request and
    // reply, net.read request and reply, text_delta), no credit frames, so 3 round trips
    // (load2 2026-12-19; coordinator ruling)
    ipc: 3,
    unix: 0,
    pgSelect: 0,
    pgIndexedRow: 0,
    path: { preflight: 1, admission: 1, "frame-coding": 6, "net-handler": 2 },
  },
  "lane-start": {
    // the start protocol to `initialize` returning: the RPC socket's credential handshake 1 and
    // the `initialize` request and reply 1
    ipc: 2,
    // the guard requests of a sandbox start (`startExtensionSandbox`): the Engine check
    // (`GET /info`), the image check, the launch (create and start) and the attach = 4
    // (corrected from the provisional 2 by the code's request sequence, #1519)
    unix: 4,
    pgSelect: 0,
    pgIndexedRow: 0,
    path: { "supervisor-lane-start": 1 },
  },
};

/** A component's pin: the largest allowed ratio of its p50 and p99 to the CPU probe's. */
export interface Pin {
  p50: number | null;
  p99: number | null;
}

/**
 * Each pin is the ratio measured on the reference host × {@link PIN_FACTOR}, set by the code PR's
 * coordinator ruling: the load2 calibration of 2026-12-19 (2,000 samples per component, CPU probe
 * p50 37.61 ms; measured ratio × 1.2; coordinator ruling). Every pin is set, so a formal run
 * passes the pin gate only within them.
 */
export const PINS: Readonly<Record<PathComponent, Pin>> = {
  preflight: { p50: 5.1466e-4, p99: 1.7033e-3 },
  admission: { p50: 5.297e-4, p99: 2.0748e-3 },
  "frame-coding": { p50: 1.7552e-4, p99: 5.5854e-4 },
  "kv-handler": { p50: 6.5218e-5, p99: 3.1345e-4 },
  "net-handler": { p50: 1.3002e-4, p99: 1.2731e-3 },
  "multiplexer-borrow": { p50: 1.7447e-4, p99: 8.2867e-4 },
  "grant-check": { p50: 3.1875e-4, p99: 6.7244e-4 },
  "config-fingerprint": { p50: 8.6946e-5, p99: 1.4407e-4 },
  "supervisor-lane-start": { p50: 1.5358e-3, p99: 4.6832e-3 },
};

/** A pin is the reference-measured ratio times this. */
export const PIN_FACTOR = 1.2;

/** The validity, sample and verdict constants of the spec, all part of the pinned hash. */
export const RULES = {
  /** A window's control member p95 may rise at most this much over the first step's control. */
  controlRise: 0.2,
  /** The pin of the host's CPU pressure (`some`, averaged over the control arm only). */
  cpuPressure: 0.1,
  /** The pin of the post-run recalibration: no p50 may move more than this. */
  recalibrationDrift: 0.2,
  /** Idle chain samples per kind, CPU probe and `path` samples per component. */
  idleChainSamples: 2_000,
  cpuSamples: 2_000,
  cpuProbeRounds: 1_000,
  cpuProbeBytes: 64 * 1024,
  pathSamples: 2_000,
  pathWarmup: 500,
  /** Lane start probe samples, at least. */
  laneStartSamples: 100,
  /** Loaded chain samples a window needs per kind, and the number the probe rate plans for. */
  loadedChainFloor: 1_000,
  loadedChainPlan: 1_100,
  /** The loaded probe's minimum rate, probe calls per second. */
  minProbeRate: 5,
  /** The chain probe's `ipc` and `unix` frame size. */
  frameBytes: 256,
  /** Rows of the PostgreSQL calibration table read by primary key. */
  calibrationRows: 100_000,
  /** Isolated and control samples a window needs: warm p99 and cold p99. */
  warmP99Floor: 1_000,
  coldP99Floor: 100,
  /** Leak check: at most this much above the window's start, this long after the burst ends. */
  leakRise: 0.1,
  leakDelayMs: 30_000,
  /** A tail whose own time is at least this share of its excess is our own. */
  ownShare: 0.5,
  /** A tail whose stages account for less than this share of its duration is unattributed. */
  stageCoverage: 0.9,
  /**
   * `T_c` and the tail attribution come from one traced sub-window per step (coordinator ruling
   * on #2287, 2026-12-19), at the step's steady load before the untraced verdict windows, both
   * arms traced alike: it runs until every tail row (warm, cold, first delta) has this many tail
   * samples...
   */
  tracedTails: 50,
  /** ...or this long at most; past it the attribution is partial. */
  tracedWindowMaxMs: 300_000,
  /**
   * A lane-count rise is no leak when every extra lane is a recorded `pressure` start and the
   * count is back at the window's start within the idle reap interval after the load stops, plus
   * this much for the reaper's timer and the container stop. Every step asserts that each
   * observed idle reap (the reaper's tick to the container gone) is below it.
   */
  laneStopGraceMs: 10_000,
  /** The functional revocation step of a `capacity` round: replicas on the same host. */
  revocationReplicas: 2,
} as const;

/** Canonical JSON: object keys sorted, so the hash does not depend on declaration order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The SHA-256 of the inventory, the pins and the rule constants. */
export function expectationRulesHash(): string {
  return sha256(canonicalJson({ inventory: INVENTORY, pins: PINS, pinFactor: PIN_FACTOR, RULES }));
}

/** The components a kind runs, with their multiplicity. */
export function componentsOf(kind: ExpectationKind): Array<[PathComponent, number]> {
  return PATH_COMPONENTS.flatMap((c) => {
    const m = INVENTORY[kind].path[c] ?? 0;
    return m > 0 ? [[c, m] as [PathComponent, number]] : [];
  });
}

/** The components any kind runs: every one of them needs a benchmark. */
export function inventoryComponents(): PathComponent[] {
  return PATH_COMPONENTS.filter((c) =>
    EXPECTATION_KINDS.some((k) => (INVENTORY[k].path[c] ?? 0) > 0),
  );
}

/**
 * The loaded chain probe's rate per kind over a window: 1,100 planned samples, never fewer than 5
 * probe calls per second (a 1 min burst window needs about 19).
 */
export function probeRate(windowMs: number): number {
  const seconds = windowMs / 1_000;
  if (!(seconds > 0)) return RULES.minProbeRate;
  return Math.max(RULES.minProbeRate, Math.ceil(RULES.loadedChainPlan / seconds));
}

// ---------------------------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------------------------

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
  const components = inventoryComponents().map((component): ComponentCalibration => {
    const pin = pins[component];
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
    const ratio = (value: number | null, base: number | null) =>
      value === null || base === null || base <= 0 ? null : value / base;
    const ratioP50 = ratio(summary.p50, cpu.p50);
    const ratioP99 = ratio(summary.p99, cpu.p99);
    let status: ComponentCalibration["status"];
    if (pin.p50 === null || pin.p99 === null) {
      status = gate ? "pin unset" : "pin unset (gate not applied)";
      if (gate) reasons.push(`pin unset: ${component}`);
    } else if (ratioP50 === null || ratioP99 === null || ratioP50 > pin.p50 || ratioP99 > pin.p99) {
      // a ci or self-test run with a pin still unset reports the ratios without the gate
      status = gate ? "above pin" : "above pin (gate not applied)";
      if (gate) reasons.push(`path ${component}: ratio above its pin`);
    } else status = "within pin";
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
  });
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
    const c = row.name.slice("path ".length) as PathComponent;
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

// ---------------------------------------------------------------------------------------------
// Formula
// ---------------------------------------------------------------------------------------------

export interface ExpectationTerm {
  component: PathComponent;
  m: number;
  p50: number | null;
  product: number | null;
}

export interface Expectation {
  kind: ExpectationKind;
  /** The loaded chain samples of the window (lane start: the lane start probe). */
  chain: { count: number; q95: number | null; q99: number | null; samplesSha256: string };
  path: { terms: ExpectationTerm[]; total: number | null };
  e95: number | null;
  e99: number | null;
  /** Set when E cannot be computed: the kind's rows are no data, judged a miss. */
  noData?: string;
}

/**
 * `E_q(x, W) = Q_q(chain_x under W's control load) + Σ_c m_c(x) · p50_c`. `Q_q` is the empirical
 * (nearest-rank) quantile of the window's loaded chain samples, or of the lane start probe for
 * lane start. No other term, factor or margin.
 */
export function computeExpectation(
  kind: ExpectationKind,
  chainSamples: readonly number[],
  pathSamples: Partial<Record<PathComponent, readonly number[]>>,
): Expectation {
  const sorted = chainSamples.filter(Number.isFinite).sort((a, b) => a - b);
  return withPath(
    {
      kind,
      chain: {
        count: sorted.length,
        q95: percentile(sorted, 95),
        q99: percentile(sorted, 99),
        samplesSha256: sha256(canonicalJson(sorted)),
      },
      path: { terms: [], total: null },
      e95: null,
      e99: null,
    },
    pathStats(pathSamples as Calibration["path"]),
  );
}

/**
 * A window's E for every kind, as the run seals it before the isolated arm: the chain kinds from
 * the window's loaded chain samples of the control arm, lane start from the calibration's lane
 * start probe, each with the calibration's path values. The run and the scale400 admission (which
 * recomputes E from the recorded inputs, never trusting the sealed values) both call this.
 */
export function windowExpectations(
  loaded: ReadonlyArray<{ kind: ChainKind; ms: number }>,
  calibration: Pick<Calibration, "path" | "laneStart">,
): Expectation[] {
  return [
    ...CHAIN_KINDS.map((kind) =>
      computeExpectation(
        kind,
        loaded.filter((sample) => sample.kind === kind).map((sample) => sample.ms),
        calibration.path,
      ),
    ),
    computeExpectation("lane-start", calibration.laneStart ?? [], calibration.path),
  ];
}

/**
 * A calibration reason a path variant judges again rather than voiding the run (a component's
 * ratio above its pin); every other reason of the calibration before the run voids it.
 */
export const ratioAbovePin = (reason: string) => /^path [a-z-]+: ratio above its pin$/.test(reason);

/**
 * The same expectation with other path values (a {@link PathVariant}): the chain quantiles are
 * the window's, only the path term is computed again.
 */
export function withPath(expectation: Expectation, stats: PathStats): Expectation {
  const { kind, chain } = expectation;
  const floor = kind === "lane-start" ? RULES.laneStartSamples : RULES.loadedChainFloor;
  const terms = componentsOf(kind).map(([component, m]): ExpectationTerm => {
    const p50 = stats[component]?.p50 ?? null;
    return { component, m, p50, product: p50 === null ? null : m * p50 };
  });
  const missing = terms.filter((t) => t.product === null).map((t) => t.component);
  const total = missing.length > 0 ? null : terms.reduce((sum, t) => sum + (t.product ?? 0), 0);
  const noData =
    chain.count < floor
      ? `${chain.count} ${kind === "lane-start" ? "lane start probe" : "loaded chain"} samples, fewer than ${floor}`
      : missing.length > 0
        ? `no path p50 for ${missing.join(", ")}`
        : undefined;
  const plus = (q: number | null) => (noData || q === null || total === null ? null : q + total);
  return {
    kind,
    chain,
    path: { terms, total },
    e95: plus(chain.q95),
    e99: plus(chain.q99),
    ...(noData && { noData }),
  };
}

/** A window's expectations, sealed before its isolated arm starts. */
export interface SealedExpectations {
  window: string;
  writtenAt: string;
  rulesSha256: string;
  calibrationSha256: string;
  expectations: Expectation[];
  /** SHA-256 of the canonical JSON of every field above. */
  sha256: string;
}

export function sealExpectations(body: Omit<SealedExpectations, "sha256">): SealedExpectations {
  return { ...body, sha256: sha256(canonicalJson(body)) };
}

/** Whether a sealed record is unchanged since it was written. */
export function verifySeal(sealed: SealedExpectations): boolean {
  const { sha256: digest, ...body } = sealed;
  return sha256(canonicalJson(body)) === digest;
}

// ---------------------------------------------------------------------------------------------
// Validity
// ---------------------------------------------------------------------------------------------

/**
 * A step whose idle reap took the lane stop grace or longer (ruling on #2287): the grace the leak
 * check relies on did not hold, so the step is invalid, like a saturated host, and is run again.
 */
export const LANE_STOP_INVALID = "invalid: lane stop over grace";

export interface WindowValidity {
  status: "valid" | "invalid: host saturated" | typeof LANE_STOP_INVALID | "no data";
  controlRise: number | null;
  cpuPressure: number | null;
  reason?: string;
}

/** CPU pressure (`some`) averaged over an interval, from two `total` readings in µs. */
export function averagePressure(
  start: { at: number; totalUs: number } | null,
  end: { at: number; totalUs: number } | null,
): number | null {
  if (!start || !end || !(end.at > start.at)) return null;
  return Math.max(0, end.totalUs - start.totalUs) / ((end.at - start.at) * 1_000);
}

/**
 * A step or window is `invalid: host saturated` when its control member p95 rose more than 20%
 * over the first step's control, or the CPU pressure of its control arm is above its pin. It is
 * {@link LANE_STOP_INVALID} when it is not saturated and an idle reap took the lane stop grace or
 * longer (`laneStopMs`, the longest). Unreadable pressure is no data, judged a miss.
 */
export function windowValidity(input: {
  controlP95: number | null;
  firstControlP95: number | null;
  cpuPressure: number | null;
  /** The step's longest idle reap when it reached the grace; absent when every one was below. */
  laneStopMs?: number;
}): WindowValidity {
  const { controlP95, firstControlP95, cpuPressure } = input;
  const controlRise =
    controlP95 === null || firstControlP95 === null || firstControlP95 <= 0
      ? null
      : controlP95 / firstControlP95 - 1;
  const saturated =
    (controlRise !== null && controlRise > RULES.controlRise) ||
    (cpuPressure !== null && cpuPressure > RULES.cpuPressure);
  if (input.laneStopMs !== undefined && !saturated)
    return {
      status: LANE_STOP_INVALID,
      controlRise,
      cpuPressure,
      reason: `an idle reap took ${input.laneStopMs.toFixed(0)} ms from the reaper's tick to the container gone, not below the ${RULES.laneStopGraceMs / 1000} s grace`,
    };
  if (cpuPressure === null)
    return { status: "no data", controlRise, cpuPressure, reason: "CPU pressure unreadable" };
  if (controlRise === null)
    return { status: "no data", controlRise, cpuPressure, reason: "no control member p95" };
  if (controlRise > RULES.controlRise)
    return {
      status: "invalid: host saturated",
      controlRise,
      cpuPressure,
      reason: `control p95 rose ${(controlRise * 100).toFixed(1)}% over the first step's`,
    };
  if (cpuPressure > RULES.cpuPressure)
    return {
      status: "invalid: host saturated",
      controlRise,
      cpuPressure,
      reason: `control-arm CPU pressure ${(cpuPressure * 100).toFixed(1)}% above its pin`,
    };
  return { status: "valid", controlRise, cpuPressure };
}

// ---------------------------------------------------------------------------------------------
// Verdict parts
// ---------------------------------------------------------------------------------------------

/**
 * Resources at the window's start and 30 s after the burst ends; null: not measured. The lanes'
 * heap after GC is report-only (#1519 ruling) and not among them.
 */
export interface LeakMetrics {
  kernelHeapAfterGcBytes: number | null;
  kernelHandles: number | null;
  lanes: number | null;
  pgBackends: number | null;
}

export interface LeakCheck {
  status: "pass" | "leak" | "no data";
  rows: Array<{
    metric: keyof LeakMetrics;
    start: number | null;
    after: number | null;
    over: boolean | null;
    /** Set on a lane-count rise: why it is or is not a leak. */
    note?: string;
  }>;
}

/**
 * What explains a lane-count rise (coordinator ruling on the 4.3a gate round, 2026-12-19): the
 * `pressure` lane starts recorded from the window's start to the leak reading, and the lane count
 * the harness waited for after the load stopped, bounded by the idle reap interval.
 */
export interface LaneRise {
  pressureStarts: number;
  /** The last lane count read while waiting, and when, in ms after the load stopped. */
  reaped: { lanes: number | null; afterMs: number };
  /** The run's `idleReapMs`; the bound is this plus {@link RULES.laneStopGraceMs}. */
  idleReapMs: number;
}

/**
 * How long after the load stopped the harness waits for a risen lane count to come back: the idle
 * reap interval plus the reaper's grace. A harness self-test takes its scale's share, like the leak
 * wait, so it never waits a full reap interval; its expectations are no data anyway.
 */
export function laneReapWaitMs(idleReapMs: number, scale = 1): number {
  return (idleReapMs + RULES.laneStopGraceMs) * scale;
}

/**
 * No leak: every metric 30 s after the burst is at most 10% above the window's start. A lane-count
 * rise above that is no leak only when every extra lane is a recorded pressure start and the count
 * was back at the window's start within the idle reap interval after the load stopped (plus the
 * reaper's grace); heap, handles and PostgreSQL backends have no such exception.
 */
export function leakCheck(start: LeakMetrics, after: LeakMetrics, rise?: LaneRise): LeakCheck {
  const rows = (Object.keys(start) as (keyof LeakMetrics)[]).map((metric) => {
    const a = start[metric];
    const b = after[metric];
    const over = a === null || b === null ? null : b > a * (1 + RULES.leakRise);
    if (metric !== "lanes" || over !== true || a === null || b === null)
      return { metric, start: a, after: b, over };
    const extra = b - a;
    const bound = (rise?.idleReapMs ?? 0) + RULES.laneStopGraceMs;
    if (!rise) return { metric, start: a, after: b, over, note: "no lane start record" };
    if (extra > rise.pressureStarts)
      return {
        metric,
        start: a,
        after: b,
        over,
        note: `${extra} extra lanes, ${rise.pressureStarts} pressure starts`,
      };
    const { lanes, afterMs } = rise.reaped;
    if (lanes === null || lanes > a || afterMs > bound)
      return {
        metric,
        start: a,
        after: b,
        over,
        note: `not back at ${a} within ${bound / 1000} s of the load stopping (${lanes ?? "unread"} at ${(afterMs / 1000).toFixed(1)} s)`,
      };
    return {
      metric,
      start: a,
      after: b,
      over: false,
      note: `${extra} pressure lane(s), back at ${lanes} ${(afterMs / 1000).toFixed(1)} s after the load stopped`,
    };
  });
  const status = rows.some((r) => r.over === null)
    ? "no data"
    : rows.some((r) => r.over)
      ? "leak"
      : "pass";
  return { status, rows };
}

export interface PathStageRow {
  component: PathComponent;
  m: number;
  /**
   * Median of T_c over the window's isolated samples of the kind; null when not traced. For the
   * net handler its own work, the upstream's time excluded.
   */
  median: number | null;
  /**
   * The net handler only (ruling on #2287): the median of the upstream's time its T_c excludes,
   * reported as its own external stage so the handler's time still sums; null when not measured.
   */
  externalMedian?: number | null;
  /** L_c = m_c · p99_c. */
  limit: number | null;
  status: "pass" | "above L_c" | "no data";
}

/**
 * `T_c` is component `c`'s stage time in one isolated call, its thread's schedstat wait over the
 * stage subtracted; the row misses when the median of `T_c` is above `L_c = m_c · p99_c`.
 */
export function pathStageCheck(
  kind: ExpectationKind,
  stageTimes: Partial<Record<PathComponent, readonly number[]>>,
  path: PathStats,
  netExternal?: readonly number[],
): { status: "pass" | "miss" | "no data"; rows: PathStageRow[] } {
  const medianOf = (times: readonly number[] | undefined) =>
    times && times.length > 0 ? summarize(times).p50 : null;
  const rows = componentsOf(kind).map(([component, m]): PathStageRow => {
    const p99 = path[component]?.p99 ?? null;
    const limit = p99 === null ? null : m * p99;
    const median = medianOf(stageTimes[component]);
    const status =
      median === null || limit === null ? "no data" : median > limit ? "above L_c" : "pass";
    return {
      component,
      m,
      median,
      limit,
      status,
      ...(component === "net-handler" && { externalMedian: medianOf(netExternal) }),
    };
  });
  const status = rows.some((r) => r.status === "no data")
    ? "no data"
    : rows.some((r) => r.status === "above L_c")
      ? "miss"
      : "pass";
  return { status, rows };
}

export interface Interval {
  start: number;
  end: number;
}

/** The own-time sources, in the spec's fixed order. */
export const OWN_SOURCES = ["gc", "stalls", "throttled", "waits", "path"] as const;
export type OwnSource = (typeof OWN_SOURCES)[number];

/**
 * A source as intervals on the call's clock, or as a duration without a position (the lane's
 * `throttled_usec` delta, a path stage's time above `L_c`). Null: not measured for this call.
 */
export type SourceTime = { intervals: Interval[] } | { ms: number } | null;

export interface TailCall {
  id: string;
  start: number;
  end: number;
  sources: Record<OwnSource, SourceTime>;
  /**
   * The upstream's own time the net handler's T_c excludes (ruling on #2287: a model stream's
   * wait for the upstream's headers and its body reads, a connector call's fake MCP server time),
   * reported beside the own-time sources; null when the call has none measured.
   */
  externalMs: number | null;
  /** Time of the call covered by its traced stages. */
  stagesMs: number | null;
}

export interface TailRow {
  id: string;
  durationMs: number;
  excessMs: number;
  own: Record<OwnSource, number | null>;
  ownMs: number | null;
  externalMs: number | null;
  verdict: "external" | "own" | "unattributed";
  note?: string;
}

export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const i of sorted) {
    const last = merged.at(-1);
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else merged.push({ ...i });
  }
  return merged;
}

export const intervalLength = (intervals: readonly Interval[]) =>
  intervals.reduce((sum, i) => sum + (i.end - i.start), 0);

export function clip(intervals: readonly Interval[], window: Interval): Interval[] {
  return intervals.flatMap((i) => {
    const start = Math.max(i.start, window.start);
    const end = Math.min(i.end, window.end);
    return end > start ? [{ start, end }] : [];
  });
}

/**
 * Kernel lock waits and the lanes' heap after GC are report-only, never verdict inputs (#1519
 * ruling). That does not relax the verdict: a tail whose time sits in an unmeasured lock wait is
 * not attributed to a known stage, so its stage coverage falls below 90% and it is unattributed,
 * which still misses the row.
 *
 * Attributes one tail sample. Its own time is the union of the sources within the call, taken in
 * the fixed order: each source counts only time no earlier source covered (a positionless
 * duration counts against the time still uncovered). Own time at least 50% of the excess is our
 * own; stages covering less than 90% of the duration, or a source not measured, is unattributed.
 * Either misses the row.
 */
export function attributeTail(call: TailCall, medianMs: number): TailRow {
  const durationMs = call.end - call.start;
  const excessMs = durationMs - medianMs;
  const window = { start: call.start, end: call.end };
  const own = Object.fromEntries(OWN_SOURCES.map((s) => [s, null])) as Record<
    OwnSource,
    number | null
  >;
  let covered: Interval[] = [];
  let positionless = 0;
  const missing: OwnSource[] = [];
  for (const source of OWN_SOURCES) {
    const time = call.sources[source];
    if (time === null) {
      missing.push(source);
      continue;
    }
    const before = intervalLength(covered) + positionless;
    if ("intervals" in time) {
      covered = mergeIntervals([...covered, ...clip(time.intervals, window)]);
      own[source] = Math.max(0, intervalLength(covered) + positionless - before);
    } else {
      const free = Math.max(0, durationMs - before);
      const add = Math.min(Math.max(0, time.ms), free);
      positionless += add;
      own[source] = add;
    }
  }
  const ownMs = missing.length > 0 ? null : intervalLength(covered) + positionless;
  const base = { id: call.id, durationMs, excessMs, own, ownMs, externalMs: call.externalMs };
  if (missing.length > 0)
    return { ...base, verdict: "unattributed", note: `not measured: ${missing.join(", ")}` };
  if (call.stagesMs === null || call.stagesMs < RULES.stageCoverage * durationMs)
    return {
      ...base,
      verdict: "unattributed",
      note:
        call.stagesMs === null
          ? "stages not traced"
          : `stages cover ${((call.stagesMs / durationMs) * 100).toFixed(1)}%`,
    };
  if (ownMs !== null && excessMs > 0 && ownMs >= RULES.ownShare * excessMs)
    return { ...base, verdict: "own" };
  return { ...base, verdict: "external" };
}

/** The tail samples of an arm in a window: at or above its p99. */
export function tailCut(durations: readonly number[]): number | null {
  return percentile(
    [...durations].sort((a, b) => a - b),
    99,
  );
}

export type LatencyStatus = "PASS" | "MISS" | "invalid: host saturated" | typeof LANE_STOP_INVALID;

export interface LatencyVerdict {
  status: LatencyStatus;
  /** The judged limit, E_q; null when it could not be computed. */
  expectation: number | null;
  reasons: string[];
  /** Why a row passed without E (nothing added). */
  note?: string;
}

/**
 * A latency row of a window. It is judged only when the calibration is usable, the window valid
 * and E computed; then it passes when the added quantile is at most E_q, the sample floors hold,
 * no leak, the path stages are within L_c and no tail sample is ours or unattributed. An invalid
 * window is never a pass.
 */
export function judgeLatency(input: {
  quantile: "p95" | "p99";
  added: number | null;
  expectation: Expectation | undefined;
  calibration: { usable: boolean; reasons: string[] };
  validity: WindowValidity;
  floors?: { isolated: number; control: number; minimum: number };
  leak: LeakCheck["status"];
  pathStages: "pass" | "miss" | "no data";
  tails: readonly Pick<TailRow, "verdict">[];
  /**
   * The row passes when isolation added nothing: a measured added value at or below zero (the
   * model first delta, coordinator ruling on the 4.3a gate round). E, the calibration, `T_c` and
   * the tails explain added time, so none of them is needed; the window's validity, its sample
   * floors and the leak check still apply.
   */
  nothingAddedPasses?: boolean;
}): LatencyVerdict {
  const e = input.expectation
    ? input.quantile === "p95"
      ? input.expectation.e95
      : input.expectation.e99
    : null;
  if (input.validity.status === "invalid: host saturated")
    return {
      status: "invalid: host saturated",
      expectation: e,
      reasons: [input.validity.reason ?? "host saturated"],
    };
  if (input.validity.status === LANE_STOP_INVALID)
    return {
      status: LANE_STOP_INVALID,
      expectation: e,
      reasons: [input.validity.reason ?? "lane stop over grace"],
    };
  if (input.nothingAddedPasses && input.added !== null && input.added <= 0) {
    const reasons: string[] = [];
    if (input.floors) {
      const { isolated, control, minimum } = input.floors;
      if (isolated < minimum || control < minimum)
        reasons.push(
          `no data: isolated N=${isolated}, control N=${control}, fewer than ${minimum}`,
        );
    }
    if (input.leak !== "pass") reasons.push(input.leak === "leak" ? "leak" : "no data: leak check");
    return reasons.length === 0
      ? {
          status: "PASS",
          expectation: e,
          reasons: [],
          note: "nothing added: isolated at or below the control",
        }
      : { status: "MISS", expectation: e, reasons };
  }
  const reasons: string[] = [];
  if (!input.calibration.usable)
    reasons.push(`no data: calibration (${input.calibration.reasons.join("; ")})`);
  if (input.validity.status === "no data")
    reasons.push(`no data: validity (${input.validity.reason ?? "unknown"})`);
  if (!input.expectation) reasons.push("no data: no expectation");
  else if (input.expectation.noData) reasons.push(`no data: ${input.expectation.noData}`);
  if (input.floors) {
    const { isolated, control, minimum } = input.floors;
    if (isolated < minimum || control < minimum)
      reasons.push(`no data: isolated N=${isolated}, control N=${control}, fewer than ${minimum}`);
  }
  if (input.added === null) reasons.push("no data: no measured added value");
  else if (e !== null && input.added > e) reasons.push("added value above E");
  if (input.leak !== "pass") reasons.push(input.leak === "leak" ? "leak" : "no data: leak check");
  if (input.pathStages !== "pass")
    reasons.push(input.pathStages === "miss" ? "T_c above L_c" : "no data: T_c");
  const own = input.tails.filter((t) => t.verdict === "own").length;
  const unattributed = input.tails.filter((t) => t.verdict === "unattributed").length;
  if (own > 0) reasons.push(`${own} tail sample(s) our own`);
  if (unattributed > 0) reasons.push(`${unattributed} tail sample(s) unattributed`);
  return { status: reasons.length === 0 ? "PASS" : "MISS", expectation: e, reasons };
}

/** The tail samples of each kind (at or above its p99), the traced sub-window's stop condition. */
export function tailCount(durations: readonly number[]): number {
  const cut = tailCut(durations);
  return cut === null ? 0 : durations.filter((ms) => ms >= cut).length;
}

/**
 * The lane stop check of a step (coordinator ruling on #2287): the longest observed idle reap,
 * from the reaper's tick to the container gone, must be below {@link RULES.laneStopGraceMs};
 * otherwise the step is invalid, never silently leak-free. Null when no lane was reaped.
 */
export function laneStopCheck(stops: ReadonlyArray<{ reapedAt: number; goneAt: number }>): {
  maxMs: number | null;
  count: number;
  ok: boolean;
} {
  const durations = stops.map((s) => Math.max(0, s.goneAt - s.reapedAt));
  const maxMs = durations.length === 0 ? null : Math.max(...durations);
  return { maxMs, count: durations.length, ok: maxMs === null || maxMs < RULES.laneStopGraceMs };
}
