import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeFrame,
  encodeFrame,
  RpcByteChunk,
  type RpcFrame,
  readFrameHeader,
} from "@capybara-hq/kernel";
import { defineExtension } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { START_PROBE_SOURCE, startCalibrationProbe } from "../src/isolation-load/calibration.js";
import { parseCli } from "../src/isolation-load/cli.js";
import type { Sample } from "../src/isolation-load/driver.js";
import {
  attributeTail,
  averagePressure,
  type Calibration,
  checkCalibration,
  computeExpectation,
  driftBeyondPath,
  expectationRulesHash,
  INVENTORY,
  inventoryComponents,
  judgeLatency,
  LANE_STOP_INVALID,
  laneReapWaitMs,
  laneStopCheck,
  leakCheck,
  PINS,
  type Pin,
  pathStageCheck,
  pathStats,
  pinnedVariant,
  postRunVariant,
  probeRate,
  RULES,
  recalibrationDrift,
  sealExpectations,
  type TailCall,
  tailCount,
  verifySeal,
  windowValidity,
  withPath,
} from "../src/isolation-load/expectation.js";
import {
  childCodingGaps,
  judgeExpectationWindow,
  netExternalMs,
  pauseSources,
  stageTime,
  throttledSource,
  tracedEnough,
} from "../src/isolation-load/expectation-run.js";
import { framesUntil } from "../src/isolation-load/kernel-io-trace.js";
import { pausesBetween, prunePauses } from "../src/isolation-load/kernel-pauses.js";
import { parseThrottledMs } from "../src/isolation-load/lane-throttle.js";
import { RECORDED_WARM_FRAMES, WARM_CALL_FRAMES } from "../src/isolation-load/path-fixtures.js";
import { D3_BUDGETS } from "../src/isolation-load/profile.js";
import { ciProfile } from "../src/isolation-load/profiles/index.js";
import { runRamp, type StepVerdict } from "../src/isolation-load/ramp.js";
import { type BudgetResult, LANE_STOP, stepMisses } from "../src/isolation-load/report.js";
import { runIsolationLoad, withRawLaneStarts } from "../src/isolation-load/run.js";
import type { ScaleRound } from "../src/isolation-load/scale-round.js";
import { selfTestScale, selfTestScaleOf } from "../src/isolation-load/self-test.js";
import { inSlice, KERNEL_SLICE, LANES_SLICE } from "../src/isolation-load/slices.js";

/**
 * The SHA-256 of the inventory, the pins and the rule constants (capacity spec §1
 * "Hardware-derived expectations"). Changing any of them can raise E, so it needs a coordinator
 * ruling recorded in the ledger; update this constant only with that ruling's reference.
 * Last change: #2245 coordinator rulings of 2026-12-19 (load2 diagnostic and container-test-2):
 * lane start `unix` 4; warm row as recorded (5 callbacks, ipc 10, frame coding ×12, net handler
 * ×3, config fingerprint ×1, PostgreSQL 2 round trips: the kernel's prelude and policy read);
 * cold PostgreSQL 4 round trips (grant read, prelude 2, policy read), no indexed reads, no longer
 * provisional; first delta ipc 3, frame coding ×6, net handler ×2; every pin set from the load2
 * calibration (measured ratio × 1.2, 2,000 samples, CPU probe p50 37.61 ms). Then #1519 4.3a
 * gate-round rulings of 2026-12-19 (a–g) and the ruling on #2287 the same day: rule constants
 * only (the traced sub-window's 50 tails per row and 300 s maximum replace the 1% trace sample
 * and its 2% overhead check; lane stop grace 10 s, revocation replicas 2); no pin, E term or
 * inventory changed.
 */
const RULES_SHA256 = "7e6ffbda9d0a09813761a5cdd6342f28679b11af964722425005a9fe466359c9";

const constant = (count: number, ms: number) => Array.from({ length: count }, () => ms);
const ramp = (count: number, from: number, to: number) =>
  Array.from({ length: count }, (_, i) => from + ((to - from) * i) / (count - 1));

function calibration(overrides: Partial<Calibration> = {}): Calibration {
  return {
    at: "2026-12-19T00:00:00.000Z",
    chainIdle: {
      warm: constant(RULES.idleChainSamples, 1),
      cold: constant(RULES.idleChainSamples, 1.5),
      "first-delta": constant(RULES.idleChainSamples, 0.3),
    },
    laneStart: constant(RULES.laneStartSamples, 900),
    cpu: constant(RULES.cpuSamples, 2),
    path: Object.fromEntries(
      inventoryComponents().map((c) => [c, constant(RULES.pathSamples, 0.01)]),
    ),
    ...overrides,
  };
}

describe("hardware-derived expectation rules", () => {
  it("pins the inventory, the pins and the rule constants by hash", () => {
    // A failure here means the inventory, a pin or a rule changed: ask for a coordinator ruling.
    expect(expectationRulesHash()).toBe(RULES_SHA256);
  });

  it("states the spec's inventory", () => {
    // the warm row as recorded on load2 on 2026-12-19 (coordinator ruling)
    // PostgreSQL in round trips, measured on load2 at 1d83605ce: the kernel's capacity policy
    // read 1 plus the borrows 4 minus the control's statements 2 (coordinator ruling)
    expect(INVENTORY.warm).toMatchObject({ ipc: 10, unix: 0, pgSelect: 3, pgIndexedRow: 0 });
    expect(INVENTORY.warm.path).toEqual({
      preflight: 1,
      admission: 1,
      "frame-coding": 12,
      "kv-handler": 2,
      "net-handler": 3,
      "multiplexer-borrow": 2,
      "config-fingerprint": 1,
    });
    // the grant read, the scope prelude 2 and the policy read; the warm call's 12 frames
    expect(INVENTORY.cold).toMatchObject({ ipc: 10, unix: 0, pgSelect: 4, pgIndexedRow: 0 });
    expect(INVENTORY.cold.path).toEqual({ ...INVENTORY.warm.path, "grant-check": 1 });
    // 6 frames to the first delta, 3 round trips, net.fetch and net.read
    expect(INVENTORY["first-delta"]).toMatchObject({ ipc: 3, unix: 0, pgSelect: 0 });
    expect(INVENTORY["first-delta"].path).toEqual({
      preflight: 1,
      admission: 1,
      "frame-coding": 6,
      "net-handler": 2,
    });
    expect(INVENTORY["lane-start"].path).toEqual({ "supervisor-lane-start": 1 });
  });

  it("pins every component from the load2 calibration", () => {
    expect(PINS).toEqual({
      preflight: { p50: 5.1466e-4, p99: 1.7033e-3 },
      admission: { p50: 5.297e-4, p99: 2.0748e-3 },
      "frame-coding": { p50: 1.7552e-4, p99: 5.5854e-4 },
      "kv-handler": { p50: 6.5218e-5, p99: 3.1345e-4 },
      "net-handler": { p50: 1.3002e-4, p99: 1.2731e-3 },
      "multiplexer-borrow": { p50: 1.7447e-4, p99: 8.2867e-4 },
      "grant-check": { p50: 3.1875e-4, p99: 6.7244e-4 },
      "config-fingerprint": { p50: 8.6946e-5, p99: 1.4407e-4 },
      "supervisor-lane-start": { p50: 1.5358e-3, p99: 4.6832e-3 },
    });
  });

  it("plans 1,100 loaded samples per window at no less than 5 probe calls per second", () => {
    expect(probeRate(60_000)).toBe(19);
    expect(probeRate(600_000)).toBe(5);
    expect(probeRate(0)).toBe(5);
  });
});

