import type { Sample } from "./driver.js";
import {
  attributeTail,
  type CalibrationCheck,
  clip,
  componentsOf,
  type DriftRow,
  type Expectation,
  type ExpectationKind,
  intervalLength,
  judgeLatency,
  type LatencyVerdict,
  type LeakCheck,
  mergeIntervals,
  type PathComponent,
  type PathStats,
  type PathVariant,
  pathStageCheck,
  RULES,
  type SealedExpectations,
  type SourceTime,
  type TailRow,
  tailCount,
  tailCut,
  type WindowValidity,
  withPath,
} from "./expectation.js";
import type { Budgets } from "./profile.js";
import type { BudgetResult } from "./report.js";
import { summarize } from "./stats.js";

/**
 * Applies the hardware-derived expectations (`expectation.ts`) to a run's measurements: the
 * per-call stage times `T_c`, the tail table and the latency rows of each window.
 */

/** The isolated samples of a kind, with the duration the kind judges. */
export function kindSamples(
  samples: readonly Sample[],
  kind: ExpectationKind,
): Array<{ sample: Sample; ms: number }> {
  return samples.flatMap((sample) => {
    if (!sample.ok || sample.principal !== "member") return [];
    if (kind === "warm" && sample.workload === "connector" && sample.kind === "warm")
      return [{ sample, ms: sample.latencyMs }];
    if (kind === "cold" && sample.workload === "connector" && sample.kind === "cold")
      return [{ sample, ms: sample.latencyMs }];
    if (
      kind === "first-delta" &&
      sample.workload === "model" &&
      sample.kind === "warm" &&
      sample.firstDeltaMs !== undefined
    )
      return [{ sample, ms: sample.firstDeltaMs }];
    return [];
  });
}

type Stage = NonNullable<NonNullable<Sample["kernel"]>["stages"]>[number];

/** A stage's time without the thread's run-queue wait over it (schedstat; Linux only). */
const ownTime = (stage: Stage) =>
  Math.max(0, stage.endedAt - stage.startedAt - (stage.waitMs ?? 0));

/** Spans merged where they overlap, in start order. */
function mergeSpans<T extends { startedAt: number; endedAt: number }>(
  spans: readonly T[],
): Array<{ startedAt: number; endedAt: number; members: T[] }> {
  const merged: Array<{ startedAt: number; endedAt: number; members: T[] }> = [];
  for (const span of [...spans].sort((a, b) => a.startedAt - b.startedAt)) {
    const last = merged.at(-1);
    if (last && span.startedAt < last.endedAt) {
      last.endedAt = Math.max(last.endedAt, span.endedAt);
      last.members.push(span);
    } else merged.push({ startedAt: span.startedAt, endedAt: span.endedAt, members: [span] });
  }
  return merged;
}

/**
 * The stage's own PostgreSQL round trips inside it: external, the chain probe's. A round trip
 * tagged with another stage (a cold call's policy read, which runs during its grant check, #2308)
 * is that stage's and never subtracted here, so the enclosing stage is not understated. Own round
 * trips that overlap count once.
 */
function queriesIn(sample: Sample, stage: Stage): number {
  const inside = (sample.kernel?.kernelQueries ?? []).flatMap((q) =>
    q.endedAt === null ||
    q.stage !== undefined ||
    q.startedAt < stage.startedAt ||
    q.endedAt > stage.endedAt
      ? []
      : [{ startedAt: q.startedAt, endedAt: q.endedAt }],
  );
  return mergeSpans(inside).reduce((sum, span) => sum + span.endedAt - span.startedAt, 0);
}

/**
 * The time of nested stages, overlapping ones counted once: each merged span less its members'
 * run-queue waits. A lone stage is its {@link ownTime}. Subtracting every member's wait keeps the
 * span no longer than the stages' own time, so the parent's own time is never understated.
 */
function nestedTime(stages: readonly Stage[]): number {
  return mergeSpans(stages).reduce(
    (sum, span) =>
      sum +
      Math.max(
        0,
        span.endedAt - span.startedAt - span.members.reduce((w, m) => w + (m.waitMs ?? 0), 0),
      ),
    0,
  );
}

/** The preflight's nested stages that are a wait, external or another component's time. */
const PREFLIGHT_NESTED = ["preflight-slot", "config-resolution", "policy-read"] as const;

