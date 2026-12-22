import {
  fault,
  projectedFailure,
  reply,
  roleData,
  type TraceData,
  type TraceFault,
  type TraceRole,
  type TraceSlot,
} from "./proof-schema.ts";

const limit = 64 * 1024;
type Failure = { error: TraceFault };
function failure(error: unknown): Failure {
  const safe = fault.safeParse(error);
  return { error: safe.success ? safe.data : "malformed" };
}

// Parse from scratch even at the final CI log boundary. Never forward the
// original record or the validator's error text.
export function projectTrace(role: TraceRole, input: unknown): TraceData | Failure {
  try {
    const problem = projectedFailure.safeParse(input);
    if (problem.success) return problem.data;
    const parsed = roleData.safeParse(input);
    if (parsed.success && parsed.data.role === role) return parsed.data;
  } catch {}
  return failure("malformed");
}
export function encodeTrace(role: TraceRole, input: unknown) {
  const value = projectTrace(role, input);
  const frame = JSON.stringify(
    "error" in value ? { op: "proof", role, ...value } : { op: "proof", value },
  );
  return Buffer.byteLength(frame) <= limit
    ? frame
    : JSON.stringify({ op: "proof", role, error: "malformed" });
}

export class TraceReceiver {
  private readonly role: TraceRole;
  private closed = false;
  constructor(role: TraceRole) {
    this.role = role;
  }
  stop(reason: TraceFault) {
    this.closed = true;
    return failure(reason);
  }
  read(frame: unknown): TraceData | Failure {
    if (this.closed) return failure("malformed");
    this.closed = true;
    if (frame === undefined) return failure("missing");
    if (typeof frame === "string" && Buffer.byteLength(frame) <= limit) {
      try {
        const parsed = reply.safeParse(JSON.parse(frame));
        if (parsed.success) {
          const data = parsed.data;
          if ("value" in data && data.value.role === this.role) return data.value;
          if ("error" in data && data.role === this.role) return failure(data.error);
        }
      } catch {}
    }
    return failure("malformed");
  }
}

type Control = "clean" | "initial" | "pair" | "held" | "withdrawal";
export function projectDrain(value: unknown) {
  return value === "drained" || value === "pending" || value === "unknown" ? value : "unavailable";
}
function withdrawalMatches(s: TraceSlot) {
  const {
    failure: f,
    withdrawalConfirmed: confirmed,
    withdrawalDisconnect: lost,
    withdrawalConsumedAtDisconnect: consumed,
    settlement,
    phases: p,
  } = s.trace;
  const credential = p.revalidate.first;
  if (
    !f ||
    confirmed === undefined ||
    f.reason !== "denied" ||
    credential?.outcome !== "denied" ||
    credential.failed === undefined ||
    confirmed > f.ms ||
    f.ms > credential.failed ||
    f.ms > settlement.ms ||
    f.states.initial !== "accepted"
  )
    return false;
  // An unrelated loss or timeout cannot be reclassified by a later denial.
  const notification = p.refresh.completed;
  const byNotification =
    f.phase === "refresh" &&
    notification?.trigger === "notification" &&
    notification.outcome === "denied" &&
    notification.failed === f.ms &&
    f.states.refresh === "denied" &&
    f.states.revalidate === "pending";
  const direct =
    f.phase === "revalidate" && credential.failed === f.ms && f.states.revalidate === "denied";
  if (s.withdrawalLost)
    return (
      byNotification &&
      lost !== undefined &&
      consumed !== undefined &&
      notification.consumed === consumed &&
      consumed >= f.ms &&
      consumed <= lost &&
      lost <= settlement.ms &&
      s.beforeRelease === "connection_lost"
    );
  return lost === undefined && (direct || byNotification) && s.beforeRelease === "route_refused";
}