// ratios far below every pin (1e-7 ms against the CPU probe's 2 ms)
const fastPath = () =>
  Object.fromEntries(inventoryComponents().map((c) => [c, constant(RULES.pathSamples, 1e-7)]));
const UNSET: Pin = { p50: null, p99: null };

describe("calibration", () => {
  const probeOptions = {
    outDir: "/nonexistent",
    engineSocket: "/nonexistent.sock",
    engineUrl: "http://127.0.0.1:1",
    stagingDir: "/nonexistent",
    image: "sha256:0",
    pgUrl: "postgres://127.0.0.1:1/none",
  };

  it("takes a self-test's sample scale only in (0, 1] and never on a reference host", async () => {
    // both refuse before the probe touches PostgreSQL or starts a process
    await expect(startCalibrationProbe({ ...probeOptions, sampleScale: 0 })).rejects.toThrow(
      /sample scale must be in \(0, 1\]/,
    );
    await expect(
      startCalibrationProbe({ ...probeOptions, sampleScale: 0.01, referenceHost: true }),
    ).rejects.toThrow(/reference-host calibration takes every rule's full sample count/);
  });

  it("waits for the full Engine route before starting calibration", async () => {
    const events: string[] = [];
    const probe = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      events.push(String(url));
      return new Response(null, { status: events.length === 1 ? 503 : 200 });
    });
    const connect = vi.spyOn(pg.Client.prototype, "connect").mockImplementation(() => {
      events.push("postgres");
      throw Error("stop before creating calibration resources");
    });
    try {
      await expect(startCalibrationProbe(probeOptions)).rejects.toThrow("stop before creating");
      expect(events).toEqual([
        expect.stringMatching(/\/info$/),
        expect.stringMatching(/\/info$/),
        "postgres",
      ]);
    } finally {
      probe.mockRestore();
      connect.mockRestore();
    }
  });

  it("passes a formal run's pin gate when every ratio is within its pin", () => {
    const check = checkCalibration(calibration({ path: fastPath() }), "formal");
    expect(check.reasons).toEqual([]);
    expect(check.usable).toBe(true);
    expect(check.pinGate).toBe("applied");
    expect(check.components.every((c) => c.status === "within pin")).toBe(true);
  });

  it("makes a formal run no data when a ratio is above its pin", () => {
    const check = checkCalibration(calibration(), "formal");
    expect(check.usable).toBe(false);
    expect(check.components.find((c) => c.component === "preflight")).toMatchObject({
      status: "above pin",
      ratioP50: 0.005,
    });
    // 0.005 is above every load2 pin
    for (const c of check.components)
      expect(check.reasons).toContain(`path ${c.component}: ratio above its pin`);
    // formal 4.3a needs every pin: no component is ever reported without the gate
    expect(check.components.some((c) => c.status.includes("gate not applied"))).toBe(false);
  });

  it("refuses a formal run with any single pin unset, even when every ratio is within its pin", () => {
    for (const component of inventoryComponents()) {
      const pins = { ...PINS, [component]: UNSET };
      const check = checkCalibration(calibration({ path: fastPath() }), "formal", { pins });
      expect(check.usable).toBe(false);
      expect(check.pinGate).toBe("applied");
      expect(check.reasons).toEqual([`pin unset: ${component}`]);
      expect(check.components.find((c) => c.component === component)?.status).toBe("pin unset");
    }
  });

  it("gates ci with every pin set, and reports ratios without the gate while one is unset", () => {
    expect(checkCalibration(calibration(), "ci")).toMatchObject({
      usable: false,
      pinGate: "applied",
    });
    const pins = { ...PINS, preflight: UNSET };
    const check = checkCalibration(calibration(), "ci", { pins });
    expect(check.usable).toBe(true);
    expect(check.pinGate).toBe("not applied: pins unset");
    expect(
      check.components.every((c) =>
        c.component === "preflight"
          ? c.status === "pin unset (gate not applied)"
          : c.status === "above pin (gate not applied)",
      ),
    ).toBe(true);
  });

  it("fails on too few samples and on a missing benchmark", () => {
    const short = calibration({ cpu: constant(10, 2), laneStart: constant(99, 900) });
    const { path } = calibration();
    delete path["kv-handler"];
    const check = checkCalibration({ ...short, path, missing: { "kv-handler": "no seam" } }, "ci");
    expect(check.usable).toBe(false);
    expect(check.reasons).toEqual(
      expect.arrayContaining([
        "CPU probe: 10 samples, fewer than 2000",
        "lane start probe: 99 samples, fewer than 100",
        "path benchmark missing: kv-handler (no seam)",
      ]),
    );
  });

  it("makes the run no data when a p50 moved more than 20% after the run", () => {
    const before = calibration();
    expect(recalibrationDrift(before, calibration()).ok).toBe(true);
    const slower = calibration({ cpu: constant(RULES.cpuSamples, 2.5) });
    const drift = recalibrationDrift(before, slower);
    expect(drift.ok).toBe(false);
    expect(drift.rows.find((r) => r.name === "cpu")).toMatchObject({ change: 0.25, over: true });
  });
});

describe("the formula", () => {
  it("adds the loaded chain quantile and the pinned-checked path medians, nothing else", () => {
    const e = computeExpectation("warm", ramp(1_000, 1, 2), calibration().path);
    // nearest rank: the 950th and 990th of 1,000 evenly spaced samples
    expect(e.chain.q95).toBeCloseTo(1 + 949 / 999, 9);
    expect(e.chain.q99).toBeCloseTo(1 + 989 / 999, 9);
    // 1 + 1 + 12 + 2 + 3 + 2 + 1 = 22 component runs at 0.01 ms
    expect(e.path.total).toBeCloseTo(0.22, 9);
    expect(e.e95).toBeCloseTo((e.chain.q95 ?? 0) + 0.22, 9);
    expect(e.e99).toBeCloseTo((e.chain.q99 ?? 0) + 0.22, 9);
    expect(e.noData).toBeUndefined();
  });

  it("has no expectation below 1,000 loaded samples or without a path median", () => {
    expect(computeExpectation("warm", constant(999, 1), calibration().path)).toMatchObject({
      e95: null,
      noData: "999 loaded chain samples, fewer than 1000",
    });
    const { path } = calibration();
    delete path.preflight;
    expect(computeExpectation("first-delta", constant(1_000, 1), path).noData).toBe(
      "no path p50 for preflight",
    );
    // the cold row is ruled (load2 2026-12-19): 22 warm runs and the grant check
    const cold = computeExpectation("cold", constant(1_000, 1), calibration().path);
    expect(cold.noData).toBeUndefined();
    expect(cold.e95).toBeCloseTo(1.23, 9);
    expect(computeExpectation("lane-start", constant(100, 900), path).e99).toBeCloseTo(900.01, 9);
  });

  it("seals E and its inputs with their SHA-256", () => {
    const sealed = sealExpectations({
      window: "steady",
      writtenAt: "2026-12-19T00:00:00.000Z",
      rulesSha256: expectationRulesHash(),
      calibrationSha256: "c",
      expectations: [computeExpectation("warm", constant(1_000, 1), calibration().path)],
    });
    expect(verifySeal(sealed)).toBe(true);
    expect(verifySeal({ ...sealed, writtenAt: "2026-12-19T00:00:01.000Z" })).toBe(false);
  });
});