/**
 * Component `c`'s stage time `T_c` in one traced call: the kernel trace's stages of `c` (#1519),
 * summed over the call, each without the thread's schedstat run-queue wait over it, and without
 * the external time the chain probe carries (the kernel's own PostgreSQL round trips, the Redis
 * commands, the upstream's time). Off Linux the wait is unavailable and not subtracted (an upper
 * bound). The cheap stamps (frame coding, the multiplexer borrow's own work around its prelude's
 * PostgreSQL round trip, the config fingerprint) carry no wait. Frame coding adds the child's own
 * encodes and decodes of the call's frames, as its peer reported them. A model stream's stages count up
 * to its first delta. Undefined when the call carries no such stage, and for the supervisor's
 * lane start (a lane start sample, not a call).
 */
export function stageTime(sample: Sample, component: PathComponent): number | undefined {
  const kernel = sample.kernel;
  if (!kernel) return undefined;
  // a model stream's path to its first delta (the first-delta inventory), not its later deltas
  const firstDeltaAt =
    sample.workload === "model" &&
    sample.firstDeltaMs !== undefined &&
    sample.replicaAcceptedAt !== undefined
      ? sample.replicaAcceptedAt + sample.firstDeltaMs
      : undefined;
  const stages = (kernel.stages ?? []).filter(
    (s) => firstDeltaAt === undefined || s.endedAt <= firstDeltaAt,
  );
  const of = (name: Stage["stage"]) => stages.filter((s) => s.stage === name);
  const sum = (list: readonly Stage[], time: (s: Stage) => number = ownTime) =>
    list.length === 0 ? undefined : list.reduce((total, s) => total + time(s), 0);
  const withoutQueries = (s: Stage) => Math.max(0, ownTime(s) - queriesIn(sample, s));
  const cold = sample.kind === "cold";
  switch (component) {
    case "preflight": {
      const total = sum(of("preflight"));
      if (total === undefined) return undefined;
      // the slot's queue wait, the config resolution, the policy read and (cold) the grant check
      // are another component's, a wait or external
      const nested = [...PREFLIGHT_NESTED, ...(cold ? (["grant-check"] as const) : [])];
      // a cold policy read overlaps its grant check (#2308): their span counts once
      const inner = nestedTime(nested.flatMap((name) => of(name)));
      return Math.max(0, total - inner);
    }
    case "grant-check":
      return sum(of("grant-check"), withoutQueries);
    case "admission":
      return sum(of("admission"));
    case "kv-handler": {
      const total = sum(of("kv-handler"));
      // the Redis round trips are the in-process control's too
      return total === undefined || !kernel.io ? undefined : Math.max(0, total - kernel.io.redisMs);
    }
    case "net-handler": {
      // its own work: the upstream's own time is its own external stage (netExternalMs)
      const total = sum(of("net-handler"));
      const external = netExternalMs(sample);
      return total === undefined || external === undefined
        ? undefined
        : Math.max(0, total - external);
    }
    case "frame-coding": {
      // both sides of the pipe, with no halving factor (ruling on #2287): the kernel's stamps and
      // the child's own report (to its first record for a model stream); without the child's
      // report the call has no frame coding time
      const own = sum(of("frame-coding"));
      const child = kernel.childFrameCoding;
      const childMs = firstDeltaAt === undefined ? child?.ms : child?.firstDataMs;
      return own === undefined || childMs === undefined ? undefined : own + childMs;
    }
    case "multiplexer-borrow":
      return sum(of("multiplexer-borrow"));
    case "config-fingerprint":
      return sum(of("config-fingerprint"));
    default:
      return undefined;
  }
}

/**
 * The upstream's own time a call's net handler stage excludes (ruling on #2287), its own external
 * stage: for a model stream the wait for the upstream's headers and its body reads (the read
 * handler's own work is in neither, so the handler's own work is a lower bound), for a connector
 * call the fake MCP server's recorded time. Undefined when not measured.
 */
export function netExternalMs(sample: Sample): number | undefined {
  if (sample.workload === "model") {
    const net = sample.kernel?.net;
    return net ? net.headersMs + net.bodyReadMs : undefined;
  }
  return sample.mcp?.serverMs;
}

