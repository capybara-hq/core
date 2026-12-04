import { describe, expect, it } from "vitest";
import type { Arm } from "../src/isolation-load/arm.js";
import { parseCli } from "../src/isolation-load/cli.js";
import { classify, type DriverResult, type Sample } from "../src/isolation-load/driver.js";
import { probeIsolationProfile } from "../src/isolation-load/environment.js";
import {
  orgLoad,
  poissonGapMs,
  seededRandom,
  steadyLoad,
  zipfSampler,
} from "../src/isolation-load/load-model.js";
import type { MonitorResult } from "../src/isolation-load/monitor.js";
import { D3_BUDGETS, defineProfile, parseDuration } from "../src/isolation-load/profile.js";
import { ciProfile, fullProfile, profileNamed } from "../src/isolation-load/profiles/index.js";
import {
  armReport,
  BASELINE_LIMITS,
  brokenReason,
  evaluateBudgets,
  type IsolationLoadReport,
  overheadOf,
  renderMarkdown,
} from "../src/isolation-load/report.js";
import { checkSiblingRevocation } from "../src/isolation-load/revocation.js";
import { assertRunnable, runIsolationLoad } from "../src/isolation-load/run.js";
import { added, percentile, summarize } from "../src/isolation-load/stats.js";

describe("load model (isolation capacity spec §1)", () => {
  it.each([
    [1_000, { steadyRuns: 20, burstRuns: 30, modelStreams: 30, deltaFramesPerSecond: 600 }],
    [10_000, { steadyRuns: 200, burstRuns: 300, modelStreams: 300, deltaFramesPerSecond: 6_000 }],
    [
      100_000,
      { steadyRuns: 2_000, burstRuns: 3_000, modelStreams: 3_000, deltaFramesPerSecond: 60_000 },
    ],
  ])("matches the table for a %i-member org", (members, expected) => {
    const load = orgLoad(members);
    expect(load).toMatchObject({ activeMembers: members / 10, ...expected });
    expect(load.toolInvocationsPerSecond).toBeCloseTo(expected.burstRuns * 0.2);
    expect(load.brokerCallbacksPerSecond).toBeCloseTo(expected.burstRuns * 0.6);
    expect(load.connectorSessions).toBeCloseTo(expected.burstRuns * 0.2);
    expect(load.inboundEventsPerSecond).toBeCloseTo(members * 0.002);
    expect(load.channelSendsPerSecond).toBeCloseTo(members * 0.006);
  });

  it("offers one stream per steady run and 0.2 tool calls per run per second", () => {
    expect(steadyLoad(1_000)).toEqual({
      modelStreams: 20,
      toolInvocationsPerSecond: 4,
      inboundEventsPerSecond: 2,
    });
  });

  it("draws a reproducible Zipf population with a heavy head", () => {
    const draws = (seed: number) => {
      const sample = zipfSampler(1_000, 1.1, seededRandom(seed));
      return Array.from({ length: 20_000 }, () => sample());
    };
    const first = draws(7);
    expect(draws(7)).toEqual(first);
    expect(first.every((rank) => rank >= 0 && rank < 1_000)).toBe(true);
    const counts = new Map<number, number>();
    for (const rank of first) counts.set(rank, (counts.get(rank) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    expect(top).toBe(0);
    // The ten most active members (1%) carry far more than 1% of the activity.
    const head = first.filter((rank) => rank < 10).length / first.length;
    expect(head).toBeGreaterThan(0.3);
  });

  it("spaces Poisson arrivals around the mean gap", () => {
    const random = seededRandom(3);
    const gaps = Array.from({ length: 10_000 }, () => poissonGapMs(4, random));
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    expect(mean).toBeGreaterThan(225);
    expect(mean).toBeLessThan(275);
    expect(poissonGapMs(0, random)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("statistics", () => {
  it("uses nearest-rank percentiles and subtracts arms percentile by percentile", () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(values, 99)).toBe(99);
    expect(percentile([], 95)).toBeNull();
    const isolated = summarize(values.map((v) => v + 3));
    const control = summarize(values);
    expect(added(isolated, control)).toEqual({ p50: 3, p95: 3, p99: 3 });
    expect(added(summarize([]), control)).toEqual({ p50: null, p95: null, p99: null });
  });
});

describe("profiles", () => {
  it("validates both profiles and runs only the ci shape", () => {
    expect(defineProfile(ciProfile)).toEqual(ciProfile);
    expect(defineProfile(fullProfile)).toEqual(fullProfile);
    expect(profileNamed("ci")).toBe(ciProfile);
    expect(() => profileNamed("nope")).toThrow(/Unknown profile "nope"/);
    expect(ciProfile).toMatchObject({
      replicas: [2],
      deployments: [{ orgs: [{ members: 1_000, heavyPrincipals: 1 }] }],
      durationMs: 300_000,
      budgets: D3_BUDGETS,
    });
    expect(fullProfile.replicas).toEqual([2, 4, 8, 16]);
    expect(fullProfile.deployments.map((d) => d.orgs.map((o) => o.members))).toEqual([
      [10_000],
      [100_000],
      [100_000, 5_000, 5_000, 5_000, 5_000],
    ]);
    expect(() => assertRunnable(ciProfile)).not.toThrow();
    expect(() => assertRunnable(fullProfile)).toThrow(/not implemented \(task 4\.1e\/4\.3a\)/);
  });

  it("refuses to run the full profile before probing anything", async () => {
    await expect(
      runIsolationLoad({ profile: fullProfile, outDir: "/nonexistent" }),
    ).rejects.toThrow(/not implemented \(task 4\.1e\/4\.3a\)/);
  });

  it("refuses a malformed profile", () => {
    expect(() => defineProfile({ ...ciProfile, replicas: [] })).toThrow();
    expect(() => defineProfile({ ...ciProfile, durationMs: 10 })).toThrow();
  });

  it("parses durations and the command line", () => {
    expect(parseDuration("60s")).toBe(60_000);
    expect(parseDuration("90")).toBe(90_000);
    expect(parseDuration("5m")).toBe(300_000);
    expect(parseDuration("1500ms")).toBe(1_500);
    expect(() => parseDuration("soon")).toThrow(/Invalid duration/);
    expect(
      parseCli(["--", "--profile", "ci", "--duration", "60s", "--out", "x", "--control-only"]),
    ).toEqual({ profile: ciProfile, durationMs: 60_000, out: "x", controlOnly: true });
    expect(parseCli(["--help"])).toBeUndefined();
    expect(() => parseCli(["--cold-bursts", "0"])).toThrow(/positive integer/);
    expect(() => parseCli(["--profile", "huge"])).toThrow(/Unknown profile/);
  });
});

describe("isolation profile probe", () => {
  it("names why it skips", async () => {
    expect(await probeIsolationProfile({}, "darwin")).toEqual({
      ok: false,
      reason: "isolated sandboxes need Linux (this host is darwin)",
    });
    const unset = await probeIsolationProfile({}, "linux");
    expect(unset.ok).toBe(false);
    expect(!unset.ok && unset.reason).toMatch(
      /not configured \(set CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET, CAPYBARA_ISOLATION_LOAD_IMAGE, CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY\)/,
    );
    const badImage = await probeIsolationProfile(
      {
        CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET: "/run/engine.sock",
        CAPYBARA_ISOLATION_LOAD_IMAGE: "latest",
        CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY: "/srv/state",
      },
      "linux",
    );
    expect(!badImage.ok && badImage.reason).toMatch(/must be a local image ID/);
  });
});

/** A synthetic sample; the defaults describe a successful warm member connector call. */
function sample(fields: Partial<Sample>): Sample {
  return {
    arm: "control",
    phase: "steady-a",
    workload: "connector",
    principal: "member",
    member: 0,
    replica: 0,
    kind: "warm",
    issuedAt: 1_000,
    endedAt: 1_010,
    latencyMs: 10,
    ok: true,
    dispatchMs: 0.2,
    ...fields,
  };
}

const MONITOR: MonitorResult = {
  kernel: { cpuCores: 0.5, rssPeakBytes: 1, rssMeanBytes: 1 },
  postgres: { peakBackends: 3, meanBackends: 2, peakByLogin: { capybara_runtime: 3 } },
  launches: [],
  inFlight: { "0:connector": [0, 4, 12] },
};

function arm(kind: "control" | "isolated", extra: number, failures = 0) {
  const samples: Sample[] = [];
  for (let i = 0; i < 100; i++) {
    const phase = i % 2 === 0 ? "steady-a" : "steady-b";
    samples.push(sample({ arm: kind, phase, latencyMs: 10 + i / 10 + extra }));
    samples.push(
      sample({
        arm: kind,
        workload: "model",
        phase,
        latencyMs: 2_000 + extra,
        firstDeltaMs: 50 + extra,
        deltas: 40,
      }),
    );
    samples.push(sample({ arm: kind, kind: "cold", latencyMs: 12 + extra * 2 }));
    samples.push(sample({ arm: kind, workload: "channel", latencyMs: 8 + extra }));
  }
  for (let i = 0; i < failures; i++) {
    samples.push(sample({ arm: kind, ok: false, reason: "overloaded", phase: "steady-b" }));
  }
  samples.push(sample({ arm: kind, phase: "warmup", latencyMs: 9_999 }));
  const driven: DriverResult = {
    samples,
    fences: [],
    window: { start: 0, end: 10_000 },
    offered: {
      modelStreams: 20,
      toolInvocationsPerSecond: 4,
      inboundEventsPerSecond: 2,
      heavyConcurrency: 8,
    },
  };
  return armReport(kind, 2, driven, samples, MONITOR);
}

describe("report", () => {
  it("aggregates an arm without the warm-up and estimates saturation from the lane key", () => {
    const control = arm("control", 0, 2);
    expect(control.samples).toMatchObject({ total: 402, failed: 2, cold: 100 });
    expect(control.workloads.connector.warm.count).toBe(100);
    expect(control.workloads.connector.warm.max).toBeLessThan(9_999);
    expect(control.rejections).toEqual({
      total: 2,
      byReason: { overloaded: 2 },
      byWorkload: { connector: 2 },
    });
    expect(control.saturation["0:connector"]).toMatchObject({
      lanes: 1,
      peakInFlight: 12,
      peakUtilization: 1,
      peakWaiters: 12 - BASELINE_LIMITS.callsPerLane,
    });
    expect(control.model.deltasPerSecond.p50).toBeCloseTo(20);
  });

  it("keeps background calls during a grant fence out of the warm figures", () => {
    const samples = [
      sample({ issuedAt: 5 }),
      sample({ issuedAt: 15 }),
      sample({ issuedAt: 15, replica: 1 }),
    ];
    const result = classify({
      samples,
      fences: [{ replica: 0, start: 10, end: 20 }],
      window: { start: 0, end: 30 },
      offered: {
        modelStreams: 0,
        toolInvocationsPerSecond: 0,
        inboundEventsPerSecond: 0,
        heavyConcurrency: 0,
      },
    });
    expect(result.map((s) => s.kind)).toEqual(["warm", "fenced", "warm"]);
  });

  it("marks budgets PASS, MISS or SKIPPED and never throws on a miss", () => {
    const control = arm("control", 0);
    const fast = arm("isolated", 1);
    const slow = arm("isolated", 30, 3);
    const revocation = { status: "skipped" as const, reason: "needs two replicas" };
    const passing = evaluateBudgets({
      budgets: D3_BUDGETS,
      isolated: fast,
      overhead: overheadOf(fast, control),
      revocation,
    });
    const status = Object.fromEntries(passing.map((b) => [b.id, b.status]));
    expect(status).toMatchObject({
      "warm-p95": "PASS",
      "warm-p99": "PASS",
      "cold-p95": "PASS",
      rejections: "PASS",
      revocation: "SKIPPED",
      "model-first-delta": "PASS",
    });
    expect(passing.find((b) => b.id === "revocation")?.note).toBe("needs two replicas");
    expect(passing.find((b) => b.id === "warm-p95")?.value).toBeCloseTo(1);
    const missing = evaluateBudgets({
      budgets: D3_BUDGETS,
      isolated: slow,
      overhead: overheadOf(slow, control),
      revocation: {
        status: "measured",
        latencyMs: 7_000,
        waitedMs: 7_000,
        reason: "refused",
        epoch: { before: "1", after: "2" },
      },
    });
    const missed = Object.fromEntries(missing.map((b) => [b.id, b]));
    expect(missed["warm-p95"]?.status).toBe("MISS");
    expect(missed["cold-p95"]?.status).toBe("MISS");
    expect(missed.rejections).toMatchObject({ status: "MISS", value: 3, note: "overloaded: 3" });
    expect(missed.revocation).toMatchObject({ status: "MISS", value: 7_000 });
    const skipped = evaluateBudgets({ budgets: D3_BUDGETS, revocation, skipReason: "no Linux" });
    expect(skipped.every((b) => b.status === "SKIPPED" && b.note === "no Linux")).toBe(true);
    expect(new Set(skipped.map((b) => b.id)).size).toBe(skipped.length);
  });

  it("renders the budget table and says why a run was skipped", () => {
    const control = arm("control", 0);
    const isolated = arm("isolated", 2, 1);
    const overhead = overheadOf(isolated, control);
    const revocation = {
      status: "measured" as const,
      latencyMs: 1_250,
      waitedMs: 1_250,
      reason: "refused",
      epoch: { before: "4", after: "5" },
    };
    const report: IsolationLoadReport = {
      harness: "isolation-load",
      version: 1,
      profile: "ci",
      status: "completed",
      startedAt: "2026-12-04T00:00:00.000Z",
      finishedAt: "2026-12-04T00:10:00.000Z",
      host: { platform: "linux", arch: "x64", node: "v24", cpus: 4, memoryBytes: 8 * 1024 ** 3 },
      isolation: { available: true, image: `sha256:${"a".repeat(64)}` },
      baseline: BASELINE_LIMITS,
      arms: { control, isolated },
      overhead,
      revocation,
      budgets: evaluateBudgets({ budgets: D3_BUDGETS, isolated, overhead, revocation }),
      notes: ["Measured by the harness."],
    };
    const markdown = renderMarkdown(report);
    expect(markdown).toContain("## Budgets (D3, advisory)");
    expect(markdown).toMatch(
      /\| Added warm p95 \(connector call, cached grant\) \| <= 5 ms \| 2\.00 ms \| PASS \|/,
    );
    expect(markdown).toMatch(
      /\| Rejected isolated calls at target load \| <= 0 \| 1 \| MISS \| overloaded: 1 \|/,
    );
    expect(markdown).toContain(
      "Sibling-replica revocation: 1250.00 ms (refused), grant epoch 4 -> 5.",
    );
    expect(markdown).toContain("- Measured by the harness.");
    expect(brokenReason(report)).toBeUndefined();
    expect(
      brokenReason({
        ...report,
        arms: { control, isolated: { ...isolated, samples: { ...isolated.samples, ok: 0 } } },
      }),
    ).toMatch(/isolated arm produced no successful calls \(overloaded: 1\)/);
    expect(brokenReason({ ...report, arms: {} })).toMatch(/control arm/);
    expect(renderMarkdown({ ...report, status: "skipped", skipReason: "no Linux" })).toContain(
      "**SKIPPED:** no Linux",
    );
    expect(brokenReason({ ...report, status: "skipped", arms: {} })).toBeUndefined();
  });
});

describe("sibling-replica revocation check", () => {
  function fakeArm(refuseAfter: number, steps: string[]) {
    let calls = 0;
    let disabled = false;
    const arm = {
      replicas: [{}, {}],
      dropHints: (replica: number) => steps.push(`drop hints ${replica}`),
      disable: async (replica: number, workload: string) => {
        disabled = true;
        steps.push(`disable ${workload} on ${replica}`);
      },
    } as unknown as Arm;
    const probe = async (replica: number) => {
      steps.push(`call ${replica}`);
      if (!disabled) return;
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("busy"), { code: "overloaded" });
      if (calls > refuseAfter) throw Object.assign(new Error("refused"), { code: "refused" });
    };
    return { arm, probe };
  }

  it("drops the sibling's hints, switches off on replica 0 and waits for a refusal on replica 1", async () => {
    const steps: string[] = [];
    const { arm, probe } = fakeArm(2, steps);
    const epochs = ["7", "8"];
    const result = await checkSiblingRevocation({
      arm,
      databaseUrl: "postgres://unused",
      probe,
      deadlineMs: 5_000,
      readEpoch: async () => epochs.shift() ?? "8",
    });
    expect(steps.slice(0, 3)).toEqual(["drop hints 1", "call 1", "disable connector on 0"]);
    expect(steps.slice(3).every((step) => step === "call 1")).toBe(true);
    expect(result).toMatchObject({
      status: "measured",
      reason: "refused",
      epoch: { before: "7", after: "8" },
    });
    expect(result.status === "measured" && result.latencyMs).toEqual(expect.any(Number));
  });

  it("reports no refusal with the last other error when the deadline passes", async () => {
    const { arm, probe } = fakeArm(Number.POSITIVE_INFINITY, []);
    const epochs = ["1", "2"];
    const result = await checkSiblingRevocation({
      arm,
      databaseUrl: "postgres://unused",
      probe,
      deadlineMs: 60,
      readEpoch: async () => epochs.shift() ?? "2",
    });
    expect(result).toMatchObject({ status: "measured", latencyMs: null, reason: "overloaded" });
  });

  it("fails as a broken harness when the switch-off leaves the epoch unchanged", async () => {
    const { arm, probe } = fakeArm(0, []);
    await expect(
      checkSiblingRevocation({
        arm,
        databaseUrl: "postgres://unused",
        probe,
        deadlineMs: 5_000,
        readEpoch: async () => "3",
      }),
    ).rejects.toThrow("did not advance the grant epoch (still 3)");
  });

  it("skips with one replica", async () => {
    const arm = { replicas: [{}] } as unknown as Arm;
    await expect(
      checkSiblingRevocation({
        arm,
        databaseUrl: "postgres://unused",
        probe: async () => {},
        deadlineMs: 5_000,
      }),
    ).resolves.toEqual({ status: "skipped", reason: "needs two replicas" });
  });
});
