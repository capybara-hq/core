import { describe, expect, it } from "vitest";
import { kernelTiming, type Sample } from "../src/isolation-load/driver.js";
import { RpcFrameAggregator } from "../src/isolation-load/kernel-io-trace.js";
import { summarizePreflight } from "../src/isolation-load/kernel-trace.js";
import { type LaneCpuSample, summarizeLaneCpu } from "../src/isolation-load/lane-cpu.js";
import {
  callResiduals,
  joinMcpTraffic,
  summarizeMemberStages,
} from "../src/isolation-load/member-stages.js";
import { checkPlacement, laneReadyTimes } from "../src/isolation-load/placement.js";
import {
  parseCpuPressure,
  parseSchedulerWait,
  pressureDelta,
  schedulerWaitDelta,
} from "../src/isolation-load/resource-diagnostics.js";

describe("isolation load Linux pressure", () => {
  it("preserves missing counters instead of recording zero pressure", () => {
    expect(parseCpuPressure("some avg10=0 avg60=0 avg300=0 total=87\n")).toEqual({
      someUs: 87,
      fullUs: null,
    });
    expect(parseCpuPressure("unavailable")).toBeNull();
    expect(pressureDelta({ someUs: 10, fullUs: 8 }, { someUs: 15, fullUs: 2 })).toEqual({
      someUs: 5,
      fullUs: null,
    });
  });

  it("takes run-queue wait from schedstat and discards a reused PID", () => {
    expect(parseSchedulerWait("3651234 2000019 12\n")).toBe(2000019);
    expect(parseSchedulerWait("unavailable")).toBeNull();
    expect(
      schedulerWaitDelta({ started: "12", waitNs: 100 }, { started: "13", waitNs: 500 }),
    ).toBeNull();
    expect(schedulerWaitDelta({ started: "12", waitNs: 100 }, { started: "12", waitNs: 500 })).toBe(
      400,
    );
  });
});

describe("isolation load call stages", () => {
  it("subtracts paired call spans and uses a common denominator for each named tail", () => {
    const base: Sample = {
      arm: "control",
      phase: "steady-b",
      workload: "connector",
      principal: "member",
      member: 1,
      replica: 0,
      kind: "warm",
      ok: true,
      issuedAt: 0,
      endedAt: 0,
      latencyMs: 1,
      handlerMs: 1,
      dispatchMs: 0,
      driverRoundTripMs: 1,
      connectorTiming: { upstreamMs: 0, sqlMs: 0, kvMs: 0 },
    };
    const call = (
      latencyMs: number,
      driverRoundTripMs: number,
      handlerMs: number,
      upstreamMs: number,
    ) => ({
      ...base,
      latencyMs,
      driverRoundTripMs,
      handlerMs,
      dispatchMs: latencyMs === 20 ? 7 : 13,
      connectorTiming: { upstreamMs, sqlMs: 0, kvMs: 0 },
    });
    const a = call(100, 110, 80, 30);
    const b = call(90, 180, 60, 10);
    const c: Sample = call(80, 200, 40, 10);
    delete c.connectorTiming;
    const d = call(20, 220, 10, 4);
    expect(callResiduals(a)).toEqual({
      handlerOutsideMcpMs: 50,
      externalIpcResidualMs: 10,
      replicaUncoveredMs: 7,
    });
    const phase = summarizeMemberStages([...Array<Sample>(37).fill(base), a, b, c, d], 1)[0]
      ?.phases[2];
    expect(phase?.tails).toMatchObject({
      byReplicaLatency: {
        selectedCalls: 3,
        pairedCalls: 2,
        means: {
          handlerOutsideMcpMs: 50,
          externalIpcResidualMs: 50,
          replicaUncoveredMs: 12,
        },
      },
      byDriverRtt: {
        selectedCalls: 3,
        pairedCalls: 2,
        means: {
          handlerOutsideMcpMs: 28,
          externalIpcResidualMs: 145,
          replicaUncoveredMs: 10,
        },
      },
    });
  });

  it("joins the requests by call and measures each clock interval independently", () => {
    const member: Sample = {
      arm: "isolated",
      phase: "steady-b",
      workload: "connector",
      principal: "member",
      member: 1,
      replica: 0,
      kind: "warm",
      ok: true,
      diagnosticId: "load-isolated-1",
      issuedAt: 1,
      replicaAcceptedAt: 3,
      replicaCompletedAt: 13,
      endedAt: 16,
      latencyMs: 10,
      handlerMs: 8,
      connectorTiming: { upstreamMs: 4, sqlMs: 2, kvMs: 1 },
    };
    const other: Sample = { ...member, arm: "control", diagnosticId: "load-control-1" };
    joinMcpTraffic(
      [member, other],
      [
        {
          completed: true,
          role: "upstream",
          id: "load-isolated-1",
          elapsedMs: 1,
          httpMethod: "POST",
          method: "tools/call",
          status: 200,
        },
      ],
      0,
    );
    expect(member.mcp).toMatchObject({ requests: 1, completed: 1, serverMs: 1 });
    expect(other.mcp?.requests).toBe(0);
    const stages = summarizeMemberStages([member], 1)[0]?.phases[2]?.stages;
    expect(stages).toMatchObject({
      inboundMs: { p95: 2 },
      outboundMs: { p95: 3 },
      upstreamResidualMs: { p95: 3 },
      requests: { count: 1, p95: 1 },
    });
  });
});