/** The net external time of the kind's calls whose net handler has a T_c. */
export function netExternalTimes(samples: readonly Sample[], kind: ExpectationKind): number[] {
  return kindSamples(samples, kind).flatMap(({ sample }) => {
    const external = netExternalMs(sample);
    return external === undefined || stageTime(sample, "net-handler") === undefined
      ? []
      : [external];
  });
}

export function stageTimes(
  samples: readonly Sample[],
  kind: ExpectationKind,
): Partial<Record<PathComponent, number[]>> {
  const calls = kindSamples(samples, kind);
  const out: Partial<Record<PathComponent, number[]>> = {};
  for (const [component] of componentsOf(kind)) {
    const times = calls.flatMap(({ sample }) => {
      const t = stageTime(sample, component);
      return t === undefined ? [] : [t];
    });
    if (times.length > 0) out[component] = times;
  }
  return out;
}

const WAIT_STAGES = ["fairQueueMs", "laneAdmissionMs"] as const;

/**
 * A traced call's lane throttling: its lane cgroup's `throttled_usec` delta over the call
 * (positionless). Null when not measured (off Linux, a lane whose cgroup was not found yet, a
 * failed read): such a tail stays unattributed.
 */
export function throttledSource(sample: Sample): SourceTime {
  const ms = sample.kernel?.laneThrottledMs;
  return ms === undefined || ms === null ? null : { ms };
}

/**
 * A traced call's GC and stall sources (#1519): the replica's GC pauses as intervals on the
 * call's clock, and as stalls the replica's event-loop stalls outside those pauses plus the
 * child's longest stall (positionless: the child reports a duration, not a position; its GC
 * pauses stop its loop, so they are in it). Null each when the call carries no such trace.
 */
export function pauseSources(sample: Sample): { gc: SourceTime; stalls: SourceTime } {
  const pauses = sample.kernel?.pauses;
  const origin = sample.replicaAcceptedAt;
  if (!pauses || origin === undefined) return { gc: null, stalls: null };
  const gc = mergeIntervals(
    pauses.gc.map((p) => ({ start: p.startedAt - origin, end: p.endedAt - origin })),
  );
  const stalls = pauses.stalls.map((p) => ({
    start: p.startedAt - origin,
    end: p.endedAt - origin,
  }));
  const window = { start: 0, end: sample.latencyMs };
  const outsideGc =
    intervalLength(mergeIntervals(clip([...stalls, ...gc], window))) -
    intervalLength(clip(gc, window));
  const child = sample.kernel?.childPause;
  return {
    gc: { intervals: gc },
    stalls: child === undefined ? null : { ms: Math.max(0, outsideGc) + child.loopMaxMs },
  };
}

/**
 * The tail table of a kind in a window: the isolated samples at or above the arm's p99, each
 * attributed (`attributeTail`) from the replica's GC pauses and stalls, the child's stall, the
 * lane's throttled time, the timed waits and the path stages over `L_c`. Kernel lock waits are
 * not timed: they are report-only and never a source, see `attributeTail`.
 */
export function tailTable(
  samples: readonly Sample[],
  kind: ExpectationKind,
  path: PathStats,
): TailRow[] {
  const calls = kindSamples(samples, kind);
  const cut = tailCut(calls.map((c) => c.ms));
  if (cut === null) return [];
  const median = summarize(calls.map((c) => c.ms)).p50 ?? 0;
  const waitMedian = Object.fromEntries(
    WAIT_STAGES.map((stage) => [
      stage,
      summarize(calls.flatMap(({ sample }) => (sample.timing ? [sample.timing[stage]] : []))).p50,
    ]),
  ) as Record<(typeof WAIT_STAGES)[number], number | null>;
  const pgWaitMedian = summarize(
    calls.flatMap(({ sample }) => (sample.kernel?.io ? [sample.kernel.io.pgWaitMs] : [])),
  ).p50;
  return calls
    .filter((c) => c.ms >= cut)
    .map(({ sample, ms }, index): TailRow => {
      const timing = sample.timing;
      // the fair queue's and lane admission's time above their medians: a wait, so not the
      // admission stage's path time too
      const queueExcess = timing
        ? WAIT_STAGES.reduce(
            (sum, stage) => sum + Math.max(0, timing[stage] - (waitMedian[stage] ?? 0)),
            0,
          )
        : 0;
      const waits: SourceTime =
        timing && sample.kernel?.io
          ? { ms: queueExcess + Math.max(0, sample.kernel.io.pgWaitMs - (pgWaitMedian ?? 0)) }
          : null;
      let pathOver = 0;
      let pathKnown = true;
      for (const [component, m] of componentsOf(kind)) {
        const traced = stageTime(sample, component);
        const t =
          traced !== undefined && component === "admission"
            ? Math.max(0, traced - queueExcess)
            : traced;
        const p99 = path[component]?.p99 ?? null;
        if (t === undefined || p99 === null) pathKnown = false;
        else pathOver += Math.max(0, t - m * p99);
      }
      const stagesMs = timing
        ? timing.preflightMs +
          timing.fairQueueMs +
          timing.laneAdmissionMs +
          timing.requestTransportMs +
          timing.childMs +
          timing.responseTransportMs
        : null;
      return attributeTail(
        {
          id: sample.diagnosticId ?? `${kind}-${index}`,
          start: 0,
          end: ms,
          sources: {
            ...pauseSources(sample),
            throttled: throttledSource(sample),
            waits,
            path: pathKnown ? { ms: pathOver } : null,
          },
          externalMs: netExternalMs(sample) ?? null,
          stagesMs,
        },
        median,
      );
    });
}

