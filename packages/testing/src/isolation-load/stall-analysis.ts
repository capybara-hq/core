import { constants } from "node:perf_hooks";
import type { SchedRow } from "./sched-sampler.js";
import type { StallGcEntry, StallRecord, StallTimerGap } from "./stall-recorder.js";

/**
 * Attribution of the timer gaps of one stall record (plan 2.7a-3). Everything is a pure function
 * of the recorder's files, so the rules are unit tested on synthetic data. All times are
 * monotonic milliseconds.
 */

/** A gap that starts this soon after a major collection ended counts as following it. */
export const POST_GC_WINDOW_MS = 50;
/** perf_hooks `NODE_PERFORMANCE_GC_MAJOR`. */
const MAJOR = constants.NODE_PERFORMANCE_GC_MAJOR;

export interface CpuProfile {
  nodes: Array<{
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number };
    children?: number[];
  }>;
  /** Microseconds on the monotonic clock. */
  startTime: number;
  endTime: number;
  samples: number[];
  timeDeltas: number[];
}

export interface NvpRecord {
  gc: string;
  pause: number;
  /** Every numeric field of the line other than `pause`, in ms. */
  phases: Record<string, number>;
}

export interface GapAttribution {
  due: number;
  observed: number;
  lateMs: number;
  /** Time of the gap covered by recorded collections. */
  gcOverlapMs: number;
  /**
   * Ms between the end of the major collection (or of the previous gap chained to it) and the
   * gap's start, when within the window; null otherwise.
   */
  afterMajorGcMs: number | null;
  /** The major collection the gap overlaps or follows, with its trace-gc-nvp phases. */
  majorGc: { start: number; durationMs: number; nvp?: NvpRecord } | null;
  /** Profile samples inside the gap by self function, most first. */
  topFunctions: Array<{ name: string; samples: number }>;
  profileSamples: number;
  /** Scheduler accounting over the gap; null when no sampler rows bracket it. */
  scheduler: {
    onCpuMs: number;
    runnableMs: number;
    /** Wall time neither on CPU nor runnable: sleeping or blocked. */
    offCpuMs: number;
    minorFaults: number;
    majorFaults: number;
  } | null;
}

export interface StallAnalysis {
  windowMs: number;
  gaps: GapAttribution[];
  totals: {
    gaps: number;
    lateMs: number;
    gcOverlapMs: number;
    /** Lateness of gaps without GC overlap that start right after a major collection. */
    postMajorGcMs: number;
    unattributedMs: number;
  };
  majorGcs: Array<{ start: number; durationMs: number; nvp?: NvpRecord }>;
  /** Old-space bytes in use right after each major collection and the peak before it. */
  heap: Array<{ at: number; oldSpaceAfter: number; oldSpaceBefore: number | null }>;
  abortSignalAny: StallRecord["abortSignalAny"];
  /** Profile ticks minus recorder window, ms; large values mean the clocks disagree. */
  alignmentErrorMs: number | null;
}

/** Parses the trace-gc-nvp lines of a log; other lines are ignored. */
export function parseNvp(log: string): NvpRecord[] {
  const records: NvpRecord[] = [];
  for (const line of log.split("\n")) {
    const at = line.indexOf("pause=");
    if (at < 0 || !line.includes(" gc=")) continue;
    const phases: Record<string, number> = {};
    let gc = "";
    let pause = Number.NaN;
    for (const pair of line.slice(at).trim().split(/\s+/)) {
      const eq = pair.indexOf("=");
      if (eq < 0) continue;
      const key = pair.slice(0, eq);
      const raw = pair.slice(eq + 1);
      if (key === "gc") gc = raw;
      else if (key === "pause") pause = raw === "" ? Number.NaN : Number(raw);
      else if (raw !== "" && Number.isFinite(Number(raw))) phases[key] = Number(raw);
    }
    if (gc && Number.isFinite(pause)) records.push({ gc, pause, phases });
  }
  return records;
}

const overlap = (a0: number, a1: number, b0: number, b1: number) =>
  Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/** Sample timestamps (ms) and the self node of each sample. */
function profileSamples(profile: CpuProfile): Array<{ at: number; node: number }> {
  const out: Array<{ at: number; node: number }> = [];
  let tick = profile.startTime;
  for (let i = 0; i < profile.samples.length; i++) {
    tick += profile.timeDeltas[i] ?? 0;
    out.push({ at: tick / 1000, node: profile.samples[i] as number });
  }
  return out;
}