describe("validity", () => {
  it("averages CPU pressure over the control arm and judges the rise and the pin", () => {
    expect(averagePressure({ at: 0, totalUs: 0 }, { at: 1_000, totalUs: 50_000 })).toBe(0.05);
    expect(averagePressure(null, { at: 1, totalUs: 1 })).toBeNull();
    expect(windowValidity({ controlP95: 11, firstControlP95: 10, cpuPressure: 0.05 }).status).toBe(
      "valid",
    );
    expect(windowValidity({ controlP95: 12.5, firstControlP95: 10, cpuPressure: 0 }).status).toBe(
      "invalid: host saturated",
    );
    expect(windowValidity({ controlP95: 10, firstControlP95: 10, cpuPressure: 0.11 }).status).toBe(
      "invalid: host saturated",
    );
    expect(
      windowValidity({ controlP95: 10, firstControlP95: 10, cpuPressure: null }),
    ).toMatchObject({ status: "no data", reason: "CPU pressure unreadable" });
  });
});

describe("the verdict", () => {
  const usable = { usable: true, reasons: [] };
  const valid = windowValidity({ controlP95: 10, firstControlP95: 10, cpuPressure: 0 });
  const expectation = computeExpectation("warm", constant(1_000, 3), calibration().path);
  const base = {
    quantile: "p95" as const,
    added: 3,
    expectation,
    calibration: usable,
    validity: valid,
    leak: "pass" as const,
    pathStages: "pass" as const,
    tails: [],
  };

  it("passes at or below E and misses above it", () => {
    expect(judgeLatency(base).status).toBe("PASS");
    expect(judgeLatency({ ...base, added: 3.3 })).toMatchObject({
      status: "MISS",
      reasons: ["added value above E"],
    });
  });

  it("never passes an invalid window, a failed calibration, a short sample or a leak", () => {
    const saturated = windowValidity({ controlP95: 13, firstControlP95: 10, cpuPressure: 0 });
    expect(judgeLatency({ ...base, validity: saturated }).status).toBe("invalid: host saturated");
    expect(
      judgeLatency({ ...base, calibration: { usable: false, reasons: ["pin unset: preflight"] } })
        .status,
    ).toBe("MISS");
    expect(
      judgeLatency({ ...base, floors: { isolated: 999, control: 1_200, minimum: 1_000 } }).status,
    ).toBe("MISS");
    expect(judgeLatency({ ...base, leak: "leak" }).status).toBe("MISS");
    expect(judgeLatency({ ...base, pathStages: "no data" }).status).toBe("MISS");
    expect(judgeLatency({ ...base, tails: [{ verdict: "own" }] }).status).toBe("MISS");
    expect(judgeLatency({ ...base, tails: [{ verdict: "unattributed" }] }).status).toBe("MISS");
    expect(judgeLatency({ ...base, tails: [{ verdict: "external" }] }).status).toBe("PASS");
  });

  it("checks the leak at 10% above the window's start, and no data when not measured", () => {
    const start = {
      kernelHeapAfterGcBytes: 100,
      kernelHandles: 10,
      lanes: 10,
      pgBackends: 10,
    };
    expect(leakCheck(start, { ...start, lanes: 11 }).status).toBe("pass");
    expect(leakCheck(start, { ...start, pgBackends: 12 }).status).toBe("leak");
    expect(leakCheck(start, { ...start, kernelHandles: null }).status).toBe("no data");
  });

  it("waits the idle reap interval plus the grace for risen lanes, a self-test only its share", () => {
    expect(laneReapWaitMs(120_000)).toBe(120_000 + RULES.laneStopGraceMs);
    expect(laneReapWaitMs(120_000, 0.01)).toBeCloseTo((120_000 + RULES.laneStopGraceMs) * 0.01);
  });

  it("compares the median T_c with L_c = m_c · p99_c", () => {
    const path = calibration().path;
    const within = Object.fromEntries(inventoryComponents().map((c) => [c, [0.01, 0.01, 0.5]]));
    expect(pathStageCheck("first-delta", within, pathStats(path)).status).toBe("pass");
    // frame coding runs 6 times in a first delta: L = 6 × 0.01
    const over = { ...within, "frame-coding": [0.07, 0.07] };
    expect(pathStageCheck("first-delta", over, pathStats(path))).toMatchObject({ status: "miss" });
    expect(pathStageCheck("first-delta", {}, pathStats(path)).status).toBe("no data");
  });
});

describe("tail attribution", () => {
  const tail = (sources: Partial<TailCall["sources"]>, stagesMs: number | null = 10): TailCall => ({
    id: "t",
    start: 0,
    end: 10,
    sources: {
      gc: { intervals: [] },
      stalls: { intervals: [] },
      throttled: { ms: 0 },
      waits: { ms: 0 },
      path: { ms: 0 },
      ...sources,
    },
    externalMs: 0,
    stagesMs,
  });

  it("takes the sources in order and counts overlapping time once", () => {
    const row = attributeTail(
      tail({
        gc: { intervals: [{ start: 1, end: 3 }] },
        stalls: { intervals: [{ start: 2, end: 4 }] },
        throttled: { ms: 1 },
      }),
      4,
    );
    expect(row.own).toMatchObject({ gc: 2, stalls: 1, throttled: 1, waits: 0, path: 0 });
    expect(row.ownMs).toBe(4);
    // excess 6, own 4 >= 3: ours
    expect(row.verdict).toBe("own");
  });

  it("is external below half of the excess, unattributed under 90% stage coverage", () => {
    expect(attributeTail(tail({ throttled: { ms: 2 } }), 4).verdict).toBe("external");
    expect(attributeTail(tail({}, 8.9), 4)).toMatchObject({ verdict: "unattributed" });
    expect(attributeTail(tail({ gc: null }), 4)).toMatchObject({
      verdict: "unattributed",
      note: "not measured: gc",
    });
  });
});

