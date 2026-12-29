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
    // a pool checkout or an epoch wait is no round trip: report only, never subtracted (#2308)
    q.wait !== undefined ||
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

export interface ExpectationRow {
  id: string;
  kind: ExpectationKind;
  quantile: "p95" | "p99";
  measured: number | null;
  /** The 4 vCPU reference value: reported, it decides nothing. */
  reference: number;
  verdict: LatencyVerdict;
  /** The verdict under each path variant, when the run had one (the flip check). */
  variants?: Array<{ name: PathVariant["name"]; expectation: number | null; status: string }>;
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
): { verdict: LatencyVerdict; stages: ReturnType<typeof pathStageCheck>; tails: TailRow[] } {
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
  const verdict = judgeLatency({
    quantile: spec.quantile,
    added,
    expectation: base && withPath(base, path),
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
  });
  return { verdict, stages, tails };
}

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
    const spec = LATENCY_ROWS.find((row) => row.id === budget.id);
    if (!spec || budget.status === "SKIPPED") return budget;
    if (budget.status === "invalid: lane start count mismatch") return budget;
    if (budget.nullPolicy === "no-lane-start") return budget;
    const { kind } = spec;
    // the sealed E is the base: its path term is the calibration's before the run
    const sealed = input.window.sealed.expectations.find((e) => e.kind === kind);
    const judged = judgeRow(input, spec, budget.value, input.path, sealed);
    pathStages[kind] ??= judged.stages;
    tails[kind] ??= judged.tails;
    const verdict = judged.verdict;
    const variants = (input.variants ?? []).map((variant) => {
      const other = judgeRow(input, spec, budget.value, variant.stats, sealed).verdict;
      if (other.status !== verdict.status)
        flips.push(
          `${input.window.window} ${spec.id}: ${verdict.status} with the measured values, ${other.status} with the ${variant.name} values`,
        );
      return { name: variant.name, expectation: other.expectation, status: other.status };
    });
    const reference = spec.reference(input.reference);
    rows.push({
      id: spec.id,
      kind,
      quantile: spec.quantile,
      measured: budget.value,
      reference,
      verdict,
      ...(variants.length > 0 && { variants }),
    });
    const e = verdict.expectation;
    const noData = verdict.reasons.some((r) => r.startsWith("no data"));
    const { note: _previous, ...rest } = budget;
    const notes = [...verdict.reasons, ...(verdict.note ? [verdict.note] : [])];
    return {
      ...rest,
      target: `<= E_${spec.quantile.slice(1)} ${e === null ? "(n/a)" : `${e.toFixed(2)} ms`} (4 vCPU reference ${reference} ms)`,
      status: verdict.status,
      ...(noData && budget.value === null && { nullPolicy: "expectation-no-data" as const }),
      ...(notes.length > 0 && { note: notes.join("; ") }),
    };
  });
  return { budgets, window: { ...input.window, pathStages, tails, rows }, flips };
}

export { renderExpectations } from "./expectation-report.js";