/** The kinds with a tail row (the lane start rows judge a lane start sample, not a call). */
export const TAIL_KINDS = ["warm", "cold", "first-delta"] as const;

/**
 * A traced call the child sent no frame coding report for: a lane started before tracing began
 * misses the decode of its first traced call (coordinator ruling on #2287). Its decomposition would
 * lack a component, so it is left out of `T_c` and the tails for every component, and counted.
 */
export function lacksChildCoding(sample: Sample): boolean {
  return sample.kernel != null && sample.kernel.childFrameCoding === undefined;
}

/** The samples `T_c` and the tails are taken from: every traced call with the child's report. */
export function attributableSamples(samples: readonly Sample[]): Sample[] {
  return samples.filter((sample) => !lacksChildCoding(sample));
}

/** Per tail row, the traced calls left out because the child's frame coding report is missing. */
export function childCodingGaps(
  samples: readonly Sample[],
): Record<(typeof TAIL_KINDS)[number], number> {
  return Object.fromEntries(
    TAIL_KINDS.map((kind) => [
      kind,
      kindSamples(samples, kind).filter(({ sample }) => lacksChildCoding(sample)).length,
    ]),
  ) as Record<(typeof TAIL_KINDS)[number], number>;
}

/**
 * The traced sub-window's stop condition (coordinator ruling on #2287): every tail row has
 * {@link RULES.tracedTails} tail samples among the arm's traced samples.
 */
export function tracedEnough(samples: readonly Sample[]): boolean {
  const usable = attributableSamples(samples);
  return TAIL_KINDS.every(
    (kind) => tailCount(kindSamples(usable, kind).map((c) => c.ms)) >= RULES.tracedTails,
  );
}

/** The step's traced sub-window as the report states it. */
export interface TracedWindowReport {
  durationMs: number;
  /** False: stopped at {@link RULES.tracedWindowMaxMs}, so the attribution is partial. */
  complete: boolean;
  /** Tail samples per tail row among the isolated arm's traced samples. */
  tails: Record<(typeof TAIL_KINDS)[number], number>;
  /** For information only: the control arm's warm member p95 in the sub-window and in the verdict windows. */
  controlP95: number | null;
  verdictControlP95: number | null;
}

