import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { counters, failures, phases, reasons, states, triggers, waits } from "./proof-trace.ts";

const count = z.int().min(0).max(65535);
const ms = z.int().min(0).max(240000);
const phase = z.enum(phases);
function ordered(...values: (number | undefined)[]) {
  let previous = 0;
  for (const value of values)
    if (value !== undefined) {
      if (value < previous) return false;
      previous = value;
    }
  return true;
}
const round = z
  .strictObject({
    start: ms,
    trigger: z.enum(triggers).optional(),
    due: ms.optional(),
    bodyOk: ms.optional(),
    committed: ms.optional(),
    returned: ms.optional(),
    consumed: ms.optional(),
    accepted: ms.optional(),
    failed: ms.optional(),
    outcome: z.enum(["pending", "ok", ...failures]),
  })
  .refine((r) => {
    if (
      !ordered(r.start, r.bodyOk, r.committed, r.returned, r.consumed, r.accepted) ||
      !ordered(r.start, r.bodyOk, r.committed, r.returned, r.failed) ||
      (r.failed !== undefined &&
        r.returned === undefined &&
        r.consumed !== undefined &&
        r.consumed < r.failed)
    )
      return false;
    if (r.committed !== undefined && r.bodyOk === undefined) return false;
    if (r.accepted !== undefined && (r.consumed === undefined || r.failed !== undefined))
      return false;
    if (r.consumed !== undefined && r.returned === undefined && r.failed === undefined)
      return false;
    if (r.failed !== undefined) return r.outcome !== "pending" && r.outcome !== "ok";
    return r.outcome === (r.returned !== undefined ? "ok" : "pending");
  });
type Round = z.infer<typeof round>;
const summary = z.strictObject({
  counts: z.record(z.enum(counters), count),
  first: round.optional(),
  latest: round.optional(),
  completed: round.optional(),
});
function consistent(name: (typeof phases)[number], s: z.infer<typeof summary>, saturated: boolean) {
  const { counts: c, first, latest, completed } = s;
  const refresh = name === "refresh";
  if (!c.start) return !first && !latest && !completed && counters.every((k) => !c[k]);
  if (!first || !latest || first.start > latest.start || (!refresh && c.start > 1)) return false;
  if (c.start === 1 && !isDeepStrictEqual(first, latest)) return false;
  const failed = failures.reduce((total, k) => total + c[k], 0);
  if (c.committed > c.bodyOk || c.accepted > c.consumed || c.accepted > c.returned) return false;
  if (!saturated && (failed + c.accepted > c.start || c.consumed > c.returned + failed))
    return false;
  if (Boolean(completed) !== (refresh && failed + c.accepted > 0)) return false;
  const retained = [first];
  if (c.start > 1) retained.push(latest);
  if (completed) {
    if (
      !ordered(first.start, completed.start, latest.start) ||
      (completed.accepted === undefined && completed.failed === undefined)
    )
      return false;
    if (latest.accepted !== undefined || latest.failed !== undefined) {
      if (!isDeepStrictEqual(completed, latest)) return false;
    } else if (!isDeepStrictEqual(first, completed)) retained.push(completed);
  }
  if (retained.length > c.start) return false;
  // A finalized retained round cannot account for work in an omitted round.
  const omitted = c.start - retained.length;
  const failedKept = retained.filter((r) => r.failed !== undefined).length;
  const acceptedKept = retained.filter((r) => r.accepted !== undefined).length;
  if (!saturated && failed - failedKept + c.accepted - acceptedKept > omitted) return false;
  for (const r of retained) {
    if (
      refresh !== (r.trigger !== undefined) ||
      (r.trigger === "periodic") !== (r.due !== undefined)
    )
      return false;
  }
  for (const k of counters) {
    const n = retained.filter((r) => k in r || r.outcome === k).length;
    if (c[k] < n || c[k] > c.start || (!saturated && c[k] > n + c.start - retained.length))
      return false;
  }
  return true;
}
const run = z.strictObject({ phase, start: ms, end: ms }).refine((r) => r.start <= r.end);
const samples = z
  .strictObject({
    samples: count,
    runs: count,
    maxSpan: ms,
    first: run.optional(),
    latest: run.optional(),
  })
  .refine((s) => {
    if (!s.samples) return !s.runs && !s.first && !s.latest && !s.maxSpan;
    if (!s.first || !s.latest || !s.runs || s.runs > s.samples) return false;
    if (s.runs === 1 ? !isDeepStrictEqual(s.first, s.latest) : s.first.end > s.latest.start)
      return false;
    const max = Math.max(s.first.end - s.first.start, s.latest.end - s.latest.start);
    return (
      s.maxSpan >= max - 1 &&
      s.maxSpan <= s.latest.end - s.first.start + 1 &&
      (s.runs > 2 || s.maxSpan <= max + 1) &&
      (s.runs !== s.samples || !s.maxSpan)
    );
  });
