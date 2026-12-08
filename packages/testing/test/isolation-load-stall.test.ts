import { describe, expect, it } from "vitest";
import { heavyOfferTimes, inflightCap } from "../src/isolation-load/driver.js";
import type { SchedRow } from "../src/isolation-load/sched-sampler.js";
import {
  analyzeStalls,
  type CpuProfile,
  parseNvp,
  renderStallMarkdown,
} from "../src/isolation-load/stall-analysis.js";
import {
  instrumentAbortSignalAny,
  type StallRecord,
} from "../src/isolation-load/stall-recorder.js";

function record(overrides: Partial<StallRecord> = {}): StallRecord {
  return {
    node: "v24",
    pid: 1,
    start: 1_000,
    end: 11_000,
    performanceOffsetMs: [0, 0],
    gcEntries: [],
    timerGaps: [],
    heap: [],
    abortSignalAny: { calls: 0, overLongLived: 0, sources: [] },
    sampler: "unavailable",
    ...overrides,
  };
}

const row = (t: number, runMs: number, waitMs: number, minflt = 0): SchedRow => ({
  t,
  run: runMs * 1e6,
  wait: waitMs * 1e6,
  slices: 0,
  state: "R",
  minflt,
  majflt: 0,
  rss: 0,
});

describe("isolation load stall attribution", () => {
  it("splits a GC-overlapping gap from the gap that follows the major collection", () => {
    const analysis = analyzeStalls({
      record: record({
        gcEntries: [
          { start: 2_000, durationMs: 500, kind: 4, flags: 0 },
          { start: 5_000, durationMs: 3, kind: 1, flags: 0 },
        ],
        timerGaps: [
          { due: 1_990, observed: 2_510, lateMs: 520 },
          { due: 2_520, observed: 3_300, lateMs: 780 },
          { due: 3_310, observed: 3_500, lateMs: 190 },
          { due: 8_000, observed: 8_100, lateMs: 100 },
        ],
      }),
      nvp: [
        { gc: "s", pause: 3, phases: {} },
        { gc: "mc", pause: 500, phases: { mark: 300, sweep: 20 } },
      ],
    });
    const [during, after, chained, alone] = analysis.gaps;
    expect(during?.gcOverlapMs).toBe(500);
    expect(during?.afterMajorGcMs).toBeNull();
    expect(during?.majorGc?.nvp?.phases.mark).toBe(300);
    expect(after?.gcOverlapMs).toBe(0);
    expect(after?.afterMajorGcMs).toBe(10);
    expect(after?.majorGc?.start).toBe(2_000);
    // The cleanup after one collection can block the loop several times in a row.
    expect(chained?.afterMajorGcMs).toBe(10);
    expect(chained?.majorGc?.start).toBe(2_000);
    expect(alone?.afterMajorGcMs).toBeNull();
    expect(alone?.majorGc).toBeNull();
    expect(analysis.totals).toEqual({
      gaps: 4,
      lateMs: 1_590,
      gcOverlapMs: 500,
      postMajorGcMs: 970,
      unattributedMs: 120,
    });
  });

  it("attributes profile samples and scheduler time inside a gap, and leaves missing rows unknown", () => {
    const profile: CpuProfile = {
      nodes: [
        { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 } },
        {
          id: 2,
          callFrame: {
            functionName: "cleanup",
            url: "node:internal/abort_controller",
            lineNumber: 9,
          },
        },
        { id: 3, callFrame: { functionName: "(garbage collector)", url: "", lineNumber: -1 } },
      ],
      // Ticks are microseconds on the same monotonic clock: samples at 2.6, 2.7, 2.8 and 4.0 s.
      startTime: 2_500_000,
      endTime: 11_000_000,
      samples: [2, 2, 3, 2],
      timeDeltas: [100_000, 100_000, 100_000, 1_200_000],
    };
    const analysis = analyzeStalls({
      record: record({ timerGaps: [{ due: 2_550, observed: 3_350, lateMs: 790 }] }),
      profile,
      scheduler: [row(2_540, 100, 10, 5), row(3_360, 860, 20, 905)],
    });
    const gap = analysis.gaps[0];
    expect(gap?.profileSamples).toBe(3);
    expect(gap?.topFunctions[0]).toEqual({
      name: "cleanup node:internal/abort_controller:10",
      samples: 2,
    });
    expect(gap?.scheduler).toEqual({
      onCpuMs: 760,
      runnableMs: 10,
      offCpuMs: 50,
      minorFaults: 900,
      majorFaults: 0,
    });
    expect(analysis.alignmentErrorMs).toBe(0);

    const unknown = analyzeStalls({
      record: record({ timerGaps: [{ due: 2_550, observed: 3_350, lateMs: 790 }] }),
      scheduler: [row(2_600, 1, 1)],
    });
    expect(unknown.gaps[0]?.scheduler).toBeNull();
    expect(unknown.alignmentErrorMs).toBeNull();
    expect(renderStallMarkdown(unknown)).toContain("| n/a |");
  });

  it("pairs old space after each major collection with the last sample before it", () => {
    const analysis = analyzeStalls({
      record: record({
        heap: [
          { at: 1_000, spaces: { old_space: 100 } },
          { at: 2_000, spaces: { old_space: 900 } },
          { at: 2_600, spaces: { old_space: 300 }, afterMajorGc: true },
        ],
      }),
    });
    expect(analysis.heap).toEqual([{ at: 2_600, oldSpaceBefore: 900, oldSpaceAfter: 300 }]);
  });

  it("reads trace-gc-nvp lines out of a mixed log", () => {
    const log = [
      '{"level":30,"msg":"kernel ready"}',
      "[123:0x5555]    81234 ms: pause=524.1 mutator=12.0 gc=ms reduce_memory=0 mark=301.5 mark.weak_closure=40.2 sweep=11 clear=80.25",
      "[123:0x5555]    81240 ms: pause=1.2 mutator=5.0 gc=s scavenge=1.1",
      "pause= gc=ms",
    ].join("\n");
    expect(parseNvp(log)).toEqual([
      {
        gc: "ms",
        pause: 524.1,
        phases: {
          mutator: 12,
          reduce_memory: 0,
          mark: 301.5,
          "mark.weak_closure": 40.2,
          sweep: 11,
          clear: 80.25,
        },
      },
      { gc: "s", pause: 1.2, phases: { mutator: 5, scavenge: 1.1 } },
    ]);
  });
});