/** The latency rows the expectation judges, and the kind and quantile each judges. */
export const LATENCY_ROWS: ReadonlyArray<{
  id: string;
  kind: ExpectationKind;
  quantile: "p95" | "p99";
  reference: (budgets: Budgets) => number;
  floor?: number;
  /** A measured added value at or below zero passes (see `judgeLatency`). */
  nothingAddedPasses?: true;
}> = [
  { id: "warm-p95", kind: "warm", quantile: "p95", reference: (b) => b.warmP95Ms },
  {
    id: "warm-p99",
    kind: "warm",
    quantile: "p99",
    reference: (b) => b.warmP99Ms,
    floor: RULES.warmP99Floor,
  },
  { id: "cold-p95", kind: "cold", quantile: "p95", reference: (b) => b.coldP95Ms },
  {
    id: "cold-p99",
    kind: "cold",
    quantile: "p99",
    reference: (b) => b.coldP99Ms,
    floor: RULES.coldP99Floor,
  },
  {
    id: "model-first-delta",
    kind: "first-delta",
    quantile: "p95",
    reference: (b) => b.modelFirstDeltaP95Ms,
    // a first delta the isolated arm delivers no later than the control adds nothing
    // (coordinator ruling on the 4.3a gate round, 2026-12-19)
    nothingAddedPasses: true,
  },
  { id: "lane-start-p95", kind: "lane-start", quantile: "p95", reference: (b) => b.laneStartP95Ms },
  { id: "lane-start-p99", kind: "lane-start", quantile: "p99", reference: (b) => b.laneStartP99Ms },
];

/**
 * Everything a latency verdict is judged from except E. Recorded in each row, so a reader (the
 * scale400 admission) replays the verdict with E it computed itself from the recorded inputs.
 */
export type LatencyInputs = Omit<Parameters<typeof judgeLatency>[0], "expectation">;

export interface ExpectationRow {
  id: string;
  kind: ExpectationKind;
  quantile: "p95" | "p99";
  measured: number | null;
  /** The 4 vCPU reference value: reported, it decides nothing. */
  reference: number;
  verdict: LatencyVerdict;
  inputs: LatencyInputs;
  /** The verdict under each path variant, when the run had one (the flip check). */
  variants?: Array<{
    name: PathVariant["name"];
    expectation: number | null;
    status: string;
    inputs: LatencyInputs;
  }>;
}

export interface ExpectationWindow {
  window: "run" | "steady" | "burst";
  sealed: SealedExpectations;
  /** The loaded chain samples of the isolated arm: recorded for symmetry, never used in E. */
  isolatedChainSamples: number;
  validity: WindowValidity;
  leak: LeakCheck;
  pathStages: Partial<Record<ExpectationKind, ReturnType<typeof pathStageCheck>>>;
  tails: Partial<Record<ExpectationKind, TailRow[]>>;
  rows: ExpectationRow[];
}

export interface ExpectationReport {
  rulesSha256: string;
  mode: "formal" | "ci";
  before: CalibrationCheck;
  after?: CalibrationCheck;
  drift?: { ok: boolean; rows: DriftRow[] };
  /**
   * The pin gate's and the drift's path variants the run was judged again with (coordinator
   * ruling on the 4.3a gate round): the components each replaced.
   */
  variants?: Array<{ name: PathVariant["name"]; components: PathComponent[] }>;
  /** Rows whose verdict a variant flipped: any makes the run no data. */
  flips?: string[];
  /** The traced sub-window `T_c` and the tails came from; absent: the windows were traced. */
  tracedWindow?: TracedWindowReport;
  /**
   * Per tail row, the traced calls left out of `T_c` and the tails because the child sent no
   * frame coding report (`lacksChildCoding`).
   */
  childCodingGaps?: Record<(typeof TAIL_KINDS)[number], number>;
  /** The step's lane stop check: the longest observed idle reap against the grace. */
  laneStop?: { maxMs: number | null; count: number; ok: boolean };
  /** False: the run is no data (calibration failed or too few samples, a drift, or a flip). */
  usable: boolean;
  reasons: string[];
  windows: ExpectationWindow[];
}

/** A row's verdict with one set of path values. */
function judgeRow(
  input: {
    window: Omit<ExpectationWindow, "rows" | "pathStages" | "tails">;
    calibration: { usable: boolean; reasons: string[] };
    isolatedSamples: readonly Sample[];
    controlSamples: readonly Sample[];
    tracedSamples?: readonly Sample[];
  },
  spec: (typeof LATENCY_ROWS)[number],
  added: number | null,
  path: PathStats,
  base: Expectation | undefined,
): {
  verdict: LatencyVerdict;
  stages: ReturnType<typeof pathStageCheck>;
  tails: TailRow[];
  inputs: LatencyInputs;
} {
  const { kind } = spec;
  // T_c and the tails come from the traced sub-window, never from the untraced verdict window,
  // and only from calls the child reported its frame coding for (counted in `childCodingGaps`)
  const traced = attributableSamples(input.tracedSamples ?? input.isolatedSamples);
  const stages = pathStageCheck(
    kind,
    stageTimes(traced, kind),
    path,
    netExternalTimes(traced, kind),
  );
  const tails = tailTable(traced, kind, path);
  const count = (samples: readonly Sample[]) => kindSamples(samples, kind).length;
  const inputs: LatencyInputs = {
    quantile: spec.quantile,
    added,
    calibration: input.calibration,
    validity: input.window.validity,
    ...(spec.floor !== undefined && {
      floors: {
        isolated: count(input.isolatedSamples),
        control: count(input.controlSamples),
        minimum: spec.floor,
      },
    }),
    leak: input.window.leak.status,
    pathStages: stages.status,
    tails,
    ...(spec.nothingAddedPasses && { nothingAddedPasses: true }),
  };
  const verdict = judgeLatency({ ...inputs, expectation: base && withPath(base, path) });
  return { verdict, stages, tails, inputs };
}