describe("isolation load lane placement acceptance", () => {
  const timing = (laneId: string): NonNullable<Sample["timing"]> => ({
    preflightMs: 0,
    fairQueueMs: 0,
    laneAdmissionMs: 0,
    requestTransportMs: 0,
    childMs: 0,
    responseTransportMs: 0,
    principalReserved: 1,
    laneReserved: 1,
    laneSlots: 16,
    readySlots: 16,
    configuredSlots: 128,
    laneId,
  });
  const call = (
    phase: Sample["phase"],
    principal: Sample["principal"],
    replica: number,
    laneId: string,
    issuedAt: number,
    handlerMs: number,
    brokeredMs: number,
  ): Sample => ({
    arm: "isolated",
    phase,
    workload: "connector",
    principal,
    member: 1,
    replica,
    kind: "warm",
    ok: true,
    issuedAt,
    // The replica accepts the call 0.5 ms after the driver issued it.
    replicaAcceptedAt: issuedAt + 0.5,
    endedAt: issuedAt + handlerMs,
    latencyMs: handlerMs,
    handlerMs,
    dispatchMs: 2,
    connectorTiming: { kvMs: brokeredMs, sqlMs: 0, upstreamMs: 0 },
    timing: timing(laneId),
  });
  // The lane's cgroup counters: cumulative usage (µs), periods, throttled periods and throttled
  // time (µs), per second, over 10 ms periods.
  const cpu = (
    laneId: string,
    rows: [at: number, usage: number, periods: number, throttled: number, throttledUsec: number][],
  ) =>
    rows.map(
      ([at, usageUsec, periods, throttledPeriods, throttledUsec]): LaneCpuSample => ({
        laneId,
        at,
        quota: "5000 10000",
        usageUsec,
        periods,
        throttledPeriods,
        throttledUsec,
      }),
    );

  it("judges a lane started under load only after it was ready and keeps the whole phase", () => {
    const window = { start: 0, end: 11_000 };
    const heavyStartedAt = 4_000;
    // "fresh" starts in the heavy phase: its first second is a throttled start-up burst.
    const fresh = cpu("fresh", [
      [5_000, 0, 0, 0, 0],
      [6_000, 500_000, 10, 8, 400_000],
      [7_000, 520_000, 20, 8, 400_000],
      [10_000, 580_000, 50, 8, 400_000],
    ]);
    const home = cpu("home", [
      [1_000, 0, 0, 0, 0],
      [4_000, 30_000, 30, 0, 0],
      [10_000, 2_130_000, 90, 6, 60_000],
    ]);
    const samples = [
      call("steady-a", "member", 0, "home", 1_000, 10, 9.9),
      call("steady-a", "member", 1, "other", 1_000, 10, 9.9),
      call("steady-b", "heavy", 0, "home", 4_500, 20, 19.9),
      call("steady-b", "member", 0, "fresh", 5_997.5, 30, 29.9),
      call("steady-b", "member", 1, "other", 6_000, 12, 11.9),
    ];
    const ready = laneReadyTimes(samples);
    expect(ready.get("fresh")).toBe(6_000);
    // Many short throttles at 10 ms periods: half of its periods, but 1% of its time (review M1).
    const other = cpu("other", [
      [1_000, 0, 0, 0, 0],
      [4_000, 10_000, 30, 0, 0],
      [10_000, 40_000, 90, 30, 60_000],
    ]);
    const lanes = summarizeLaneCpu([...fresh, ...home, ...other], window, heavyStartedAt, ready);
    const freshLane = lanes.find((lane) => lane.laneId === "fresh");
    expect(freshLane?.heavy?.throttledFraction).toBeCloseTo(8 / 50);
    expect(freshLane?.heavy?.throttledShare).toBeCloseTo(0.08);
    expect(freshLane?.heavyAfterReady?.throttledFraction).toBe(0);
    expect(freshLane?.heavyAfterReady?.throttledShare).toBe(0);
    const otherLane = lanes.find((lane) => lane.laneId === "other");
    expect(otherLane?.heavy?.throttledFraction).toBeCloseTo(0.5);
    expect(otherLane?.heavy?.throttledShare).toBeCloseTo(0.01);
    expect(freshLane?.heavyAfterReady?.meanCores).toBeCloseTo(0.02);

    const placement = checkPlacement(samples, lanes);
    expect(placement.lanes.map(({ laneId, pass }) => [laneId, pass])).toEqual([
      ["home", null],
      ["fresh", true],
      ["other", true],
    ]);
    expect(placement.lanes[1]?.wholePhase?.throttledFraction).toBeCloseTo(8 / 50);
    expect(placement.lanes[1]?.wholePhase?.throttledShare).toBeCloseTo(0.08);
    expect(placement.limits.laneThrottled).toBe(0.025);
    // The member's in-lane time is 0.1 ms in both phases; its handler tripled on replica 0.
    expect(placement.inLane[0]).toMatchObject({ replica: 0, heavy: true, pass: true });
    expect(placement.inLane[0]?.handlerRise).toBeCloseTo(2);
    expect(placement.replicaDifference).toBeCloseTo(2 - 0.2);
    expect(placement.pass).toBe(true);
  });

  it("fails a member lane under pressure after it was ready and a member's in-lane rise", () => {
    const lanes = summarizeLaneCpu(
      cpu("shared", [
        [1_000, 0, 0, 0, 0],
        [4_000, 30_000, 30, 0, 0],
        [10_000, 2_130_000, 90, 6, 180_000],
      ]),
      { start: 0, end: 11_000 },
      4_000,
      new Map([["shared", 1_000]]),
    );
    const samples = [
      call("steady-a", "member", 0, "shared", 1_000, 10, 9),
      call("steady-b", "heavy", 0, "shared", 4_500, 20, 19.9),
      call("steady-b", "member", 0, "shared", 5_000, 14, 10),
    ];
    const placement = checkPlacement(samples, lanes);
    // 2.1 cores-seconds over 6 s on a 0.5-core quota is 70%; 180 ms of 6 s (3%) was throttled.
    expect(placement.lanes[0]?.afterReady?.cpuOfQuota).toBeCloseTo(0.7);
    expect(placement.lanes[0]?.afterReady?.throttledShare).toBeCloseTo(0.03);
    expect(placement.lanes[0]?.pass).toBe(false);
    expect(placement.inLane[0]).toMatchObject({
      baselineMs: 1,
      heavyMs: 4,
      limitMs: 2,
      pass: false,
    });
    expect(placement.pass).toBe(false);
  });

  it("ignores a sample without the replica's acceptance time when finding lane readiness", () => {
    const early = call("steady-b", "member", 0, "lane", 1_000, 5, 4.9);
    delete early.replicaAcceptedAt;
    expect(laneReadyTimes([early, call("steady-b", "member", 0, "lane", 2_000, 5, 4.9)])).toEqual(
      new Map([["lane", 2_002.5]]),
    );
  });

  it("reports no data instead of a pass when a member lane has no CPU samples", () => {
    const samples = [
      call("steady-a", "member", 0, "member-lane", 1_000, 10, 9.9),
      call("steady-b", "heavy", 0, "heavy-lane", 4_500, 20, 19.9),
      call("steady-b", "member", 0, "member-lane", 5_000, 10, 9.9),
    ];
    // In-lane time passes, but no lane CPU was sampled at all.
    const placement = checkPlacement(samples, []);
    expect(placement.inLane[0]?.pass).toBe(true);
    expect(placement.lanes.find((lane) => lane.laneId === "member-lane")?.pass).toBeNull();
    expect(placement.pass).toBeNull();
    // Heavy calls without any member lane on the loaded replica are no data as well.
    const unjudged = checkPlacement(
      [
        call("steady-a", "member", 0, "member-lane", 1_000, 10, 9.9),
        call("steady-b", "heavy", 0, "heavy-lane", 4_500, 20, 19.9),
        call("steady-b", "member", 1, "other", 5_000, 10, 9.9),
      ],
      [],
    );
    expect(unjudged.pass).toBeNull();
  });
});

