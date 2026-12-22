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
export const failures = ["closed", "denied", "error", "uncertain", "invalidated"] as const;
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
  private failure?: Snapshot & { phase: Phase; reason: Reason };
  private settlement?: Snapshot;
  private last: { kind: Wait; round: Round } | undefined;
  private incomplete = false;
  private proofUntil?: number;
  private broken = false;
  private coveredBudget = false;
  private releaseBeforeRemoval = false;
  private idBoundary?: { ms: number; completed: number };
  bound(at: number) {
    // Only the owner can mark ID delivery. Freeze before any post-ID work,
    // including a refresh that runs before DELETE revalidation begins.
    const { counts, latest } = this.phases.refresh;
    if (
      this.idBoundary ||
      this.failure ||
      this.settlement ||
      this.phases.revalidate.first ||
      this.phases.initial.first?.accepted === undefined ||
      this.phases.initial.first.accepted > at ||
      counts.start !== counts.accepted ||
      (latest && (latest.accepted === undefined || latest.accepted > at))
    ) {
      this.incomplete = true;
      return;
    }
    this.idBoundary = { ms: at, completed: counts.accepted };
  }
  private withdrawalConfirmed?: number;
  private deniedNotification?: Round;
  private disconnectSeen = false;
  private missingNotification = false;
  get notificationMissingOnly() {
    return this.missingNotification && !this.incomplete;
  }
  private withdrawalDisconnect?: { at: number; consumed: number };

  // Called only for a locally observed, committed withdrawal of the exact
  // original binding and the exchange loss observed before outcome selection.
  withdrawal(edge: "confirmed" | "disconnect", at: number) {
    if (
      edge === "confirmed" &&
      this.withdrawalConfirmed === undefined &&
      !this.failure &&
      !this.settlement
    )
      this.withdrawalConfirmed = at;
    else if (edge === "disconnect" && !this.disconnectSeen) {
      // Freeze the first loss in callback order. A later continuation can
      // update its round but cannot retroactively explain the disconnect.
      this.disconnectSeen = true;
      const r = this.deniedNotification;
      if (
        r &&
        r === this.phases.refresh.completed &&
        r === this.phases.refresh.latest &&
        r.failed !== undefined &&
        r.consumed !== undefined &&
        this.withdrawalConfirmed !== undefined &&
        !this.settlement &&
        this.withdrawalConfirmed <= r.failed &&
        r.failed <= r.consumed &&
        r.consumed <= at
      )
        this.withdrawalDisconnect = { at, consumed: r.consumed };
      else this.missingNotification = true;
    } else this.incomplete = true;
  }

  // Each accepted proof replaces its predecessor and is dated from start.
  // Quantizing first would erase a sub-millisecond gap. Never bridge a gap
  // with a later success, even when the intervening rounds have rolled out.
  private acceptProof(phase: "initial" | "refresh", round: Round, at: number) {
    const previous =
      phase === "initial" && this.origin !== undefined ? this.origin + 100 : this.proofUntil;
    if (
      previous === undefined ||
      !Number.isFinite(at) ||
      at >= previous ||
      at < round.start ||
      at >= round.start + 100 ||
      round.committed === undefined ||
      round.consumed === undefined ||
      (phase === "refresh" && this.phases.initial.counts.accepted !== 1)
    )
      this.broken = true;
    this.proofUntil = round.start + 100;
  }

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
    if (this.failure) return;
    if (reason === "budget_expired" && this.origin !== undefined) {
      const deadline = this.origin + 5000;
      this.coveredBudget =
        !this.broken &&
        at >= deadline &&
        this.proofUntil !== undefined &&
        this.proofUntil >= deadline;
    }
    this.failure = { ...this.freeze(at), phase, reason };
  }
  start(phase: Phase, at: number, trigger?: Trigger, due?: number) {
    if (phase === "settle") this.settlement ??= this.freeze(at);
    if (phase === "guard_finish") {
      const release = this.phases.reservation_finish.first;
      this.releaseBeforeRemoval = release?.accepted !== undefined && release.accepted <= at;
    }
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
      // The rejection continuation is observed after the decision. It
      // consumes the error once without replacing the decision or its time.
      if (
        r.failed !== undefined &&
        edge === "consumed" &&
        r.consumed === undefined &&
        time >= r.failed
      ) {
        r.consumed = time;
        summary.counts.consumed = this.increment(summary.counts.consumed);
        return;
      }
      if (r.failed !== undefined || r.accepted !== undefined) {
        this.incomplete = true;
        return;
      }
      switch (edge) {
        case "closed":
        case "denied":
        case "invalidated":
        case "uncertain":
        case "error":
          if (
            !this.failure &&
            phase === "refresh" &&
            r.trigger === "notification" &&
            edge === "denied" &&
            r.consumed === undefined &&
            this.withdrawalConfirmed !== undefined
          )
            this.deniedNotification = r;
          r.failed = time;
          r.outcome = edge;
          // A late continuation cannot explain an already frozen outcome.
          // Retain its round and counters even after terminal publication.
          if (
            !this.settlement ||
            (phase === "reservation_finish" && !this.phases.guard_finish.first)
          )
            this.fail(phase, edge === "uncertain" || edge === "closed" ? "error" : edge, time);
          break;
        default:
          if (r[edge] !== undefined) {
            this.incomplete = true;
            return;
          }
          r[edge] = time;
          if (edge === "returned" || edge === "accepted") r.outcome = "ok";
      }
      if (edge === "accepted" && (phase === "initial" || phase === "refresh"))
        this.acceptProof(phase, r, time);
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
      incomplete: this.incomplete || this.missingNotification,
      proofBroken: this.broken,
      coveredBudget: this.coveredBudget,
      releaseBeforeRemoval: this.releaseBeforeRemoval,
      ...(this.idBoundary && {
        idBoundary: { ...this.idBoundary, ms: offset(this.idBoundary.ms) },
      }),
      ...(this.withdrawalConfirmed !== undefined && {
        withdrawalConfirmed: offset(this.withdrawalConfirmed),
      }),
      ...(this.withdrawalDisconnect !== undefined && {
        withdrawalDisconnect: offset(this.withdrawalDisconnect.at),
        withdrawalConsumedAtDisconnect: offset(this.withdrawalDisconnect.consumed),
      }),
      ...(this.failure && {
        failure: { ...structuredClone(this.failure), ms: offset(this.failure.ms) },
      }),
      ...(this.settlement && {
        settlement: { ...structuredClone(this.settlement), ms: offset(this.settlement.ms) },
      }),
    };
  }
}