describe("the run's expectation verdict", () => {
  it("replaces a fixed-ms row with the expectation and leaves a window without a lane start", () => {
    const budgets: BudgetResult[] = [
      { id: "warm-p95", label: "w", target: "<= 8 ms", value: 1, unit: "ms", status: "PASS" },
      {
        id: "lane-start-p95",
        label: "l",
        target: "<= 1500 ms",
        value: null,
        unit: "ms",
        status: "PASS",
        nullPolicy: "no-lane-start",
      },
    ];
    const cal = calibration();
    const sealed = sealExpectations({
      window: "run",
      writtenAt: "2026-12-19T00:00:00.000Z",
      rulesSha256: expectationRulesHash(),
      calibrationSha256: "c",
      expectations: [computeExpectation("warm", constant(1_000, 3), cal.path)],
    });
    const judged = judgeExpectationWindow({
      budgets,
      reference: D3_BUDGETS,
      window: {
        window: "run",
        sealed,
        isolatedChainSamples: 0,
        validity: windowValidity({ controlP95: 10, firstControlP95: 10, cpuPressure: 0 }),
        leak: leakCheck(
          {
            kernelHeapAfterGcBytes: null,
            kernelHandles: null,
            lanes: 1,
            pgBackends: 1,
          },
          {
            kernelHeapAfterGcBytes: null,
            kernelHandles: null,
            lanes: 1,
            pgBackends: 1,
          },
        ),
      },
      calibration: { usable: true, reasons: [] },
      isolatedSamples: [],
      controlSamples: [],
      path: pathStats(cal.path),
    });
    expect(judged.budgets[0]).toMatchObject({
      status: "MISS",
      target: "<= E_95 3.22 ms (4 vCPU reference 8 ms)",
    });
    expect(judged.budgets[0]?.note).toContain("no data: leak check");
    expect(judged.budgets[1]).toEqual(budgets[1]);
    expect(judged.window.rows).toHaveLength(1);
  });

  it("reads T_c from the traced stages without the wait and the external time", () => {
    const stage = (name: string, startedAt: number, endedAt: number, waitMs: number | null) => ({
      stage: name,
      startedAt,
      endedAt,
      waitMs,
    });
    const sample = {
      kind: "cold",
      mcp: { requests: 1, completed: 1, serverMs: 0.5, roles: [] },
      kernel: {
        callbacks: 2,
        callbackAdmissionMs: 0,
        callbackHandlingMs: 0,
        stages: [
          stage("preflight", 0, 2, 0.2),
          stage("preflight-slot", 0, 0.3, 0.1),
          stage("config-resolution", 0.3, 0.8, 0),
          stage("grant-check", 0.8, 1.6, 0.1),
          stage("admission", 2, 2.25, null),
          stage("kv-handler", 3, 3.3, 0),
          stage("kv-handler", 4, 4.2, 0.05),
          stage("net-handler", 5, 6, 0),
        ],
        kernelQueries: [
          { statement: "select", startedAt: 0.4, endedAt: 0.6, ok: true },
          { statement: "select", startedAt: 1, endedAt: 1.4, ok: true },
          // outside every stage: not subtracted
          { statement: "select", startedAt: 7, endedAt: 8, ok: true },
        ],
        io: {
          pgBorrows: 0,
          pgWaitMs: 0,
          pgPreludeMs: 0,
          pgExecMs: 0,
          redisCommands: 2,
          redisMs: 0.2,
          redisQueueMax: null,
        },
      },
    } as unknown as Sample;
    // 1.8 own, less the slot 0.2, a config resolution stage 0.5 and the cold grant check 0.7
    expect(stageTime(sample, "preflight")).toBeCloseTo(0.4, 9);
    expect(stageTime(sample, "grant-check")).toBeCloseTo(0.3, 9);
    expect(stageTime(sample, "config-fingerprint")).toBeUndefined();
    // no schedstat off Linux: nothing subtracted
    expect(stageTime(sample, "admission")).toBeCloseTo(0.25, 9);
    expect(stageTime(sample, "kv-handler")).toBeCloseTo(0.25, 9);
    expect(stageTime(sample, "net-handler")).toBeCloseTo(0.5, 9);
    expect(stageTime(sample, "frame-coding")).toBeUndefined();
    expect(stageTime(sample, "multiplexer-borrow")).toBeUndefined();
    // a warm call's grant check is the cached admission, inside the preflight
    expect(stageTime({ ...sample, kind: "warm" } as Sample, "preflight")).toBeCloseTo(1.1, 9);
  });

  it("counts overlapping stages and round trips once: a cold policy read runs with its grant check (#2308)", () => {
    const stage = (name: string, startedAt: number, endedAt: number, waitMs: number | null) => ({
      stage: name,
      startedAt,
      endedAt,
      waitMs,
    });
    const sample = {
      kind: "cold",
      kernel: {
        callbacks: 0,
        callbackAdmissionMs: 0,
        callbackHandlingMs: 0,
        stages: [
          stage("preflight", 0, 6, 0),
          stage("grant-check", 0.1, 5.1, 0.1),
          stage("policy-read", 0.2, 5.5, 0.2),
        ],
        kernelQueries: [
          // two grant reads (a fence recheck, then the read) and the policy read beside them
          { statement: "select", startedAt: 0.15, endedAt: 3, ok: true },
          { statement: "select", startedAt: 2.5, endedAt: 4.5, ok: true },
          { statement: "select", stage: "policy-read", startedAt: 0.25, endedAt: 5, ok: true },
        ],
      },
    } as unknown as Sample;
    // 6 own, less the nested span 0.1..5.5 (5.4) without its waits (0.3): 0.9, not 0
    expect(stageTime(sample, "preflight")).toBeCloseTo(0.9, 9);
    // 4.9 own, less its own round trips' union 0.15..4.5 (4.35), not their sum (4.85) and not the
    // policy read's: 0.55
    expect(stageTime(sample, "grant-check")).toBeCloseTo(0.55, 9);
  });

  it("subtracts no pool checkout or epoch wait from a grant check: they are report only (#2308)", () => {
    const sample = {
      kind: "cold",
      kernel: {
        callbacks: 0,
        callbackAdmissionMs: 0,
        callbackHandlingMs: 0,
        stages: [
          { stage: "preflight", startedAt: 0, endedAt: 6, waitMs: 0 },
          { stage: "grant-check", startedAt: 0.1, endedAt: 5.1, waitMs: 0 },
        ],
        kernelQueries: [
          { statement: "other", wait: "epoch", startedAt: 0.2, endedAt: 1, ok: true },
          {
            statement: "other",
            wait: "acquire",
            newSession: true,
            startedAt: 1,
            endedAt: 4,
            ok: true,
          },
          { statement: "select", startedAt: 4, endedAt: 5, ok: true },
        ],
      },
    } as unknown as Sample;
    // 5 own, less only the grant read (1): 4
    expect(stageTime(sample, "grant-check")).toBeCloseTo(4, 9);
  });

  it("subtracts no policy read from a grant check that joined another call's grant read (#2308)", () => {
    const sample = {
      kind: "cold",
      kernel: {
        callbacks: 0,
        callbackAdmissionMs: 0,
        callbackHandlingMs: 0,
        stages: [
          { stage: "preflight", startedAt: 0, endedAt: 4, waitMs: 0 },
          { stage: "grant-check", startedAt: 0.1, endedAt: 3.1, waitMs: 0 },
          { stage: "policy-read", startedAt: 0.2, endedAt: 3, waitMs: 0 },
        ],
        // the joiner waits on a grant read it did not issue: only its policy read is its own
        kernelQueries: [
          { statement: "select", stage: "policy-read", startedAt: 0.3, endedAt: 2.9, ok: true },
        ],
      },
    } as unknown as Sample;
    expect(stageTime(sample, "grant-check")).toBeCloseTo(3, 9);
  });
});

describe("the recorded path frames", () => {
  it("are the inventory's frame coding of a warm call and round-trip through the kernel's coding", () => {
    expect(WARM_CALL_FRAMES).toHaveLength(INVENTORY.warm.path["frame-coding"] ?? 0);
    const callbacks = WARM_CALL_FRAMES.flatMap((f) =>
      f.t === "request" && f.method !== "invoke" ? [f.method] : [],
    );
    // 6 each way: the invocation and the 5 replies out, the 5 requests and the answer in
    expect(WARM_CALL_FRAMES.filter((f) => f.t === "reply")).toHaveLength(callbacks.length + 1);
    expect(callbacks).toEqual([
      "broker.kv.get",
      "broker.net.fetch",
      "broker.net.read",
      "broker.net.read",
      "broker.kv.set",
    ]);
    // invoke 1, the callbacks, the lane's PostgreSQL connect 2 and one leg per borrow 2
    expect(1 + callbacks.length + 2 + (INVENTORY.warm.path["multiplexer-borrow"] ?? 0)).toBe(
      INVENTORY.warm.ipc,
    );
    const limit = 16 * 1024 * 1024;
    // a byte chunk compares by its metadata and its bytes (the decoder hands back a Buffer)
    const plain = (frame: RpcFrame) =>
      "payload" in frame && frame.payload instanceof RpcByteChunk
        ? {
            ...frame,
            payload: {
              metadata: frame.payload.metadata,
              bytes: Buffer.from(frame.payload.bytes).toString("base64"),
            },
          }
        : frame;
    // the net.read body is a binary frame
    expect(
      WARM_CALL_FRAMES.filter((f) => "payload" in f && f.payload instanceof RpcByteChunk),
    ).toHaveLength(1);
    for (const frame of WARM_CALL_FRAMES) {
      const bytes = encodeFrame(frame, limit, limit);
      const header = readFrameHeader(bytes.subarray(0, 4));
      const decoded = decodeFrame(bytes.subarray(4, 4 + header.length), header.binary, 60_000);
      expect(plain(decoded)).toEqual(plain(frame));
    }
    // the lease token stays a placeholder
    expect(JSON.stringify(RECORDED_WARM_FRAMES)).toContain("LEASE_TOKEN_PLACEHOLDER_");
  });
});

