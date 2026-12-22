// Linux diagnostic tests only. Do not import from the ordinary acceptance path.
export const phases = [
  "initial",
  "refresh",
  "revalidate",
  "claim",
  "handoff",
  "reply",
  "settle",
  "reservation_finish",
  "guard_finish",
  "terminal",
] as const;
export const triggers = ["periodic", "notification", "revision_retry", "read"] as const;
export const edges = ["start", "bodyOk", "committed", "returned", "consumed", "accepted"] as const;
export const failures = ["denied", "error", "uncertain", "invalidated"] as const;
export const reasons = [
  "denied",
  "error",
  "invalidated",
  "subscription_lost",
  "proof_expired",
  "claim_stale",
  "budget_expired",
  "socket_lost",
] as const;
export const waits = [
  "none_seen",
  "install_shared",
  "install_exclusive",
  "config",
  "row",
  "transaction",
  "other",
  "unavailable",
] as const;
export const states = [
  "not_started",
  "pending",
  "returned_unconsumed",
  "consumed",
  "accepted",
  ...failures,
] as const;
export const counters = [...edges, ...failures] as const;
type Phase = (typeof phases)[number];
type Wait = (typeof waits)[number];
type Edge = (typeof edges)[number];
type Reason = (typeof reasons)[number];
type Failure = (typeof failures)[number];
type Trigger = (typeof triggers)[number];
export type Round = {
  start: number;
  outcome: "pending" | "ok" | Failure;
  trigger?: Trigger;
  due?: number;
  failed?: number;
} & Partial<Record<Edge, number>>;
type Summary = {
  counts: Record<(typeof counters)[number], number>;
  first?: Round;
  latest?: Round;
  completed?: Round;
};
type Run = { phase: Phase; start: number; end: number };
type Samples = { samples: number; runs: number; maxSpan: number; first?: Run; latest?: Run };
type Snapshot = { ms: number; states: Record<Phase, (typeof states)[number]>; wait: Wait };
function table<K extends string, T>(keys: readonly K[], create: (k: K) => T) {
  return Object.fromEntries(keys.map((k) => [k, create(k)])) as Record<K, T>;
}
function state(r?: Round): (typeof states)[number] {
  if (!r) return "not_started";
  if (r.outcome !== "pending" && r.outcome !== "ok") return r.outcome;
  if (r.accepted !== undefined) return "accepted";
  if (r.consumed !== undefined) return "consumed";
  return r.returned !== undefined ? "returned_unconsumed" : "pending";
}
export class ProofTrace {
  private origin?: number;
  private readonly phases = table<Phase, Summary>(phases, () => ({
    counts: table(counters, () => 0),
  }));
  private readonly waits = table<Wait, Samples>(waits, () => ({ samples: 0, runs: 0, maxSpan: 0 }));
  private incomplete = false;
  private failure?: Snapshot & { phase: Phase; reason: Reason };
  private settlement?: Snapshot;
  private last: { kind: Wait; round: Round } | undefined;
  // The cancel publication follows synchronous guard work. Keep absolute
  // readings private until we have the owner's exact cancellation timestamp.
  cancel(at: number) {
    if (this.origin !== undefined) this.incomplete = true;
    else this.origin = at;
  }
  private increment(n: number) {
    if (n === 65535) {
      this.incomplete = true;
      return n;
    }
    return n + 1;
  }
  private freeze(at: number): Snapshot {
    return {
      ms: at,
      states: table(phases, (k) => state(this.phases[k].latest)),
      wait: this.last?.kind ?? "unavailable",
    };
  }
  fail(phase: Phase, reason: Reason, at: number) {
    this.failure ??= { ...this.freeze(at), phase, reason };
  }
  start(phase: Phase, at: number, trigger?: Trigger, due?: number) {
    if (phase === "settle") this.settlement ??= this.freeze(at);
    const summary = this.phases[phase];
    const r: Round = { start: at, outcome: "pending" };
    if (trigger !== undefined) r.trigger = trigger;
    if (due !== undefined) r.due = due;
    summary.first ??= r;
    summary.latest = r;
    summary.counts.start = this.increment(summary.counts.start);
    // Keep only three round references. A late callback cannot update a
    // different round, even after the rolling window advances.
    return (edge: Exclude<Edge, "start"> | Failure, time: number) => {
      if (r.failed !== undefined || r.accepted !== undefined) {
        this.incomplete = true;
        return;
      }
      switch (edge) {
        case "denied":
        case "invalidated":
        case "uncertain":
        case "error":
          r.failed = time;
          r.outcome = edge;
          this.fail(phase, edge === "uncertain" ? "error" : edge, time);
          break;
        default:
          if (r[edge] !== undefined) {
            this.incomplete = true;
            return;
          }
          r[edge] = time;
          if (edge === "returned" || edge === "accepted") r.outcome = "ok";
      }
      summary.counts[edge] = this.increment(summary.counts[edge]);
      if (
        phase === "refresh" &&
        (r.failed !== undefined || r.accepted !== undefined) &&
        (!summary.completed || r.start >= summary.completed.start)
      )
        summary.completed = r;
    };
  }
  gap() {
    this.last = undefined;
  }
  sample(phase: Phase, kind: Wait, at: number) {
    const round = this.phases[phase].latest;
    if (!round) {
      this.incomplete = true;
      return;
    }
    const s = this.waits[kind];
    s.samples = this.increment(s.samples);
    if (this.last?.round === round && this.last.kind === kind && s.latest) {
      s.latest.end = at;
      s.maxSpan = Math.max(s.maxSpan, at - s.latest.start);
    } else {
      s.runs = this.increment(s.runs);
      s.latest = { phase, start: at, end: at };
      s.first ??= s.latest;
    }
    this.last = kind === "unavailable" ? undefined : { kind, round };
  }
  report() {
    const origin = this.origin;
    if (origin === undefined) throw Error("Missing cancellation origin");
    const offset = (at: number) => Math.round(at - origin);
    const phaseData = structuredClone(this.phases);
    for (const s of Object.values(phaseData)) {
      for (const r of new Set([s.first, s.latest, s.completed])) {
        if (!r) continue;
        for (const k of ["due", ...edges, "failed"] as const)
          if (r[k] !== undefined) r[k] = offset(r[k]);
      }
    }
    const samples = structuredClone(this.waits);
    for (const s of Object.values(samples)) {
      for (const r of new Set([s.first, s.latest]))
        if (r) {
          r.start = offset(r.start);
          r.end = offset(r.end);
        }
      s.maxSpan = Math.round(s.maxSpan);
    }
    return {
      phases: phaseData,
      waits: samples,
      incomplete: this.incomplete,
      ...(this.failure && {
        failure: { ...structuredClone(this.failure), ms: offset(this.failure.ms) },
      }),
      ...(this.settlement && {
        settlement: { ...structuredClone(this.settlement), ms: offset(this.settlement.ms) },
      }),
    };
  }
}
