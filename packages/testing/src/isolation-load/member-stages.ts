import type { Phase, Sample } from "./driver.js";
import type { UpstreamObservation } from "./process-protocol.js";
import { percentile, round, summarize } from "./stats.js";

export type McpTraffic = { role: "upstream" | "heavy-upstream" } & UpstreamObservation;

export function joinMcpTraffic(samples: Sample[], traffic: McpTraffic[], dropped: number): void {
  const byCall = new Map<string, McpTraffic[]>();
  for (const visit of traffic) {
    const requests = byCall.get(visit.id);
    if (requests) requests.push(visit);
    else byCall.set(visit.id, [visit]);
  }
  for (const sample of samples) {
    if (!sample.diagnosticId) continue;
    const visits = byCall.get(sample.diagnosticId);
    if (!visits && dropped) continue;
    const completed = visits?.filter((visit) => visit.completed) ?? [];
    sample.mcp = {
      requests: visits?.length ?? 0,
      completed: completed.length,
      ...(completed.length && {
        serverMs: completed.reduce((sum, visit) => sum + visit.elapsedMs, 0),
      }),
      roles: [...new Set(visits?.map(({ role }) => role))],
    };
  }
}

export const MEMBER_PHASES = ["warmup", "steady-a", "steady-b"] as const satisfies readonly Phase[];

export interface CallResiduals {
  handlerOutsideMcpMs?: number;
  externalIpcResidualMs?: number;
  replicaUncoveredMs?: number;
}

function responseTransport(sample: Sample): number | undefined {
  return sample.arm === "control" ? 0 : sample.timing?.responseTransportMs;
}

export function callResiduals(sample: Sample): CallResiduals {
  const { handlerMs, driverRoundTripMs, latencyMs, dispatchMs } = sample;
  const upstreamMs = sample.connectorTiming?.upstreamMs;
  const responseMs = responseTransport(sample);
  // Keep signed differences so the observed spans can be reconciled.
  return {
    ...(handlerMs !== undefined &&
      upstreamMs !== undefined && {
        handlerOutsideMcpMs: handlerMs - upstreamMs,
      }),
    ...(driverRoundTripMs !== undefined && {
      externalIpcResidualMs: driverRoundTripMs - latencyMs,
    }),
    ...(dispatchMs !== undefined &&
      handlerMs !== undefined &&
      responseMs !== undefined && {
        replicaUncoveredMs: latencyMs - dispatchMs - handlerMs - responseMs,
      }),
  };
}

export const STAGE_LABELS = {
  replicaLatencyMs: "Replica latency",
  driverRttMs: "Driver round trip",
  externalIpcResidualMs: "Driver RTT minus replica latency (external IPC and queue)",
  replicaUncoveredMs: "Replica time outside dispatch, handler and return",
  inboundMs: "Driver to replica (IPC + inbound queue)",
  dispatchMs: "Replica dispatch through handler start",
  preflightMs: "Kernel preflight",
  fairQueueMs: "Fair admission wait",
  laneAdmissionMs: "Reservation to send",
  requestTransportMs: "Replica send to child start",
  handlerMs: "Fixture handler",
  handlerOutsideMcpMs: "Handler outside the MCP round trip",
  sqlMs: "Fixture SQL spans",
  kvMs: "Fixture KV spans",
  upstreamMs: "Upstream round trip",
  serverMs: "Completed MCP requests on server",
  upstreamResidualMs: "Upstream round trip minus server time",
  kernelCallbackAdmissionMs: "Kernel callback arrival to admission (summed)",
  kernelCallbackHandlingMs: "Kernel callback handling (summed)",
  brokeredOutsideKernelMs: "Brokered spans outside kernel handling (IPC and event-loop queue)",
  kernelPreflightMs: "Kernel preflight including slot acquisition",
  responseTransportMs: "Child finish to replica completion",
  outboundMs: "Replica completion to driver",
  requests: "MCP requests per invocation",
} as const;

type Stage = keyof typeof STAGE_LABELS;

