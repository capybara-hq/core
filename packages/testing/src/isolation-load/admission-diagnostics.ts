import type { IsolatedServingDiagnostic } from "@capybara-hq/kernel";
import type { DriverResult, Sample } from "./driver.js";
import { type Summary, summarize } from "./stats.js";

const stages = [
  "preflightMs",
  "fairQueueMs",
  "laneAdmissionMs",
  "requestTransportMs",
  "childMs",
  "responseTransportMs",
] as const;

type Stage = (typeof stages)[number];
type TimingSummary = Record<Stage, Summary>;

export type InvocationTiming = Record<Stage, number> &
  Pick<
    IsolatedServingDiagnostic,
    "principalReserved" | "laneReserved" | "laneSlots" | "readySlots" | "configuredSlots" | "laneId"
  >;

export function invocationTiming(
  { queuedAt, reservedAt, sendingAt, ...slots }: Omit<IsolatedServingDiagnostic, "callId">,
  issuedAt: number,
  startedAt: number,
  finishedAt: number,
  endedAt: number,
): InvocationTiming {
  return {
    ...slots,
    preflightMs: Math.max(0, queuedAt - issuedAt),
    fairQueueMs: Math.max(0, reservedAt - queuedAt),
    laneAdmissionMs: Math.max(0, sendingAt - reservedAt),
    requestTransportMs: Math.max(0, startedAt - sendingAt),
    childMs: Math.max(0, finishedAt - startedAt),
    responseTransportMs: Math.max(0, endedAt - finishedAt),
  };
}

function summarizeStages(timings: readonly InvocationTiming[]): TimingSummary {
  return Object.fromEntries(
    stages.map((stage) => [stage, summarize(timings.map((timing) => timing[stage]))]),
  ) as TimingSummary;
}

/** Compare the warm successful member calls on the replicas that handled the heavy load. */
export function summarizeAdmission(
  samples: readonly Sample[],
  driven?: Pick<DriverResult, "pgAcquires" | "heavyStartedAt" | "window">,
) {
  const warm = samples.filter((s) => s.workload === "connector" && s.ok && s.kind === "warm");
  const heavy = warm.filter((s) => s.principal === "heavy" && s.phase === "steady-b");
  const members = warm.filter((s) => s.principal === "member");
  const timings = (set: readonly Sample[]) => set.flatMap((s) => (s.timing ? [s.timing] : []));
  return [...new Set(heavy.map((s) => s.replica))].flatMap((replica) => {
    const heavyTimings = timings(heavy.filter((s) => s.replica === replica));
    if (heavyTimings.length === 0) return [];
    const memberCalls = (phase: Sample["phase"]) =>
      members.filter((s) => s.replica === replica && s.phase === phase);
    const memberTimings = (phase: Sample["phase"]) => timings(memberCalls(phase));
    const memberAdmission = (phase: Sample["phase"]) =>
      summarize(memberTimings(phase).map((s) => s.fairQueueMs + s.laneAdmissionMs));
    const dispatch = (phase: Sample["phase"]) =>
      summarize(
        memberCalls(phase).flatMap((s) => (s.dispatchMs === undefined ? [] : [s.dispatchMs])),
      );
    const laneIds = new Set(
      [...heavyTimings, ...memberTimings("steady-a"), ...memberTimings("steady-b")].map(
        (timing) => timing.laneId,
      ),
    );
    const pg = (laneId: string, start: number, end: number) =>
      summarize(
        (driven?.pgAcquires ?? []).flatMap((report) =>
          report.laneId === laneId && report.at >= start && report.at < end
            ? report.samples.map((seconds) => seconds * 1_000)
            : [],
        ),
      );
    const pgByLane =
      driven?.heavyStartedAt === undefined
        ? []
        : [...laneIds].map((laneId) => ({
            laneId,
            baseline: pg(laneId, driven.window.start, driven.heavyStartedAt as number),
            heavy: pg(laneId, driven.heavyStartedAt as number, driven.window.end),
          }));
    return [
      {
        replica,
        member: summarizeStages(memberTimings("steady-b")),
        memberBaseline: summarizeStages(memberTimings("steady-a")),
        memberDispatch: { baseline: dispatch("steady-a"), heavy: dispatch("steady-b") },
        admission: { baseline: memberAdmission("steady-a"), heavy: memberAdmission("steady-b") },
        pgByLane,
        heavyPrincipalReserved: Math.max(...heavyTimings.map((timing) => timing.principalReserved)),
        selectedLaneReserved: Math.max(...heavyTimings.map((timing) => timing.laneReserved)),
        laneSlots: Math.max(...heavyTimings.map((timing) => timing.laneSlots)),
        readySlots: {
          min: Math.min(...heavyTimings.map((timing) => timing.readySlots)),
          max: Math.max(...heavyTimings.map((timing) => timing.readySlots)),
        },
        configuredSlots: Math.max(...heavyTimings.map((timing) => timing.configuredSlots)),
      },
    ];
  });
}