describe("the lane start probe's extension", () => {
  it("is a manifest the child's defineExtension accepts (#2245: it lacked `provides`)", async () => {
    const source = Buffer.from(START_PROBE_SOURCE).toString("base64");
    const loaded = (await import(`data:text/javascript;base64,${source}`)) as {
      default: Parameters<typeof defineExtension>[0];
    };
    expect(defineExtension(loaded.default).name).toBe("isolation-load-start-probe");
  });
});

describe("lane throttling", () => {
  it("reads throttled_usec as ms and gives it as a positionless source", () => {
    const stat = "usage_usec 900\nnr_periods 10\nnr_throttled 2\nthrottled_usec 2500\n";
    expect(parseThrottledMs(stat)).toBe(2.5);
    expect(parseThrottledMs("usage_usec 900\n")).toBeNull();
    const traced = (laneThrottledMs: number | null | undefined) =>
      ({
        kernel: { callbacks: 0, callbackAdmissionMs: 0, callbackHandlingMs: 0, laneThrottledMs },
      }) as unknown as Sample;
    expect(throttledSource(traced(1.5))).toEqual({ ms: 1.5 });
    // not measured: the tail stays unattributed
    expect(throttledSource(traced(null))).toBeNull();
    expect(throttledSource(traced(undefined))).toBeNull();
  });
});

describe("kernel pauses", () => {
  const pauses = () => ({
    gc: [
      { startedAt: 100, endedAt: 103 },
      { startedAt: 120, endedAt: 121 },
    ],
    stalls: [
      { startedAt: 90, endedAt: 95, waitMs: null },
      { startedAt: 101, endedAt: 110, waitMs: 2 },
    ],
  });

  it("keeps the pauses that overlap a call and prunes the old ones", () => {
    expect(pausesBetween(pauses(), 100, 115)).toEqual({
      gc: [{ startedAt: 100, endedAt: 103 }],
      stalls: [{ startedAt: 101, endedAt: 110, waitMs: 2 }],
    });
    const kept = pauses();
    prunePauses(kept, 104);
    expect(kept).toEqual({
      gc: [{ startedAt: 120, endedAt: 121 }],
      stalls: [{ startedAt: 101, endedAt: 110, waitMs: 2 }],
    });
  });

  it("gives GC as intervals and stalls outside GC plus the child's stall", () => {
    const sample = {
      replicaAcceptedAt: 100,
      latencyMs: 15,
      kernel: {
        callbacks: 0,
        callbackAdmissionMs: 0,
        callbackHandlingMs: 0,
        pauses: pausesBetween(pauses(), 100, 115),
        childPause: { loopMaxMs: 1.5, gcMs: 1, gcCount: 1 },
      },
    } as unknown as Sample;
    const sources = pauseSources(sample);
    expect(sources.gc).toEqual({ intervals: [{ start: 0, end: 3 }] });
    // the stall 1..10 outside the GC 0..3 is 7, plus the child's 1.5
    expect(sources.stalls).toEqual({ ms: 8.5 });
    expect(pauseSources({ ...sample, kernel: undefined } as unknown as Sample)).toEqual({
      gc: null,
      stalls: null,
    });
  });
});

describe("the ramp", () => {
  it("ends at an invalid step without a bisection", async () => {
    const verdict = (members: number): StepVerdict<null> =>
      members <= 500
        ? { members, pass: true, misses: [], detail: null }
        : {
            members,
            pass: false,
            misses: ["warm-p95 (steady): invalid: host saturated"],
            saturated: true,
            detail: null,
          };
    const result = await runRamp(
      { startMembers: 500, growth: 2, maxSteps: 5, bisect: true },
      async (members) => verdict(members),
    );
    expect(result.stop).toBe("saturated");
    expect(result.steps.map((s) => s.members)).toEqual([500, 1_000]);
    expect(result.sustainable?.members).toBe(500);
  });

  it("runs a step invalid by a lane stop once more, and stops when it is invalid again", async () => {
    const laneStop = (members: number): StepVerdict<null> => ({
      members,
      pass: false,
      misses: ["warm-p95 (steady): invalid: lane stop over grace"],
      laneStop: true,
      detail: null,
    });
    const pass = (members: number): StepVerdict<null> => ({
      members,
      pass: true,
      misses: [],
      detail: null,
    });
    const config = { startMembers: 500, growth: 2, maxSteps: 6, bisect: true };
    // invalid twice in a row at 1000 members: the ramp stops there, no bisection
    const twice = await runRamp(config, async (members) =>
      members <= 500 ? pass(members) : laneStop(members),
    );
    expect(twice.stop).toBe("lane-stop");
    expect(twice.steps.map((s) => s.members)).toEqual([500, 1_000, 1_000]);
    expect(twice.sustainable?.members).toBe(500);
    // invalid once, then valid: the rerun is the step's result and the ladder goes on
    let runs = 0;
    const once = await runRamp(config, async (members) =>
      members === 1_000 && runs++ === 0
        ? laneStop(members)
        : members <= 2_000
          ? pass(members)
          : { members, pass: false, misses: ["warm-p95 (steady)"], detail: null },
    );
    expect(once.stop).toBe("miss");
    expect(once.steps.map((s) => s.members)).toEqual([500, 1_000, 1_000, 2_000, 4_000, 3_000]);
    expect(once.sustainable?.members).toBe(2_000);
  });
});

describe("calibration placement and traced crossings", () => {
  it("places a process in a slice by its cgroup v2 path segments", () => {
    const kernel = "0::/capybara.slice/capybara-kernel.slice/harness.scope\n";
    expect(inSlice(kernel, KERNEL_SLICE)).toBe(true);
    expect(inSlice(kernel, LANES_SLICE)).toBe(false);
    // a name that only contains the slice's name is another slice
    expect(inSlice("0::/user.slice/x-capybara-kernel.slice\n", KERNEL_SLICE)).toBe(false);
    // cgroup v1 lines and an unreadable file never place a process
    expect(inSlice("4:cpu:/capybara-kernel.slice\n", KERNEL_SLICE)).toBe(false);
    expect(inSlice("", KERNEL_SLICE)).toBe(false);
  });

  it("counts a model call's frames from its acceptance to its first delta", () => {
    const frame = (
      kind: "sent" | "data" | "reply" | "request",
      at: number,
      lane: string | null = "l",
      method: "net" | null = null,
    ) => ({
      lane,
      kind,
      id: 1,
      method,
      bytes: 10,
      receivedAt: at,
      decodedAt: at,
      dispatchedAt: null,
      settledAt: null,
      encodedAt: null,
      writtenAt: kind === "sent" ? at : null,
    });
    expect(
      framesUntil(
        [
          frame("sent", 5),
          frame("sent", 10),
          frame("request", 11, "l", "net"),
          frame("sent", 11),
          frame("data", 12),
          frame("sent", 13, null),
          frame("data", 20),
          frame("reply", 30),
        ],
        10,
        20,
      ),
    ).toEqual({ sent: 2, received: 3, callbacks: { net: 1 } });
  });
});