/** A latency row's target once judged against E; the 4 vCPU reference value is text only. */
export function expectationTarget(quantile: "p95" | "p99", e: number | null, limit: number) {
  return `<= E_${quantile.slice(1)} ${e === null ? "(n/a)" : `${e.toFixed(2)} ms`} (4 vCPU reference ${limit} ms)`;
}

/** Whether `target` is the {@link expectationTarget} of some E for this quantile and limit. */
export function isExpectationTarget(target: string, quantile: "p95" | "p99", limit: number) {
  const match = /^<= E_\d+ (?:\(n\/a\)|(\d+\.\d+) ms) \(/.exec(target);
  if (!match) return false;
  const e = match[1] === undefined ? null : Number(match[1]);
  return expectationTarget(quantile, e, limit) === target;
}

/** Whether `judgeExpectationWindow` judges this budget row against E (else it keeps it as is). */
export const judgedByExpectation = (budget: BudgetResult) => judgedSpec(budget) !== undefined;

function judgedSpec(budget: BudgetResult) {
  const spec = LATENCY_ROWS.find((row) => row.id === budget.id);
  if (!spec || budget.status === "SKIPPED") return undefined;
  if (budget.status === "invalid: lane start count mismatch") return undefined;
  if (budget.nullPolicy === "no-lane-start") return undefined;
  return spec;
}

/**
 * A judged latency row: the budget row that replaces the fixed-ms one and the expectation row.
 * The single builder of both, used by the run and by the replay, so the two cannot drift apart.
 */
function latencyRow(
  budget: BudgetResult,
  spec: (typeof LATENCY_ROWS)[number],
  reference: Budgets,
  verdict: LatencyVerdict,
  inputs: LatencyInputs,
  variants: NonNullable<ExpectationRow["variants"]>,
): { budget: BudgetResult; row: ExpectationRow } {
  const limit = spec.reference(reference);
  const e = verdict.expectation;
  const noData = verdict.reasons.some((r) => r.startsWith("no data"));
  const { note: _previous, ...rest } = budget;
  const notes = [...verdict.reasons, ...(verdict.note ? [verdict.note] : [])];
  return {
    budget: {
      ...rest,
      target: expectationTarget(spec.quantile, e, limit),
      status: verdict.status,
      ...(noData && budget.value === null && { nullPolicy: "expectation-no-data" as const }),
      ...(notes.length > 0 && { note: notes.join("; ") }),
    },
    row: {
      id: spec.id,
      kind: spec.kind,
      quantile: spec.quantile,
      measured: budget.value,
      reference: limit,
      verdict,
      inputs,
      ...(variants.length > 0 && { variants }),
    },
  };
}

const flipText = (
  window: string,
  id: string,
  status: string,
  other: string,
  variant: PathVariant["name"],
) => `${window} ${id}: ${status} with the measured values, ${other} with the ${variant} values`;

/**
 * Judges a window's latency rows against its sealed expectations and replaces their fixed-ms
 * verdicts. Rows already invalid for another reason (a lane start count mismatch) and a lane start
 * row of a window without a lane start keep their status. With `variants` (the pin gate's and the
 * drift's), each row is judged again with each variant's path values; `flips` lists the rows whose
 * status changed, which makes the run no data. `T_c` and the tails come from `tracedSamples`, the
 * isolated arm's traced sub-window, when the step ran one; the verdict's measured values and
 * sample floors always come from the window.
 */
export function judgeExpectationWindow(input: {
  budgets: BudgetResult[];
  reference: Budgets;
  window: Omit<ExpectationWindow, "rows" | "pathStages" | "tails">;
  calibration: { usable: boolean; reasons: string[] };
  isolatedSamples: readonly Sample[];
  controlSamples: readonly Sample[];
  tracedSamples?: readonly Sample[];
  path: PathStats;
  variants?: readonly PathVariant[];
}): { budgets: BudgetResult[]; window: ExpectationWindow; flips: string[] } {
  const pathStages: ExpectationWindow["pathStages"] = {};
  const tails: ExpectationWindow["tails"] = {};
  const rows: ExpectationRow[] = [];
  const flips: string[] = [];
  const budgets = input.budgets.map((budget) => {
    const spec = judgedSpec(budget);
    if (!spec) return budget;
    const { kind } = spec;
    // the sealed E is the base: its path term is the calibration's before the run
    const sealed = input.window.sealed.expectations.find((e) => e.kind === kind);
    const judged = judgeRow(input, spec, budget.value, input.path, sealed);
    pathStages[kind] ??= judged.stages;
    tails[kind] ??= judged.tails;
    const verdict = judged.verdict;
    const variants = (input.variants ?? []).map((variant) => {
      const other = judgeRow(input, spec, budget.value, variant.stats, sealed);
      if (other.verdict.status !== verdict.status)
        flips.push(
          flipText(
            input.window.window,
            spec.id,
            verdict.status,
            other.verdict.status,
            variant.name,
          ),
        );
      return {
        name: variant.name,
        expectation: other.verdict.expectation,
        status: other.verdict.status,
        inputs: other.inputs,
      };
    });
    const built = latencyRow(budget, spec, input.reference, verdict, judged.inputs, variants);
    rows.push(built.row);
    return built.budget;
  });
  return { budgets, window: { ...input.window, pathStages, tails, rows }, flips };
}

/**
 * Replays a judged window from its record: each latency row's verdict again from the row's
 * recorded inputs and E supplied by the caller (never the record's E), through the builder the
 * run used. `expectations` are the base E per kind, `path` the calibration's path values and
 * `variants` the path variants, all recomputed by the caller from the recorded raw inputs.
 * Returns the budget rows and expectation rows the run would have written, or the reason the
 * record cannot be replayed (a row missing, an input that disagrees with the window).
 */
export function replayExpectationWindow(input: {
  budgets: readonly BudgetResult[];
  reference: Budgets;
  window: ExpectationWindow;
  expectations: readonly Expectation[];
  calibration: { usable: boolean; reasons: string[] };
  path: PathStats;
  variants: readonly PathVariant[];
}): { budgets: BudgetResult[]; rows: ExpectationRow[]; flips: string[] } | { refused: string } {
  const rows: ExpectationRow[] = [];
  const flips: string[] = [];
  const budgets: BudgetResult[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const budget of input.budgets) {
    const spec = judgedSpec(budget);
    if (!spec) {
      budgets.push(budget);
      continue;
    }
    const recorded = input.window.rows.filter((row) => row.id === spec.id);
    const row = recorded[0];
    if (!row || recorded.length !== 1) return { refused: `${spec.id}: no single expectation row` };
    const { inputs } = row;
    const stages = input.window.pathStages[spec.kind];
    const tails = input.window.tails[spec.kind] ?? [];
    // the recorded inputs must be the window's own, and the row's spec
    if (
      inputs.quantile !== spec.quantile ||
      inputs.added !== budget.value ||
      inputs.nothingAddedPasses !== spec.nothingAddedPasses ||
      inputs.floors?.minimum !== spec.floor ||
      !same(inputs.calibration, input.calibration) ||
      !same(inputs.validity, input.window.validity) ||
      inputs.leak !== input.window.leak.status ||
      inputs.pathStages !== stages?.status ||
      !same(
        inputs.tails.map((t) => t.verdict),
        tails.map((t) => t.verdict),
      )
    )
      return { refused: `${spec.id}: recorded inputs disagree with the window` };
    const base = input.expectations.find((e) => e.kind === spec.kind);
    const verdict = judgeLatency({ ...inputs, expectation: base && withPath(base, input.path) });
    const recordedVariants = row.variants ?? [];
    if (recordedVariants.length !== input.variants.length)
      return { refused: `${spec.id}: variants differ` };
    const variants: NonNullable<ExpectationRow["variants"]> = [];
    for (const [i, variant] of input.variants.entries()) {
      const other = recordedVariants[i];
      if (other?.name !== variant.name) return { refused: `${spec.id}: variants differ` };
      const vi = other.inputs;
      // a variant changes only the path values, so T_c and the tails; the rest is the row's
      if (
        !same(
          { ...vi, pathStages: undefined, tails: undefined },
          { ...inputs, pathStages: undefined, tails: undefined },
        )
      )
        return { refused: `${spec.id}: variant inputs disagree with the row` };
      const judged = judgeLatency({ ...vi, expectation: base && withPath(base, variant.stats) });
      if (judged.status !== verdict.status)
        flips.push(
          flipText(input.window.window, spec.id, verdict.status, judged.status, variant.name),
        );
      variants.push({
        name: variant.name,
        expectation: judged.expectation,
        status: judged.status,
        inputs: vi,
      });
    }
    // the budget row as the stock evaluation left it, before the expectation replaced it
    const { target: _t, status: _s, note: _n, ...stock } = budget;
    const before = (
      stock.nullPolicy === "expectation-no-data" ? { ...stock, nullPolicy: undefined } : stock
    ) as BudgetResult;
    if (before.nullPolicy === undefined) delete before.nullPolicy;
    const built = latencyRow(
      { ...before, target: "", status: "MISS" },
      spec,
      input.reference,
      verdict,
      inputs,
      variants,
    );
    rows.push(built.row);
    budgets.push(built.budget);
  }
  return { budgets, rows, flips };
}

const ms = (value: number | null | undefined) =>
  value === null || value === undefined ? "n/a" : `${value.toFixed(3)} ms`;
const pct = (value: number | null | undefined) =>
  value === null || value === undefined ? "n/a" : `${(value * 100).toFixed(1)}%`;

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
  for (const c of report.before.components) {
    const pin = (v: number | null) => (v === null ? "unset" : v.toFixed(3));
    const ratio = (v: number | null) => (v === null ? "n/a" : v.toFixed(4));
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
  for (const v of report.variants ?? [])
    lines.push(
      "",
      `Judged again with the ${v.name === "pins" ? "pinned values of the components above their pins" : "post-run values of the drifted components"} (${v.components.join(", ")}): ${(report.flips ?? []).some((f) => f.includes(`the ${v.name} values`)) ? "a verdict flips, so the run is no data" : "no verdict flips, so the run stays valid"}.`,
    );
  if (report.flips?.length)
    lines.push("", "Flipped verdicts:", "", ...report.flips.map((f) => `- ${f}`));
  for (const w of report.windows) {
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
          `| ${r.metric} | ${r.start ?? "not measured"} | ${r.after ?? "not measured"} | ${r.over === null ? "n/a" : r.over ? "yes" : "no"} | ${r.note ?? ""} |`,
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
      for (const r of check?.rows ?? [])
        lines.push(
          `| ${kind} | ${r.component === "net-handler" ? "net-handler (own work)" : r.component} | ${r.m} | ${ms(r.median)} | ${ms(r.limit)} | ${r.externalMedian === undefined ? "" : ms(r.externalMedian)} | ${r.status} |`,
        );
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
  if (gaps)
    lines.push(
      "",
      `Traced calls left out of T_c and the tails because the child sent no frame coding report (a lane started before tracing misses its first traced call's decode): ${TAIL_KINDS.map((k) => `${k} ${gaps[k]}`).join(", ")}.`,
    );
  const stop = report.laneStop;
  if (stop)
    lines.push(
      "",
      `Lane stop check (the reaper's tick to the container gone, below the ${RULES.laneStopGraceMs / 1000} s grace): ${stop.count === 0 ? "no idle reap observed" : `${stop.count} idle reap(s), longest ${ms(stop.maxMs)}`}; ${stop.ok ? "ok" : "**the step is invalid**"}.`,
    );
  lines.push(
    "",
    "Raw calibration and loaded chain samples: `calibration-before.json`, `calibration-after.json`, `chain-samples.json`; the sealed expectations: `expectations.json`.",
  );
  return lines;
}