describe("isolation load fixed-rate heavy stream", () => {
  it("offers an identical evenly spaced stream for the same rate and duration", () => {
    expect(heavyOfferTimes(4, 1_000)).toEqual([0, 250, 500, 750]);
    expect(heavyOfferTimes(180, 75_000)).toHaveLength(13_500);
    expect(() => heavyOfferTimes(0, 1_000)).toThrow(/positive/);
  });

  it("drops offers while the in-flight cap is full and admits again after a settle", () => {
    const cap = inflightCap(2);
    expect([cap.offer(), cap.offer(), cap.offer()]).toEqual([true, true, false]);
    cap.settle();
    expect(cap.offer()).toBe(true);
    expect(cap.inflight).toBe(2);
  });
});

describe("isolation load AbortSignal.any instrumentation", () => {
  it("counts compositions and names the long-lived source that collects dependants", () => {
    const longLived = new AbortController();
    const kept: AbortSignal[] = [];
    const any = instrumentAbortSignalAny();
    try {
      for (let i = 0; i < 300; i++) {
        kept.push(AbortSignal.any([longLived.signal, new AbortController().signal]));
      }
      const stats = any.stats();
      expect(stats.calls).toBe(300);
      // The first 256 compositions build the dependants up to the threshold.
      expect(stats.overLongLived).toBe(44);
      expect(stats.sources).toHaveLength(1);
      expect(stats.sources[0]?.maxDependants).toBeGreaterThanOrEqual(256);
      expect(stats.sources[0]?.stack).toContain("isolation-load-stall.test");
    } finally {
      any.restore();
    }
    // The composites still follow their source.
    longLived.abort(new Error("revoked"));
    expect(kept.every((signal) => signal.aborted)).toBe(true);
  });
});
