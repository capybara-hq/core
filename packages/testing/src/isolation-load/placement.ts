import type { Sample } from "./driver.js";
import type { LaneCpuPhase, summarizeLaneCpu } from "./lane-cpu.js";
import { summarize } from "./stats.js";

/** Plan task 2.2g's CI acceptance (coordinator decision 2026-12-08). */
const IN_LANE_RISE = 0.2;
const IN_LANE_FLOOR_MS = 1;
const LANE_CPU_LIMIT = 0.65;
/**
 * Throttled time per elapsed time (the kernel's lane scale-up threshold). It replaced 5% of CFS
 * periods throttled, calibrated on 100 ms periods (#1519: the median time share at 4 to 10% of
 * periods throttled was 2.3 to 3.2% on the reference host).
 */
const LANE_THROTTLED_LIMIT = 0.025;

type LaneCpu = ReturnType<typeof summarizeLaneCpu>[number];

const warmConnector = (sample: Sample) =>
  sample.workload === "connector" && sample.kind === "warm" && sample.ok;

/**
 * The first time a call started its handler on each lane: a lane serves calls only once it is
 * ready, so this bounds its readiness from above on the harness clock. `dispatchMs` counts from
 * the replica's acceptance (`replicaAcceptedAt`), so a sample without that time is skipped.
 */
export function laneReadyTimes(samples: readonly Sample[]): Map<string, number> {
  const ready = new Map<string, number>();
  for (const sample of samples) {
    const laneId = sample.timing?.laneId;
    if (!laneId || sample.dispatchMs === undefined || sample.replicaAcceptedAt === undefined)
      continue;
    const started = sample.replicaAcceptedAt + sample.dispatchMs;
    if (started < (ready.get(laneId) ?? Infinity)) ready.set(laneId, started);
  }
  return ready;
}

/** The member's time in its own lane: the child handler minus the brokered kv, SQL and net spans. */
function inLaneMs(sample: Sample): number | undefined {
  const spans = sample.connectorTiming;
  if (sample.handlerMs === undefined || !spans) return undefined;
  return Math.max(0, sample.handlerMs - spans.kvMs - spans.sqlMs - spans.upstreamMs);
}

function cpuShare(phase: LaneCpuPhase | null) {
  if (!phase) return null;
  const [quota, period] = phase.quota.split(" ").map(Number);
  const cpuOfQuota =
    quota && period && Number.isFinite(quota) ? (phase.meanCores * period) / quota : null;
  return {
    cpuOfQuota,
    throttledShare: phase.throttledShare,
    throttledFraction: phase.throttledFraction,
  };
}

export function checkPlacement(samples: readonly Sample[], laneCpu: readonly LaneCpu[] = []) {
  const warm = samples.filter(warmConnector);
  const heavyReplicas = new Set(
    warm.filter((s) => s.principal === "heavy" && s.phase === "steady-b").map((s) => s.replica),
  );
  const members = warm.filter((s) => s.principal === "member");
  const p95 = (rows: Sample[], pick: (s: Sample) => number | undefined) =>
    summarize(rows.map(pick).filter((v): v is number => v !== undefined)).p95;
  const replicas = [...new Set(members.map((s) => s.replica))].sort((a, b) => a - b);
  const inLane = replicas.map((replica) => {
    const own = members.filter((s) => s.replica === replica);
    const baselineMs = p95(
      own.filter((s) => s.phase === "steady-a"),
      inLaneMs,
    );
    const heavyMs = p95(
      own.filter((s) => s.phase === "steady-b"),
      inLaneMs,
    );
    const limitMs =
      baselineMs === null
        ? null
        : Math.max(baselineMs * (1 + IN_LANE_RISE), baselineMs + IN_LANE_FLOOR_MS);
    const handlerRise = (() => {
      const before = p95(
        own.filter((s) => s.phase === "steady-a"),
        (s) => s.handlerMs,
      );
      const after = p95(
        own.filter((s) => s.phase === "steady-b"),
        (s) => s.handlerMs,
      );
      return before && after !== null ? after / before - 1 : null;
    })();
    return {
      replica,
      heavy: heavyReplicas.has(replica),
      baselineMs,
      heavyMs,
      limitMs,
      pass: limitMs === null || heavyMs === null ? null : heavyMs <= limitMs,
      handlerRise,
    };
  });

  const calls = new Map<string, { heavy: number; members: number; replicas: Set<number> }>();
  for (const sample of warm) {
    const laneId = sample.timing?.laneId;
    if (!laneId || sample.phase !== "steady-b") continue;
    const lane = calls.get(laneId) ?? { heavy: 0, members: 0, replicas: new Set<number>() };
    if (sample.principal === "heavy") lane.heavy++;
    else lane.members++;
    lane.replicas.add(sample.replica);
    calls.set(laneId, lane);
  }
  const cpuByLane = new Map(laneCpu.map((lane) => [lane.laneId, lane]));
  const lanes = [...calls].map(([laneId, lane]) => {
    const cpu = cpuByLane.get(laneId);
    // Judged on the periods after the lane was ready: its own start-up burst is not contention
    // from the calls it serves. The whole heavy phase is kept for reference.
    const afterReady = cpuShare(cpu?.heavyAfterReady ?? null);
    const wholePhase = cpuShare(cpu?.heavy ?? null);
    const pass =
      lane.members === 0 || afterReady?.cpuOfQuota == null
        ? null
        : afterReady.cpuOfQuota <= LANE_CPU_LIMIT &&
          afterReady.throttledShare <= LANE_THROTTLED_LIMIT;
    return {
      laneId,
      replicas: [...lane.replicas].sort((a, b) => a - b),
      heavyCalls: lane.heavy,
      memberCalls: lane.members,
      readyAt: cpu?.readyAt ?? null,
      afterReady,
      wholePhase,
      pass,
    };
  });
  lanes.sort((a, b) => b.heavyCalls - a.heavyCalls || b.memberCalls - a.memberCalls);

  const loaded = inLane.filter((row) => row.heavy);
  const unloaded = inLane.filter((row) => !row.heavy);
  const replicaDifference =
    loaded[0]?.handlerRise != null && unloaded[0]?.handlerRise != null
      ? loaded[0].handlerRise - unloaded[0].handlerRise
      : null;
  // Both criteria must be judged: a missing in-lane time or member lane CPU is "no data", never
  // a silent pass, and so is a run where no member lane served the loaded replica.
  const memberLanes = lanes.filter((lane) => lane.memberCalls > 0);
  const loadedReplicas = new Set(loaded.map((row) => row.replica));
  const judged = [...loaded.map((row) => row.pass), ...memberLanes.map((lane) => lane.pass)];
  const covered =
    loaded.length > 0 &&
    memberLanes.some((lane) => lane.replicas.some((replica) => loadedReplicas.has(replica)));
  let overallPass: boolean | null = true;
  if (judged.includes(false)) overallPass = false;
  else if (!covered || judged.includes(null)) overallPass = null;
  return {
    limits: {
      inLaneRise: IN_LANE_RISE,
      inLaneFloorMs: IN_LANE_FLOOR_MS,
      laneCpuOfQuota: LANE_CPU_LIMIT,
      laneThrottled: LANE_THROTTLED_LIMIT,
    },
    inLane,
    lanes,
    replicaDifference,
    pass: overallPass,
  };
}