function proofMatches(mode: Control, s: TraceSlot, sent: boolean, unclean: boolean, lost: boolean) {
  const p = s.trace.phases;
  const f = s.trace.failure;
  if (p.claim.counts.start !== Number(sent) || p.handoff.counts.start !== Number(sent))
    return false;
  if (
    sent &&
    [p.initial, p.revalidate, p.claim].some(
      ({ counts }) => counts.committed !== 1 || counts.accepted !== 1,
    )
  )
    return false;
  if (!sent && p.reply.counts.start) return false;
  if (lost) return s.beforeRelease === "connection_lost";
  if (mode === "clean")
    return s.beforeRelease === "abort_acknowledged" && !f && p.reply.counts.consumed === 1;
  if (mode === "withdrawal") return withdrawalMatches(s);
  if (unclean)
    return (
      s.beforeRelease === "deadline_expired" &&
      f?.reason === "budget_expired" &&
      f.phase === "reply" &&
      s.trace.coveredBudget &&
      !s.trace.proofBroken &&
      f.ms >= 5000 &&
      p.reply.counts.consumed === 0 &&
      p.refresh.completed?.accepted !== undefined &&
      p.refresh.completed.accepted <= f.ms &&
      f.ms - p.refresh.completed.start <= 100
    );
  if (f?.reason !== "proof_expired" || s.beforeRelease !== s.terminal.reason) return false;
  if (mode === "initial")
    return (
      f.phase === "initial" &&
      f.states.initial === "pending" &&
      s.trace.waits.install_shared.first?.phase === "initial"
    );
  if (f.phase !== "refresh" || f.states.initial !== "accepted") return false;
  if (mode === "pair")
    return (
      s.trace.waits.install_shared.latest?.phase === "refresh" &&
      f.states.refresh === "pending" &&
      f.states.revalidate === "pending"
    );
  return (
    !!s.trace.idBoundary &&
    !s.trace.proofBroken &&
    p.refresh.counts.start === s.trace.idBoundary.completed + 1 &&
    p.refresh.counts.accepted === s.trace.idBoundary.completed &&
    p.refresh.counts.committed === p.refresh.counts.start &&
    [p.refresh.latest, p.revalidate.first].every(
      (r) =>
        r?.committed !== undefined &&
        r.outcome === "ok" &&
        r.returned !== undefined &&
        r.returned <= s.trace.settlement.ms &&
        (r.consumed === undefined || r.consumed >= s.trace.settlement.ms),
    ) &&
    s.trace.settlement.states.refresh === "returned_unconsumed" &&
    s.trace.settlement.states.revalidate === "returned_unconsumed" &&
    p.revalidate.counts.committed === 1 &&
    p.refresh.counts.committed > 0
  );
}
// Collect mismatches independently. Keep the projected facts alongside
// these fixed labels, even on a failed control or missing drain result.
export function checkControl(mode: Control, role: TraceRole, input: unknown, drain: unknown) {
  const data = projectTrace(role, input);
  const issues: string[] = [];
  if (projectDrain(drain) !== (mode === "held" ? "pending" : "drained")) issues.push("pg_drain");
  if ("error" in data) return [...issues, data.error];
  if (data.localDrain !== (role === "B" || mode !== "held")) issues.push("local_drain");
  if (data.sampler !== "ok") issues.push(data.sampler);
  if (role === "A" && mode === "pair" && data.chain !== "config_blocks_install_reader")
    issues.push("chain");
  function inspect(label: "known" | "pending" | "lost", s: TraceSlot) {
    const { terminal: t, trace } = s;
    const lost = label === "lost";
    const unclean = label === "known" && mode === "held";
    const sent = !lost && (mode === "clean" || unclean);
    const unbound = mode === "initial" && label === "pending";
    const expected =
      lost || (mode === "withdrawal" && s.withdrawalLost)
        ? "connection_lost"
        : unclean
          ? "release_unconfirmed"
          : sent
            ? "abort_acknowledged"
            : unbound
              ? "id_unavailable"
              : "route_refused";
    if (!proofMatches(mode, s, sent, unclean, lost)) issues.push(`${label}.proof`);
    if (trace.incomplete) issues.push(`${label}.incomplete`);
    if (
      t.reason !== expected ||
      t.idBound === unbound ||
      t.claimed !== sent ||
      t.handedOff !== sent ||
      t.acknowledged !== (sent && !unclean) ||
      t.httpStatus !== (sent && !unclean ? 204 : 0)
    )
      issues.push(`${label}.terminal`);
    if (
      t.releaseConfirmed === unclean ||
      s.clean === unclean ||
      trace.phases.reservation_finish.counts.start !== (unclean ? 0 : 1) ||
      (!unclean &&
        (!trace.releaseBeforeRemoval ||
          trace.phases.reservation_finish.counts.committed !== 1 ||
          trace.phases.reservation_finish.counts.accepted !== 1))
    )
      issues.push(`${label}.release`);
    if (!s.removed) issues.push(`${label}.removal`);
    if (s.present !== unclean) issues.push(`${label}.pg_attempt`);
  }
  if (data.role === "A") {
    inspect("known", data.slots.known);
    inspect("pending", data.slots.pending);
  } else inspect("lost", data.slots.lost);
  return issues;
}
