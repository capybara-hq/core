import { describe, expect, it } from "vitest";
import type { Sample } from "../src/isolation-load/driver.js";
import {
  callResiduals,
  joinMcpTraffic,
  summarizeMemberStages,
} from "../src/isolation-load/member-stages.js";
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