function observation(sample: Sample): Record<Stage, number | undefined> {
  const elapsed = (end: number | undefined, start: number | undefined) =>
    end === undefined || start === undefined ? undefined : Math.max(0, end - start);
  const { handlerOutsideMcpMs, externalIpcResidualMs, replicaUncoveredMs } = callResiduals(sample);
  return {
    handlerOutsideMcpMs,
    externalIpcResidualMs,
    replicaUncoveredMs,
    replicaLatencyMs: sample.latencyMs,
    driverRttMs: sample.driverRoundTripMs,
    inboundMs: elapsed(sample.replicaAcceptedAt, sample.issuedAt),
    dispatchMs: sample.dispatchMs,
    preflightMs: sample.timing?.preflightMs,
    fairQueueMs: sample.timing?.fairQueueMs,
    laneAdmissionMs: sample.timing?.laneAdmissionMs,
    requestTransportMs: sample.timing?.requestTransportMs,
    handlerMs: sample.handlerMs,
    sqlMs: sample.connectorTiming?.sqlMs,
    kvMs: sample.connectorTiming?.kvMs,
    upstreamMs: sample.connectorTiming?.upstreamMs,
    serverMs: sample.mcp?.serverMs,
    upstreamResidualMs:
      sample.mcp?.requests === 1 && sample.mcp.completed === 1
        ? elapsed(sample.connectorTiming?.upstreamMs, sample.mcp.serverMs)
        : undefined,
    kernelCallbackAdmissionMs: sample.kernel?.callbackAdmissionMs,
    kernelCallbackHandlingMs: sample.kernel?.callbackHandlingMs,
    brokeredOutsideKernelMs:
      sample.kernel && sample.connectorTiming
        ? sample.connectorTiming.kvMs +
          sample.connectorTiming.sqlMs +
          sample.connectorTiming.upstreamMs -
          sample.kernel.callbackAdmissionMs -
          sample.kernel.callbackHandlingMs
        : undefined,
    kernelPreflightMs: sample.kernel?.preflightMs,
    responseTransportMs: responseTransport(sample),
    outboundMs: elapsed(sample.endedAt, sample.replicaCompletedAt),
    requests: sample.mcp?.requests,
  };
}

const TAIL_STAGES = [
  "replicaLatencyMs",
  "driverRttMs",
  "externalIpcResidualMs",
  "dispatchMs",
  "handlerOutsideMcpMs",
  "upstreamMs",
  "responseTransportMs",
  "replicaUncoveredMs",
] as const satisfies readonly Stage[];

function summarizeTail(
  values: ReturnType<typeof observation>[],
  rankBy: "replicaLatencyMs" | "driverRttMs",
) {
  const ranked = values.flatMap((value) => {
    const latency = value[rankBy];
    return latency !== undefined && Number.isFinite(latency) ? [{ value, latency }] : [];
  });
  const cutoff = percentile(
    ranked.map(({ latency }) => latency).sort((a, b) => a - b),
    95,
  );
  const selected = cutoff === null ? [] : ranked.filter(({ latency }) => latency >= cutoff);
  const paired = selected.filter(
    (entry): entry is typeof entry & { value: Record<(typeof TAIL_STAGES)[number], number> } =>
      TAIL_STAGES.every((stage) => {
        const n = entry.value[stage];
        return n !== undefined && Number.isFinite(n);
      }),
  );
  const means = Object.fromEntries(
    TAIL_STAGES.map((stage) => [
      stage,
      round(
        paired.length
          ? paired.reduce((sum, { value }) => sum + value[stage], 0) / paired.length
          : null,
      ),
    ]),
  );
  return { selectedCalls: selected.length, pairedCalls: paired.length, means };
}

function summarizePhase(samples: Sample[]) {
  const values = samples.map(observation);
  const stages = Object.fromEntries(
    (Object.keys(STAGE_LABELS) as Stage[]).map((stage) => [
      stage,
      summarize(values.flatMap((sample) => (sample[stage] === undefined ? [] : [sample[stage]]))),
    ]),
  );
  return {
    calls: samples.length,
    stages,
    tails: {
      byReplicaLatency: summarizeTail(values, "replicaLatencyMs"),
      byDriverRtt: summarizeTail(values, "driverRttMs"),
    },
  };
}

export function summarizeMemberStages(samples: Sample[], replicas: number) {
  const eligible = samples.filter(
    (sample) =>
      sample.ok &&
      sample.kind === "warm" &&
      sample.principal === "member" &&
      sample.workload === "connector",
  );
  return Array.from({ length: replicas }, (_, replica) => ({
    replica,
    phases: MEMBER_PHASES.map((phase) => ({
      phase,
      ...summarizePhase(
        eligible.filter((sample) => sample.replica === replica && sample.phase === phase),
      ),
    })),
  }));
}