describe("the self-test scale never reaches a formal run", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));

  it("is no option of the CLI for any profile", () => {
    for (const profile of ["ci", "capacity", "scale"])
      for (const flag of ["--self-test", "--self-test-scale", "--selfTest", "--sample-scale"])
        expect(
          () => parseCli(["--profile", profile, flag, "0.01"]),
          `${profile} ${flag}`,
        ).toThrow();
    // a parsed command line carries no self-test option, so the CLI's run options cannot either
    for (const argv of [
      ["--profile", "ci"],
      ["--profile", "capacity", "--reference-host", "--mixes", "reference", "--fairness", "10m"],
    ])
      expect(JSON.stringify(parseCli(argv) ?? {})).not.toMatch(/selfTest|sampleScale/i);
    // --capacity is the kernel's capacity config, nested under `capacity`: a key in it never
    // becomes a run option
    const parsed = parseCli([
      "--profile",
      "capacity",
      "--capacity",
      '{"laneClass":"standard","selfTest":{"scale":0.01}}',
    ]);
    expect(parsed && Object.keys(parsed)).not.toContain("selfTest");
  });

  it("is made only by the harness self-tests", async () => {
    // only self-test.ts makes one and only run.ts reads it: no CLI, controller, worker or ticket
    // code under src
    const files = (await readdir(src, { recursive: true })).filter((f) => f.endsWith(".ts"));
    const users = [];
    for (const file of files) {
      const text = await readFile(join(src, file), "utf8");
      if (/selfTestScale|selfTest\b/.test(text)) users.push(file);
    }
    expect(users.sort()).toEqual(["isolation-load/run.ts", "isolation-load/self-test.ts"]);
  });

  it("refuses a forged value and a formal run before anything starts", async () => {
    const base = { profile: ciProfile, outDir: "/nonexistent/self-test" };
    // a number, a plain object and a JSON round trip of a real one are all forged
    for (const forged of [0.01, { scale: 0.01 }, JSON.parse(JSON.stringify(selfTestScale(0.01)))])
      await expect(runIsolationLoad({ ...base, selfTest: forged as never })).rejects.toThrow(
        /selfTest takes only a selfTestScale\(\) value/,
      );
    await expect(
      runIsolationLoad({ ...base, selfTest: selfTestScale(0.01), referenceHost: true }),
    ).rejects.toThrow(/not for a reference-host run/);
    await expect(
      runIsolationLoad({
        ...base,
        selfTest: selfTestScale(0.01),
        scale: {} as unknown as ScaleRound,
      }),
    ).rejects.toThrow(/not for a scale round/);
    expect(selfTestScaleOf(undefined)).toBeUndefined();
    expect(selfTestScaleOf(selfTestScale(0.01))).toBe(0.01);
    for (const scale of [0, 1, 1.5, Number.NaN]) expect(() => selfTestScale(scale)).toThrow();
  });
});