describe("isolation load kernel trace (plan 2.2h step 0)", () => {
  const sample = (fields: Partial<Sample>): Sample => ({
    arm: "isolated",
    phase: "steady-b",
    workload: "connector",
    principal: "member",
    member: 1,
    replica: 0,
    kind: "warm",
    ok: true,
    issuedAt: 0,
    endedAt: 0,
    latencyMs: 1,
    ...fields,
  });

  it("splits a call's PostgreSQL borrows and Redis commands into their stages (#1519)", () => {
    const kernel = kernelTiming({
      callbacks: [],
      pgBorrows: [
        {
          lane: "l",
          queuedAt: 10,
          assignedAt: 13,
          preparedAt: 14,
          roundTrips: 2,
          prepared: false,
          preparedAhead: true,
          logins: 1,
          busy: false,
          endedAt: 20,
          outcome: "released",
        },
        // Prepared ahead by the borrow before: it waited 0.5 for that prelude, ran none itself.
        {
          lane: "l",
          queuedAt: 21,
          assignedAt: 21,
          preparedAt: 21.5,
          roundTrips: 1,
          prepared: true,
          preparedAhead: false,
          logins: 0,
          busy: false,
          endedAt: 23,
          outcome: "released",
        },
        // Refused before a backend: all of it is the wait.
        {
          lane: "l",
          queuedAt: 30,
          assignedAt: null,
          preparedAt: null,
          roundTrips: 0,
          prepared: false,
          preparedAhead: false,
          logins: 0,
          busy: true,
          endedAt: 32,
          outcome: "refused",
        },
      ],
      redis: [
        { op: "kv.get", queueDepth: 4, enqueuedAt: 1, repliedAt: 2.5, ok: true },
        { op: "kv.set", queueDepth: null, enqueuedAt: 3, repliedAt: 4, ok: true },
      ],
    });
    expect(kernel.io).toEqual({
      pgBorrows: 3,
      pgWaitMs: 5,
      pgPreludeMs: 1.5,
      // the first borrow's own and the one it ran ahead; the second ran none; the refused none
      pgPreludes: 2,
      pgPrepared: 1,
      pgLogins: 1,
      pgBusy: 1,
      pgExecMs: 7.5,
      redisCommands: 2,
      redisMs: 2.5,
      redisQueueMax: 4,
    });
    expect(kernelTiming({ callbacks: [] })).not.toHaveProperty("io");
  });

  it("splits a call's PostgreSQL connection handshakes into their stages (#1519)", () => {
    const kernel = kernelTiming({
      callbacks: [],
      pgConnects: [
        {
          lane: "l",
          acceptedAt: 100,
          startupAt: 101,
          issuedAt: 104,
          authAt: 106,
          readyAt: 106.5,
          outcome: "ready",
        },
        // Refused at its token: no lease issued, the rest of its time is the token check.
        {
          lane: "l",
          acceptedAt: 200,
          startupAt: 202,
          issuedAt: null,
          authAt: null,
          readyAt: null,
          outcome: "refused",
        },
      ],
    });
    expect(kernel.io).toMatchObject({
      pgConnects: 2,
      pgStartupMs: 3,
      pgLeaseMs: 3,
      pgAuthMs: 2,
      pgReadyMs: 0.5,
    });
  });

  it("counts no lease wait for a child that leased before it connected (#2197 review)", () => {
    const kernel = kernelTiming({
      callbacks: [],
      pgConnects: [
        {
          lane: "l",
          issuedAt: 95,
          acceptedAt: 100,
          startupAt: 101,
          authAt: 103,
          readyAt: 103.5,
          outcome: "ready",
        },
      ],
    });
    // auth counts from the startup, not from the earlier lease
    expect(kernel.io).toMatchObject({ pgStartupMs: 1, pgLeaseMs: 0, pgAuthMs: 2, pgReadyMs: 0.5 });
  });

  it("splits a call's ctx.net.fetch path into its stages and body reads (#1519)", () => {
    const callback = (
      method: string,
      arrivedAt: number,
      dispatchedAt: number,
      settledAt: number,
    ) => ({
      method,
      arrivedAt,
      dispatchedAt,
      settledAt,
      ok: true,
    });
    const kernel = kernelTiming({
      callbacks: [
        callback("broker.kv.get", 0, 0.5, 1),
        callback("broker.net.fetch", 10, 10.5, 16),
        callback("broker.net.read", 17, 17.25, 18),
        callback("broker.net.read", 18.5, 18.5, 18.75),
      ],
      netFetches: [
        {
          startedAt: 10.75,
          checkStartedAt: 11,
          checkedAt: 11.25,
          lookups: 0,
          requestStartedAt: 13.25,
          headersAt: 15.5,
          connects: 1,
          connectMs: 1.5,
          reused: 0,
          endedAt: 15.75,
          ok: true,
        },
      ],
    });
    expect(kernel.net).toEqual({
      fetches: 1,
      failed: 0,
      fetchAdmissionMs: 0.5,
      fetchWaitMs: 0.25,
      policyMs: 0.25,
      lookupMs: 0.25,
      lookups: 0,
      dispatchMs: 2,
      connects: 1,
      connectMs: 1.5,
      reused: 0,
      headersMs: 2.25,
      replyMs: 0.5,
      bodyReads: 2,
      bodyReadAdmissionMs: 0.25,
      bodyReadMs: 1,
    });
    // A refused fetch adds no stage it never reached; untraced calls carry no net block.
    const refused = kernelTiming({
      callbacks: [callback("broker.net.fetch", 0, 1, 3)],
      netFetches: [
        {
          startedAt: 1.5,
          checkStartedAt: null,
          checkedAt: null,
          lookups: 0,
          requestStartedAt: null,
          headersAt: null,
          connects: 0,
          connectMs: 0,
          reused: 0,
          endedAt: 2,
          ok: false,
        },
      ],
    });
    expect(refused.net).toMatchObject({ fetches: 1, failed: 1, policyMs: 0, headersMs: 0 });
    expect(kernelTiming({ callbacks: [callback("broker.kv.get", 0, 1, 2)] })).not.toHaveProperty(
      "net",
    );
  });

  it("aggregates RPC frame stages by phase, kind and method class (#1519)", () => {
    const frames = new RpcFrameAggregator();
    const base = { lane: "l", id: 1, bytes: 10, receivedAt: 0, decodedAt: 1 };
    frames.observe(
      {
        ...base,
        kind: "request",
        method: "kv",
        dispatchedAt: 3,
        settledAt: 7,
        encodedAt: 7.5,
        writtenAt: 8,
      },
      "steady-a",
    );
    frames.observe(
      {
        ...base,
        kind: "reply",
        method: null,
        dispatchedAt: null,
        settledAt: 2,
        encodedAt: null,
        writtenAt: null,
      },
      null,
    );
    const [none, steady] = frames.rows();
    expect(none).toMatchObject({ phase: "none", kind: "reply", frames: 1 });
    expect(none?.dispatchMs.p50).toBe(1);
    expect(none?.handlerMs.count).toBe(0);
    expect(steady).toMatchObject({ phase: "steady-a", kind: "request", method: "kv", frames: 1 });
    expect(steady?.decodeMs.p50).toBe(1);
    expect(steady?.dispatchMs.p50).toBe(2);
    expect(steady?.handlerMs.p50).toBe(4);
    expect(steady?.encodeMs.p50).toBe(0.5);
    expect(steady?.writeMs.p50).toBe(0.5);
  });

  it("retains bounded policy timing and callback methods for spans", () => {
    const callbacks = [
      { method: "broker.net.read", arrivedAt: 1, dispatchedAt: 2, settledAt: 4, ok: true },
    ];
    expect(kernelTiming({ callbacks, policyMs: 0 })).toMatchObject({
      policyMs: 0,
      methods: callbacks,
    });
    expect(kernelTiming({ callbacks })).not.toHaveProperty("methods");
  });

  it("splits the brokered spans into kernel admission, kernel handling and the rest", () => {
    const kernel = kernelTiming({
      callbacks: [
        { method: "kv.get", arrivedAt: 10, dispatchedAt: 11, settledAt: 13, ok: true },
        { method: "net.fetch", arrivedAt: 20, dispatchedAt: 20, settledAt: 26, ok: true },
        // Refused at admission: it never dispatched, so all of it is admission time.
        { method: "kv.set", arrivedAt: 30, dispatchedAt: null, settledAt: 31, ok: false },
      ],
      preflight: { startedAt: 1, endedAt: 4, outcome: "admitted" },
    });
    expect(kernel).toEqual({
      callbacks: 3,
      callbackAdmissionMs: 2,
      callbackHandlingMs: 8,
      preflightMs: 3,
      preflight: "admitted",
    });
    const [stages] = summarizeMemberStages(
      [sample({ kernel, handlerMs: 20, connectorTiming: { kvMs: 4, sqlMs: 2, upstreamMs: 9 } })],
      1,
    );
    const phase = stages?.phases.find(({ phase }) => phase === "steady-b");
    // 4 + 2 + 9 = 15 ms in the child, of which 2 + 8 = 10 ms were inside the kernel.
    expect(phase?.stages.brokeredOutsideKernelMs?.p50).toBe(5);
    expect(phase?.stages.kernelPreflightMs?.p50).toBe(3);
  });

  it("counts preflight refusals by replica, phase, principal and kind", () => {
    const refused = kernelTiming({
      callbacks: [],
      preflight: { startedAt: 0, endedAt: 0, outcome: "preflight_limit" },
    });
    const admitted = kernelTiming({
      callbacks: [],
      preflight: { startedAt: 0, endedAt: 2, outcome: "admitted" },
    });
    const rows = summarizePreflight([
      sample({ principal: "heavy", kernel: admitted }),
      sample({ principal: "heavy", kernel: refused, ok: false }),
      sample({ kernel: refused, ok: false, kind: "cold" }),
      sample({ kernel: admitted, replica: 1 }),
      sample({ workload: "model", kernel: refused }),
    ]);
    expect(
      rows.map(({ replica, principal, kind, admitted, refused }) => [
        replica,
        principal,
        kind,
        admitted,
        refused,
      ]),
    ).toEqual([
      [0, "heavy", "warm", 1, 1],
      [0, "member", "cold", 0, 1],
      [1, "member", "warm", 1, 0],
    ]);
    expect(rows[0]?.heldMs.p95).toBe(2);
  });
});