function functionName(node: CpuProfile["nodes"][number] | undefined): string {
  if (!node) return "(unknown)";
  const { functionName: name, url, lineNumber } = node.callFrame;
  if (!url) return name || "(anonymous)";
  const file = url.replace(/^.*\/(packages|node_modules)\//, "$1/");
  return `${name || "(anonymous)"} ${file}:${lineNumber + 1}`;
}

/** Interpolated scheduler counters between the rows bracketing [from, to]. */
function schedulerOver(rows: SchedRow[], from: number, to: number): GapAttribution["scheduler"] {
  let before: SchedRow | undefined;
  let after: SchedRow | undefined;
  for (const row of rows) {
    if (row.t <= from) before = row;
    else if (row.t >= to) {
      after = row;
      break;
    }
  }
  if (!before || !after || before.run === null || after.run === null) return null;
  const wallMs = after.t - before.t;
  const onCpuMs = (after.run - before.run) / 1e6;
  const runnableMs = ((after.wait ?? 0) - (before.wait ?? 0)) / 1e6;
  return {
    onCpuMs,
    runnableMs,
    offCpuMs: Math.max(0, wallMs - onCpuMs - runnableMs),
    minorFaults: (after.minflt ?? 0) - (before.minflt ?? 0),
    majorFaults: (after.majflt ?? 0) - (before.majflt ?? 0),
  };
}

export function analyzeStalls(input: {
  record: StallRecord;
  profile?: CpuProfile;
  scheduler?: SchedRow[];
  nvp?: NvpRecord[];
}): StallAnalysis {
  const { record } = input;
  const rows = [...(input.scheduler ?? [])].sort((a, b) => a.t - b.t);
  // Full mark-compact is `gc=mc` on current V8 (`ms` on older ones); scavenges are `s`.
  const majorNvp = (input.nvp ?? []).filter((r) => r.gc === "mc" || r.gc === "ms");
  const majors = record.gcEntries
    .filter((e) => e.kind === MAJOR)
    .sort((a, b) => a.start - b.start)
    .map((e, i) => ({
      start: e.start,
      durationMs: e.durationMs,
      ...(majorNvp[i] && { nvp: majorNvp[i] }),
    }));
  const samples = input.profile ? profileSamples(input.profile) : [];
  const nodes = new Map(input.profile?.nodes.map((n) => [n.id, n]));

  const sorted = [...record.timerGaps].sort((a, b) => a.due - b.due);
  const gcEnd = (m: { start: number; durationMs: number }) => m.start + m.durationMs;
  // A gap follows a major collection when it starts within the window after the collection or
  // after an earlier gap that already follows it: the cleanup after one collection can block
  // the loop several times in a row.
  const follows = new Map<StallTimerGap, { major: (typeof majors)[number]; sinceMs: number }>();
  let chain: { major: (typeof majors)[number]; end: number } | undefined;
  for (const gap of sorted) {
    const during = majors.find((m) => overlap(gap.due, gap.observed, m.start, gcEnd(m)) > 0);
    if (during) {
      chain = { major: during, end: Math.max(gap.observed, gcEnd(during)) };
      continue;
    }
    const before = [...majors].reverse().find((m) => gcEnd(m) <= gap.due);
    if (before && chain?.major !== before) chain = { major: before, end: gcEnd(before) };
    if (chain && gap.due - chain.end <= POST_GC_WINDOW_MS) {
      follows.set(gap, { major: chain.major, sinceMs: Math.max(0, gap.due - chain.end) });
      chain.end = Math.max(chain.end, gap.observed);
    }
  }

  const gaps = sorted.map((gap: StallTimerGap): GapAttribution => {
    const gcOverlapMs = record.gcEntries.reduce(
      (sum: number, e: StallGcEntry) =>
        sum + overlap(gap.due, gap.observed, e.start, e.start + e.durationMs),
      0,
    );
    const overlapping = majors.find(
      (m) => overlap(gap.due, gap.observed, m.start, m.start + m.durationMs) > 0,
    );
    const preceding = follows.get(gap);
    const counts = new Map<string, number>();
    let inside = 0;
    for (const sample of samples) {
      if (sample.at < gap.due || sample.at > gap.observed) continue;
      inside++;
      const name = functionName(nodes.get(sample.node));
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const major = overlapping ?? preceding?.major ?? null;
    return {
      due: gap.due,
      observed: gap.observed,
      lateMs: gap.lateMs,
      gcOverlapMs,
      afterMajorGcMs: !overlapping && preceding ? preceding.sinceMs : null,
      majorGc: major,
      topFunctions: [...counts]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([name, n]) => ({ name, samples: n })),
      profileSamples: inside,
      scheduler: schedulerOver(rows, gap.due, gap.observed),
    };
  });

  const lateMs = gaps.reduce((s, g) => s + g.lateMs, 0);
  const gcOverlapMs = gaps.reduce((s, g) => s + Math.min(g.gcOverlapMs, g.lateMs), 0);
  const postMajorGcMs = gaps
    .filter((g) => g.gcOverlapMs === 0 && g.afterMajorGcMs !== null)
    .reduce((s, g) => s + g.lateMs, 0);

  const oldSpace = (spaces: Record<string, number>) => spaces.old_space ?? 0;
  const heap = record.heap
    .map((sample, index) => ({ sample, index }))
    .filter(({ sample }) => sample.afterMajorGc)
    .map(({ sample, index }) => {
      const prior = record.heap.slice(0, index).filter((h) => !h.afterMajorGc);
      const last = prior[prior.length - 1];
      return {
        at: sample.at,
        oldSpaceAfter: oldSpace(sample.spaces),
        oldSpaceBefore: last ? oldSpace(last.spaces) : null,
      };
    });

  return {
    windowMs: record.end - record.start,
    gaps,
    totals: {
      gaps: gaps.length,
      lateMs,
      gcOverlapMs,
      postMajorGcMs,
      unattributedMs: Math.max(0, lateMs - gcOverlapMs - postMajorGcMs),
    },
    majorGcs: majors,
    heap,
    abortSignalAny: record.abortSignalAny,
    alignmentErrorMs: input.profile ? Math.abs(input.profile.endTime / 1000 - record.end) : null,
  };
}

const ms = (value: number) => value.toFixed(1);
/** trace-gc-nvp fields that are not phase times of the pause. */
const NVP_NOT_TIME =
  /^(mutator|time_to_safepoint|incremental.*|background\..*|.*(size|limit|rate|speed|throughput|ratio|count|chunks|allocated|promoted|capacity|memory|died|survived).*)$/;
const mib = (bytes: number) => (bytes / 2 ** 20).toFixed(0);

/** The Markdown summary posted with a run; `heavyCalls` scales the composite counts per call. */
export function renderStallMarkdown(analysis: StallAnalysis, heavyCalls?: number): string {
  const { totals } = analysis;
  const lines = [
    "## Stall attribution (isolated replica 0, heavy phase)",
    "",
    `Window ${ms(analysis.windowMs / 1000)} s; timer gaps >= 20 ms: ${totals.gaps}, ${ms(totals.lateMs)} ms late in total.`,
    `GC overlap ${ms(totals.gcOverlapMs)} ms; right after a major GC (<= ${POST_GC_WINDOW_MS} ms, no overlap) ${ms(totals.postMajorGcMs)} ms; unattributed ${ms(totals.unattributedMs)} ms.`,
    `Clock alignment (profile end vs recorder end): ${analysis.alignmentErrorMs === null ? "no profile" : `${ms(analysis.alignmentErrorMs)} ms`}.`,
    "",
    "| Gap start (s) | Late (ms) | GC overlap | After major GC | Major GC (ms) | On CPU | Runnable | Off CPU | Faults (min/maj) | Top self functions |",
    "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|",
  ];
  const origin = analysis.gaps[0]?.due ?? 0;
  for (const gap of [...analysis.gaps].sort((a, b) => b.lateMs - a.lateMs).slice(0, 15)) {
    const s = gap.scheduler;
    lines.push(
      `| ${ms((gap.due - origin) / 1000)} | ${ms(gap.lateMs)} | ${ms(gap.gcOverlapMs)} | ${
        gap.afterMajorGcMs === null ? "-" : `${ms(gap.afterMajorGcMs)} ms`
      } | ${gap.majorGc ? ms(gap.majorGc.durationMs) : "-"} | ${s ? ms(s.onCpuMs) : "n/a"} | ${
        s ? ms(s.runnableMs) : "n/a"
      } | ${s ? ms(s.offCpuMs) : "n/a"} | ${s ? `${s.minorFaults}/${s.majorFaults}` : "n/a"} | ${gap.topFunctions
        .slice(0, 4)
        .map((f) => `${f.name.replaceAll("|", "\\|")} (${f.samples})`)
        .join("; ")} |`,
    );
  }
  lines.push(
    "",
    "### Major collections",
    "",
    "| At (s) | Pause (ms) | Largest nvp phases (ms) |",
    "|---:|---:|---|",
  );
  for (const gc of analysis.majorGcs) {
    const phases = gc.nvp
      ? Object.entries(gc.nvp.phases)
          .filter(([k]) => !NVP_NOT_TIME.test(k))
          .sort((a, b) => b[1] - a[1])
          .slice(0, 6)
          .map(([k, v]) => `${k} ${ms(v)}`)
          .join(", ")
      : "no trace-gc-nvp line";
    lines.push(`| ${ms((gc.start - origin) / 1000)} | ${ms(gc.durationMs)} | ${phases} |`);
  }
  lines.push(
    "",
    "### Old space around major collections",
    "",
    "| At (s) | Before (MiB) | After (MiB) |",
    "|---:|---:|---:|",
  );
  for (const h of analysis.heap) {
    lines.push(
      `| ${ms((h.at - origin) / 1000)} | ${h.oldSpaceBefore === null ? "-" : mib(h.oldSpaceBefore)} | ${mib(h.oldSpaceAfter)} |`,
    );
  }
  const any = analysis.abortSignalAny;
  const perCall = (n: number) =>
    heavyCalls ? ` (${(n / heavyCalls).toFixed(2)} per heavy call)` : "";
  lines.push(
    "",
    "### AbortSignal.any",
    "",
    `${any.calls} compositions${perCall(any.calls)}; ${any.overLongLived} over a source with >= 256 live dependants${perCall(any.overLongLived)}.`,
    "",
  );
  for (const source of any.sources.slice(0, 8)) {
    const frames = source.stack
      .split("\n")
      .slice(2, 7)
      .map((f) => f.trim().replace(/^at /, ""))
      .join(" ← ");
    lines.push(
      `- ${source.composites} composites, up to ${source.maxDependants} dependants: ${frames}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