describe("the 4.3a gate round rulings (coordinator, 2026-12-19)", () => {
  const usable = { usable: true, reasons: [] };
  const valid = windowValidity({ controlP95: 10, firstControlP95: 10, cpuPressure: 0 });

  it("judges a pin overshoot again with the pinned values: same verdict valid, a flip no data", () => {
    const cal = calibration();
    const check = checkCalibration(cal, "formal");
    const variant = pinnedVariant(check, pathStats(cal.path));
    // 0.005 is above every pin: each component is taken at its pin times the CPU probe
    expect(variant?.components).toEqual(inventoryComponents());
    expect(variant?.stats.preflight).toEqual({
      p50: (PINS.preflight.p50 ?? 0) * 2,
      p99: (PINS.preflight.p99 ?? 0) * 2,
    });
    expect(pinnedVariant(checkCalibration(calibration({ path: fastPath() }), "formal"), {})).toBe(
      undefined,
    );
    const measured = computeExpectation("warm", constant(1_000, 3), cal.path);
    const pinned = withPath(measured, variant?.stats ?? {});
    expect(measured.e95).toBeCloseTo(3.22, 9);
    expect(pinned.e95 ?? 0).toBeLessThan(3.01);
    const verdict = (added: number, expectation: typeof measured) =>
      judgeLatency({
        quantile: "p95",
        added,
        expectation,
        calibration: usable,
        validity: valid,
        leak: "pass",
        pathStages: "pass",
        tails: [],
      }).status;
    // below both: the same verdict, the run stays valid
    expect([verdict(2.9, measured), verdict(2.9, pinned)]).toEqual(["PASS", "PASS"]);
    // between the two: the verdict flips, the run is no data
    expect([verdict(3.1, measured), verdict(3.1, pinned)]).toEqual(["PASS", "MISS"]);
  });

  it("reports each row under every variant and a flip when a status differs", () => {
    const cal = calibration();
    const check = checkCalibration(cal, "formal");
    const variant = pinnedVariant(check, pathStats(cal.path));
    const sealed = sealExpectations({
      window: "steady",
      writtenAt: "2026-12-19T00:00:00.000Z",
      rulesSha256: expectationRulesHash(),
      calibrationSha256: "c",
      expectations: [computeExpectation("warm", constant(1_000, 3), cal.path)],
    });
    const judged = judgeExpectationWindow({
      budgets: [
        { id: "warm-p95", label: "w", target: "<= 8 ms", value: 3.1, unit: "ms", status: "PASS" },
      ],
      reference: D3_BUDGETS,
      window: {
        window: "steady",
        sealed,
        isolatedChainSamples: 0,
        validity: valid,
        leak: leakCheck(
          { kernelHeapAfterGcBytes: 1, kernelHandles: 1, lanes: 1, pgBackends: 1 },
          { kernelHeapAfterGcBytes: 1, kernelHandles: 1, lanes: 1, pgBackends: 1 },
        ),
      },
      calibration: usable,
      isolatedSamples: [],
      controlSamples: [],
      path: pathStats(cal.path),
      variants: variant ? [variant] : [],
    });
    // no traced isolated sample: T_c is no data in both, so both miss and nothing flips
    expect(judged.window.rows[0]?.variants).toEqual([
      { name: "pins", expectation: expect.any(Number), status: "MISS" },
    ]);
    expect(judged.flips).toEqual([]);
  });

  it("judges a drifted path p50 again with the post-run values; a drifted probe stays no data", () => {
    const before = calibration();
    const slowerPath = calibration({
      path: Object.fromEntries(
        inventoryComponents().map((c) => [c, constant(RULES.pathSamples, 0.013)]),
      ),
    });
    const drift = recalibrationDrift(before, slowerPath);
    expect(drift.ok).toBe(false);
    expect(driftBeyondPath(drift)).toEqual([]);
    const variant = postRunVariant(drift, pathStats(before.path), slowerPath);
    expect(variant?.name).toBe("post-run");
    expect(variant?.stats.preflight?.p50).toBeCloseTo(0.013, 9);
    const slowerCpu = calibration({ cpu: constant(RULES.cpuSamples, 2.5) });
    expect(driftBeyondPath(recalibrationDrift(before, slowerCpu))).toEqual(["cpu"]);
  });

  it("takes a lane-count rise as no leak only for pressure lanes reaped in time", () => {
    const start = { kernelHeapAfterGcBytes: 100, kernelHandles: 10, lanes: 6, pgBackends: 10 };
    const after = { ...start, lanes: 7 };
    expect(leakCheck(start, after).status).toBe("leak");
    const rise = { pressureStarts: 1, reaped: { lanes: 5, afterMs: 125_000 }, idleReapMs: 120_000 };
    const reaped = leakCheck(start, after, rise);
    expect(reaped.status).toBe("pass");
    expect(reaped.rows.find((r) => r.metric === "lanes")?.note).toContain("pressure lane");
    // a demand start, a lane still up at the bound, or one read too late is a leak
    expect(leakCheck(start, after, { ...rise, pressureStarts: 0 }).status).toBe("leak");
    expect(leakCheck(start, after, { ...rise, reaped: { lanes: 7, afterMs: 1_000 } }).status).toBe(
      "leak",
    );
    expect(
      leakCheck(start, after, {
        ...rise,
        reaped: { lanes: 6, afterMs: 120_000 + RULES.laneStopGraceMs + 1 },
      }).status,
    ).toBe("leak");
    // heap, handles and PostgreSQL backends have no exception
    expect(leakCheck(start, { ...after, pgBackends: 12 }, rise).status).toBe("leak");
  });

  it("passes a model first delta the isolated arm delivers no later than the control", () => {
    const base = {
      quantile: "p95" as const,
      expectation: undefined,
      calibration: { usable: false, reasons: ["path preflight: ratio above its pin"] },
      validity: valid,
      leak: "pass" as const,
      pathStages: "no data" as const,
      tails: [{ verdict: "unattributed" as const }],
      nothingAddedPasses: true,
    };
    expect(judgeLatency({ ...base, added: -2.46 })).toMatchObject({
      status: "PASS",
      note: "nothing added: isolated at or below the control",
    });
    expect(judgeLatency({ ...base, added: 0.5 }).status).toBe("MISS");
    expect(judgeLatency({ ...base, added: -1, leak: "leak" }).status).toBe("MISS");
    // the other rows keep the full verdict
    expect(judgeLatency({ ...base, added: -1, nothingAddedPasses: false }).status).toBe("MISS");
  });

  it("runs the traced sub-window until every tail row has its tails, and checks lane stops", () => {
    const sample = (workload: "connector" | "model", kind: "warm" | "cold", ms: number) =>
      ({
        ok: true,
        principal: "member",
        workload,
        kind,
        latencyMs: ms,
        ...(workload === "model" && { firstDeltaMs: ms }),
        traced: true,
      }) as unknown as Sample;
    const of = (workload: "connector" | "model", kind: "warm" | "cold", n: number) =>
      Array.from({ length: n }, (_, i) => sample(workload, kind, i));
    // 50 tails at p99 need 5,000 samples of a kind
    expect(tailCount(constant(4_999, 1).map((v, i) => v + i))).toBe(50);
    expect(tailCount([])).toBe(0);
    const full = [...of("connector", "warm", 5_000), ...of("connector", "cold", 5_000)];
    expect(tracedEnough(full)).toBe(false);
    expect(tracedEnough([...full, ...of("model", "warm", 5_000)])).toBe(true);
    // every observed idle reap must stop below the grace, or the step is invalid
    expect(laneStopCheck([])).toEqual({ maxMs: null, count: 0, ok: true });
    expect(
      laneStopCheck([
        { reapedAt: 0, goneAt: 2_500 },
        { reapedAt: 10, goneAt: 4_010 },
      ]),
    ).toEqual({ maxMs: 4_000, count: 2, ok: true });
    expect(laneStopCheck([{ reapedAt: 0, goneAt: RULES.laneStopGraceMs }]).ok).toBe(false);
  });

  it("makes a step with a lane stop over the grace invalid, not no data or a miss", () => {
    const over = windowValidity({
      controlP95: 10,
      firstControlP95: 10,
      cpuPressure: 0,
      laneStopMs: RULES.laneStopGraceMs,
    });
    expect(over.status).toBe(LANE_STOP_INVALID);
    expect(over.reason).toContain(`${RULES.laneStopGraceMs} ms`);
    // even without the pressure reading, which alone would be no data
    expect(
      windowValidity({ controlP95: 10, firstControlP95: 10, cpuPressure: null, laneStopMs: 12_000 })
        .status,
    ).toBe(LANE_STOP_INVALID);
    // a saturated host stays saturated: that ends the ramp, a rerun would not help
    expect(
      windowValidity({ controlP95: 13, firstControlP95: 10, cpuPressure: 0, laneStopMs: 12_000 })
        .status,
    ).toBe("invalid: host saturated");
    const verdict = judgeLatency({
      quantile: "p95",
      added: 1,
      expectation: undefined,
      calibration: { usable: true, reasons: [] },
      validity: over,
      leak: { status: "pass", rows: [] },
    } as unknown as Parameters<typeof judgeLatency>[0]);
    expect(verdict.status).toBe(LANE_STOP_INVALID);
    expect(
      stepMisses(
        {
          steady: [
            { id: "warm-p95", label: "", target: "", value: 1, unit: "ms", status: LANE_STOP },
          ],
          burst: [],
        } as unknown as Parameters<typeof stepMisses>[0],
        undefined,
      ),
    ).toEqual([`warm-p95 (steady): ${LANE_STOP}`]);
  });

  it("reports the net handler's excluded upstream time as its own external stage", () => {
    const check = pathStageCheck(
      "first-delta",
      { "net-handler": [1, 2, 3] },
      { "net-handler": { p50: 1, p99: 2 } } as unknown as Parameters<typeof pathStageCheck>[2],
      [5, 6, 7],
    );
    const row = check.rows.find((r) => r.component === "net-handler");
    expect(row).toMatchObject({ median: 2, externalMedian: 6 });
    expect(check.rows.filter((r) => r.externalMedian !== undefined)).toHaveLength(1);
  });

  it("takes T_c and the tails from the traced sub-window, the verdict from the window", () => {
    const cal = calibration();
    const sample = (ms: number, id: string, traced: boolean) =>
      ({
        ok: true,
        principal: "member",
        workload: "connector",
        kind: "warm",
        latencyMs: ms,
        diagnosticId: id,
        ...(traced && {
          kernel: {
            callbacks: 0,
            callbackAdmissionMs: 0,
            callbackHandlingMs: 0,
            childFrameCoding: { ms: 0.01, frames: 4 },
          },
        }),
      }) as unknown as Sample;
    const untraced = Array.from({ length: 100 }, (_, i) =>
      sample(i === 99 ? 9 : 1, `w-${i}`, false),
    );
    const traced = Array.from({ length: 100 }, (_, i) => sample(i, `t-${i}`, true));
    const judged = judgeExpectationWindow({
      budgets: [
        { id: "warm-p95", label: "w", target: "<= 8 ms", value: 1, unit: "ms", status: "PASS" },
      ],
      reference: D3_BUDGETS,
      window: {
        window: "steady",
        sealed: sealExpectations({
          window: "steady",
          writtenAt: "2026-12-19T00:00:00.000Z",
          rulesSha256: expectationRulesHash(),
          calibrationSha256: "c",
          expectations: [computeExpectation("warm", constant(1_000, 3), cal.path)],
        }),
        isolatedChainSamples: 0,
        validity: windowValidity({ controlP95: 10, firstControlP95: 10, cpuPressure: 0 }),
        leak: leakCheck(
          { kernelHeapAfterGcBytes: 1, kernelHandles: 1, lanes: 1, pgBackends: 1 },
          { kernelHeapAfterGcBytes: 1, kernelHandles: 1, lanes: 1, pgBackends: 1 },
        ),
      },
      calibration: { usable: true, reasons: [] },
      isolatedSamples: untraced,
      controlSamples: [],
      tracedSamples: traced,
      path: pathStats(cal.path),
    });
    // the sub-window's tails at or above its p99, never the untraced window's
    expect(judged.window.tails.warm?.map((t) => t.id)).toEqual(["t-98", "t-99"]);
  });

  it("leaves a traced call without the child's frame coding report out of T_c and the tails, and counts it", () => {
    const cal = calibration();
    const kernel = { callbacks: 0, callbackAdmissionMs: 0, callbackHandlingMs: 0 };
    const sample = (ms: number, id: string, coded: boolean, kind: "warm" | "cold" = "warm") =>
      ({
        ok: true,
        principal: "member",
        workload: "connector",
        kind,
        latencyMs: ms,
        diagnosticId: id,
        traced: true,
        kernel: { ...kernel, ...(coded && { childFrameCoding: { ms: 0.01, frames: 4 } }) },
      }) as unknown as Sample;
    // a lane started before tracing: its first traced call has no child report, and it is slow
    const coded = Array.from({ length: 100 }, (_, i) => sample(i, `t-${i}`, true));
    const gaps = Array.from({ length: 3 }, (_, i) => sample(1_000 + i, `gap-${i}`, false));
    const coldGap = sample(2_000, "gap-cold", false, "cold");
    const traced = [...coded, ...gaps, coldGap];
    expect(childCodingGaps(traced)).toEqual({ warm: 3, cold: 1, "first-delta": 0 });
    const judged = judgeExpectationWindow({
      budgets: [
        { id: "warm-p95", label: "w", target: "<= 8 ms", value: 1, unit: "ms", status: "PASS" },
      ],
      reference: D3_BUDGETS,
      window: {
        window: "steady",
        sealed: sealExpectations({
          window: "steady",
          writtenAt: "2026-12-19T00:00:00.000Z",
          rulesSha256: expectationRulesHash(),
          calibrationSha256: "c",
          expectations: [computeExpectation("warm", constant(1_000, 3), cal.path)],
        }),
        isolatedChainSamples: 0,
        validity: windowValidity({ controlP95: 10, firstControlP95: 10, cpuPressure: 0 }),
        leak: leakCheck(
          { kernelHeapAfterGcBytes: 1, kernelHandles: 1, lanes: 1, pgBackends: 1 },
          { kernelHeapAfterGcBytes: 1, kernelHandles: 1, lanes: 1, pgBackends: 1 },
        ),
      },
      calibration: { usable: true, reasons: [] },
      isolatedSamples: coded,
      controlSamples: [],
      tracedSamples: traced,
      path: pathStats(cal.path),
    });
    // the gap calls are no tails: the tails are the coded calls' own p99
    expect(judged.window.tails.warm?.map((t) => t.id)).toEqual(["t-98", "t-99"]);
    // and the sub-window's stop condition does not count them either
    const many = (n: number, kind: "warm" | "cold", coded: boolean) =>
      Array.from({ length: n }, (_, i) => sample(i, `${kind}-${i}`, coded, kind));
    const models = Array.from(
      { length: 5_000 },
      (_, i) =>
        ({
          ok: true,
          principal: "member",
          workload: "model",
          kind: "warm",
          latencyMs: i,
          firstDeltaMs: i,
          traced: true,
        }) as unknown as Sample,
    );
    expect(
      tracedEnough([...many(5_000, "warm", true), ...many(5_000, "cold", true), ...models]),
    ).toBe(true);
    expect(
      tracedEnough([...many(5_000, "warm", false), ...many(5_000, "cold", true), ...models]),
    ).toBe(false);
  });

  it("times the new path stamps, and a model stream's stages to its first delta", () => {
    const stage = (name: string, startedAt: number, endedAt: number) => ({
      stage: name,
      startedAt,
      endedAt,
      waitMs: null,
    });
    const connector = {
      ok: true,
      workload: "connector",
      kind: "warm",
      kernel: {
        callbacks: 0,
        callbackAdmissionMs: 0,
        callbackHandlingMs: 0,
        stages: [
          stage("frame-coding", 0, 0.01),
          stage("frame-coding", 1, 1.02),
          stage("multiplexer-borrow", 2, 2.05),
          stage("config-fingerprint", 3, 3.004),
        ],
        // the child's own encodes and decodes of the call's frames (ruling on #2287)
        childFrameCoding: { ms: 0.02, frames: 4 },
      },
    } as unknown as Sample;
    // both sides of the pipe, no halving factor
    expect(stageTime(connector, "frame-coding")).toBeCloseTo(0.05, 9);
    expect(stageTime(connector, "multiplexer-borrow")).toBeCloseTo(0.05, 9);
    expect(stageTime(connector, "config-fingerprint")).toBeCloseTo(0.004, 9);
    // without the child's report the call has no frame coding time, never the kernel's half
    const kernelOnly = {
      ...connector,
      kernel: { ...connector.kernel, childFrameCoding: undefined },
    } as unknown as Sample;
    expect(stageTime(kernelOnly, "frame-coding")).toBeUndefined();
    const model = {
      ok: true,
      workload: "model",
      kind: "warm",
      replicaAcceptedAt: 1_000,
      firstDeltaMs: 10,
      kernel: {
        callbacks: 0,
        callbackAdmissionMs: 0,
        callbackHandlingMs: 0,
        net: { headersMs: 2, bodyReadMs: 3 },
        stages: [
          stage("frame-coding", 1_001, 1_001.01),
          stage("net-handler", 1_002, 1_008),
          // after the first delta: a later delta's frame is not the first delta's path
          stage("frame-coding", 1_011, 1_011.5),
        ],
        // the child's coding to its first record counts, its later records do not
        childFrameCoding: { ms: 0.5, frames: 9, firstDataMs: 0.03 },
      },
    } as unknown as Sample;
    expect(stageTime(model, "frame-coding")).toBeCloseTo(0.04, 9);
    // the upstream's headers and body reads are external: the handler's own work, and the
    // excluded part its own external stage (ruling on #2287)
    expect(stageTime(model, "net-handler")).toBeCloseTo(1, 9);
    expect(netExternalMs(model)).toBe(5);
    expect(netExternalMs({ ...connector, mcp: { serverMs: 4 } } as unknown as Sample)).toBe(4);
    expect(netExternalMs(connector)).toBeUndefined();
  });

  it("judges a ramp window's lane start rows from the raw samples, never a bucket bound", () => {
    const row = (id: string) =>
      ({
        id,
        label: id,
        target: "<= 1500 ms",
        value: 1500,
        unit: "ms",
        status: "PASS",
      }) as BudgetResult;
    const samples = [...constant(98, 1_100), 1_200, 1_600];
    const [p95, p99] = withRawLaneStarts(
      [row("lane-start-p95"), row("lane-start-p99")],
      samples,
      100,
    );
    expect(p95).toMatchObject({ value: 1_100, status: "PASS" });
    expect(p99).toMatchObject({ value: 1_200, status: "PASS" });
    expect(p95?.note).toContain("raw lane start samples (N=100)");
    // the raw samples must be the histogram's starts, one for one
    expect(withRawLaneStarts([row("lane-start-p95")], samples, 99)[0]?.status).toBe(
      "invalid: lane start count mismatch",
    );
  });
});