const snapshot = z.strictObject({
  ms,
  states: z.record(phase, z.enum(states)),
  wait: z.enum(waits),
});
const failure = snapshot.extend({ phase, reason: z.enum(reasons) });
const trace = z
  .strictObject({
    phases: z.record(phase, summary),
    waits: z.record(z.enum(waits), samples),
    incomplete: z.boolean(),
    proofBroken: z.boolean(),
    coveredBudget: z.boolean(),
    releaseBeforeRemoval: z.boolean(),
    idBoundary: z.strictObject({ ms, completed: count }).optional(),
    withdrawalConfirmed: ms.optional(),
    withdrawalDisconnect: ms.optional(),
    withdrawalConsumedAtDisconnect: ms.optional(),
    failure: failure.optional(),
    settlement: snapshot,
  })
  .refine((t) => {
    const p = t.phases;
    if (!phases.every((k) => consistent(k, p[k], t.incomplete))) return false;
    for (const k of phases) {
      const { counts, latest } = p[k];
      if (!counts.closed) continue;
      if (
        !["initial", "refresh", "claim"].includes(k) ||
        counts.closed !== 1 ||
        latest?.outcome !== "closed" ||
        latest.failed === undefined ||
        latest.failed < t.settlement.ms ||
        latest.committed === undefined ||
        latest.returned !== undefined ||
        t.settlement.states[k] !== "pending"
      )
        return false;
    }
    if (t.idBoundary) {
      const { ms: at, completed } = t.idBoundary;
      const { counts, first, latest, completed: prior } = p.refresh;
      if (
        p.initial.first?.accepted === undefined ||
        p.initial.first.accepted > at ||
        !ordered(at, p.revalidate.first?.start, t.settlement.ms) ||
        counts.accepted < completed ||
        (completed > 0 && (first?.accepted === undefined || first.accepted > at)) ||
        (counts.start === completed + 1 && latest && latest.start < at) ||
        (counts.accepted === completed &&
          completed > 0 &&
          (prior?.accepted === undefined || prior.accepted > at))
      )
        return false;
    }
    const consumed = t.withdrawalConsumedAtDisconnect;
    if (t.withdrawalDisconnect !== undefined || consumed !== undefined) {
      const r = p.refresh.completed;
      if (
        t.withdrawalDisconnect === undefined ||
        consumed === undefined ||
        t.withdrawalConfirmed === undefined ||
        t.failure?.phase !== "refresh" ||
        t.failure.reason !== "denied" ||
        r?.trigger !== "notification" ||
        r.outcome !== "denied" ||
        r.failed !== t.failure.ms ||
        r.consumed !== consumed ||
        !isDeepStrictEqual(r, p.refresh.latest) ||
        !ordered(t.withdrawalConfirmed, r.failed, consumed, t.withdrawalDisconnect, t.settlement.ms)
      )
        return false;
    }
    if (t.failure?.reason === "claim_stale") {
      const claim = p.claim.first;
      // Only the real post-await check may stamp this reason. Elapsed time
      // by itself never turns an in-flight claim into a rejected one.
      if (
        t.failure.phase !== "claim" ||
        t.failure.states.claim !== "consumed" ||
        claim?.committed === undefined ||
        claim.consumed === undefined ||
        claim.consumed > t.failure.ms ||
        claim.accepted !== undefined
      )
        return false;
    }
    if (t.failure && p.terminal.first && t.failure.ms > p.terminal.first.start) return false;
    if (!p.terminal.first || !p.guard_finish.first || p.settle.first?.start !== t.settlement.ms)
      return false;
    if (
      !ordered(
        t.settlement.ms,
        p.reservation_finish.first?.start,
        p.guard_finish.first.start,
        p.terminal.first.start,
      )
    )
      return false;
    if (
      t.coveredBudget &&
      (t.proofBroken ||
        t.failure?.reason !== "budget_expired" ||
        t.failure.ms < 5000 ||
        p.initial.counts.accepted !== 1 ||
        !p.refresh.completed ||
        p.refresh.completed.start < 4900)
    )
      return false;
    if (
      t.releaseBeforeRemoval &&
      (p.reservation_finish.first?.accepted === undefined ||
        p.reservation_finish.first.accepted > p.guard_finish.first.start)
    )
      return false;
    for (const sample of Object.values(t.waits)) {
      for (const r of [sample.first, sample.latest]) {
        if (!r) continue;
        const first = p[r.phase].first;
        if (!first || first.start > r.start || r.end > p.terminal.first.start) return false;
      }
    }
    for (const snap of [t.failure, t.settlement]) {
      if (!snap) continue;
      if (snap.wait !== "unavailable") {
        const first = t.waits[snap.wait].first;
        if (!first || first.start > snap.ms) return false;
      }
      for (const k of phases) {
        const s = p[k],
          state = snap.states[k];
        if (state === "not_started") {
          if (s.first && s.first.start < snap.ms) return false;
          continue;
        }
        if (!s.first || s.first.start > snap.ms) return false;
        // When there are exactly two rounds, the first is the only
        // possible source of a snapshot taken before the latest started.
        const r = s.counts.start === 2 && s.latest && s.latest.start > snap.ms ? s.first : s.latest;
        if (!r || r.start > snap.ms) continue;
        if (!possible(r, state, snap.ms)) return false;
      }
    }
    return t.settlement.states.settle === "not_started";
  });
