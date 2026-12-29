import { createHash } from "node:crypto";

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

function compareKey(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Canonical JSON: object keys sorted, so the hash does not depend on declaration order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => compareKey(a, b));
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