// Millisecond rounding permits adjacent transitions at the same offset.
function possible(r: Round, state: (typeof states)[number], at: number) {
  const before = (edge?: number) => edge !== undefined && edge < at;
  const by = (edge?: number) => edge !== undefined && edge <= at;
  if (before(r.failed)) return state === r.outcome;
  if (state === "pending") return !before(r.returned) && !before(r.consumed);
  if (state === "returned_unconsumed") return by(r.returned) && !before(r.consumed);
  if (state === "consumed") return by(r.consumed) && !before(r.accepted);
  if (state === "accepted") return by(r.accepted);
  return by(r.failed) && state === r.outcome;
}

const terminal = z.strictObject({
  reason: z.enum([
    "not_sent",
    "abort_acknowledged",
    "id_unavailable",
    "route_refused",
    "deadline_expired",
    "abort_unconfirmed",
    "completion_unconfirmed",
    "release_unconfirmed",
    "connection_lost",
  ]),
  releaseConfirmed: z.boolean(),
  idBound: z.boolean(),
  claimed: z.boolean(),
  handedOff: z.boolean(),
  acknowledged: z.boolean(),
  httpStatus: z.union([z.literal(0), z.int().min(100).max(599)]),
});
export const slot = z
  .strictObject({
    trace,
    terminal,
    beforeRelease: z.enum([
      "not_sent",
      "abort_acknowledged",
      "id_unavailable",
      "route_refused",
      "deadline_expired",
      "abort_unconfirmed",
      "connection_lost",
    ]),
    withdrawalLost: z.boolean(),
    removed: z.boolean(),
    clean: z.boolean(),
    present: z.boolean().nullable(),
  })
  .refine((s) => {
    // An incomplete trace can explain why attribution failed, but a
    // complete loss attribution must carry both frozen offsets.
    if (!s.trace.incomplete && s.withdrawalLost !== (s.trace.withdrawalDisconnect !== undefined))
      return false;
    if (!s.terminal.releaseConfirmed) return true;
    const release = s.trace.phases.reservation_finish.first;
    const removal = s.trace.phases.guard_finish.first;
    return (
      !release ||
      (s.trace.releaseBeforeRemoval &&
        !!removal &&
        ordered(release.returned, release.consumed, release.accepted, removal.start))
    );
  });
export type TraceSlot = z.infer<typeof slot>;

export function hasExactCounts(trace: TraceSlot["trace"]) {
  return phases.every((k) => consistent(k, trace.phases[k], false));
}
const fields = {
  localDrain: z.boolean().nullable(),
  sampler: z.enum(["ok", "sampler_lost", "sampler_timeout"]),
  chain: z.enum(["not_observed", "config_blocks_install_reader", "unavailable"]),
};
export const roleData = z
  .discriminatedUnion("role", [
    z.strictObject({
      ...fields,
      role: z.literal("A"),
      injection: z
        .strictObject({
          mode: z.enum(["initial", "pair", "held", "withdrawal"]),
          result: z.enum([
            "observed",
            "failed",
            "missed",
            "watchdog",
            "rollback_failed",
            "close_failed",
          ]),
        })
        .optional(),
      slots: z.strictObject({ known: slot, pending: slot }),
    }),
    z.strictObject({ ...fields, role: z.literal("B"), slots: z.strictObject({ lost: slot }) }),
  ])
  .refine((r) => (r.sampler === "ok" ? r.chain !== "unavailable" : r.chain === "unavailable"));
export type TraceData = z.infer<typeof roleData>;
export type TraceRole = TraceData["role"];
export const fault = z.enum([
  "missing",
  "malformed",
  "exited",
  "timeout",
  "sampler_lost",
  "sampler_timeout",
  "incomplete",
]);
export type TraceFault = z.infer<typeof fault>;
export const projectedFailure = z.strictObject({ error: fault });
export const reply = z.union([
  z.strictObject({ op: z.literal("proof"), value: roleData }),
  z.strictObject({ op: z.literal("proof"), role: z.enum(["A", "B"]), error: fault }),
]);
