export interface WindowContext {
  arm: "spread" | "concentrated" | "control";
  originMs: number;
  scansComplete: boolean;
  effectsComplete: boolean;
  // External conflicts affect consumption, not an independently bound settlement.
  disputedEffects?: ReadonlySet<number>;
}
export interface Occurrence {
  id: string;
  taskId: string;
  ownerId: string;
  scheduledFor: number;
  dueMs: number;
  marker: string;
  expectedAnswer: string;
}
type Key = Pick<Occurrence, "id" | "ownerId" | "taskId" | "scheduledFor">;
export interface Scan {
  invocationId: string;
  tickMs: number;
  cutoffMs: number;
  uncertaintyMs: number;
  complete: boolean;
  acquired: (Key & { taskRunId: string; acquiredMs: number; committedMs: number })[];
}
export interface Effect extends Key {
  invocationId: string;
  taskRunId: string;
  // Independent binding observed on the task run after fire.
  taskRunLink: { taskRunId: string; conversationId: string | null; owningRunId: string | null };
  settlement: "completed" | "pending" | "failed" | "skipped";
  skipReason?: string;
  catchUp: boolean;
  fireMs: number | null;
  admissionMs: number | null;
  conversationId: string | null;
  messageSeq: number | null;
  owningRunId: string | null;
  consumer: null | {
    conversationId: string;
    runId: string;
    executionId: string;
    consumedUpToSeq: number;
    modelInput: { seq: number; marker: string }[];
    outcome: "success" | "aborted" | "failed" | "pending";
  };
  answers: { conversationId: string; executionId: string; text: string }[];
}
export interface Assessment {
  exposure: "valid" | "invalid" | "unknown";
  counts: { skipped: Record<string, number>; pending: number; catchUp: number; duplicates: number };
  missedTicks: number[];
  scans: Scan[];
  effects: Effect[];
  unassigned: { index: number; reason: Rejection }[];
  items: {
    joined: boolean;
    // Settlement or consumer failure proven independently of durable answers.
    upstreamFailure: boolean;
    effectIndices: number[];
    incorrectAnswer: boolean;
    id: string;
    completed: boolean;
    consumed: boolean;
    absorbed: boolean;
    useful: boolean | null;
  }[];
}

function matches(p: Occurrence, k: Key) {
  return (
    p.id === k.id &&
    p.ownerId === k.ownerId &&
    p.taskId === k.taskId &&
    p.scheduledFor === k.scheduledFor
  );
}

function distinct(ids: string[]) {
  return ids.every((id) => id.length > 0) && new Set(ids).size === ids.length;
}

// All times use the same mapped millisecond timeline. The tick identifies
// the intended invocation independently of its observed shared cutoff.
function validExposure(
  plan: Occurrence[],
  scans: Scan[],
  arm: WindowContext["arm"],
  ticks: number[],
) {
  const count = arm === "control" ? 0 : 12;
  if (
    plan.length !== count ||
    scans.length !== 3 ||
    !distinct(scans.map((s) => s.invocationId)) ||
    !distinct(plan.map((p) => p.ownerId)) ||
    !distinct(plan.map((p) => p.taskId)) ||
    !distinct(plan.map((p) => p.marker)) ||
    !distinct(plan.map((p) => p.expectedAnswer))
  )
    return false;
  const groups = ticks.map(() => new Map<string, Occurrence>());
  for (let i = 0; i < count; i++) {
    const id = String(i + 1).padStart(2, "0");
    const p = plan.find((p) => p.id === id);
    const index = arm === "spread" ? Math.floor(i / 4) : 1;
    if (!p || p.scheduledFor !== ticks[index]) return false;
    groups[index]?.set(id, p);
  }
  return ticks.every((tick, i) => {
    const s = scans.find((s) => s.tickMs === tick);
    const group = groups[i];
    if (
      !group ||
      !s ||
      !(s.uncertaintyMs >= 0 && Math.abs(s.cutoffMs - tick) + s.uncertaintyMs <= 1000) ||
      s.acquired.length !== group.size ||
      !distinct(s.acquired.map((a) => a.id))
    )
      return false;
    return s.acquired.every((a) => {
      const p = group.get(a.id);
      return (
        p &&
        matches(p, a) &&
        s.cutoffMs >= p.dueMs &&
        a.acquiredMs >= s.cutoffMs &&
        a.committedMs >= a.acquiredMs
      );
    });
  });
}

type Rejection =
  | "external-conflict"
  | "unexpected-control"
  | "unknown-id"
  | "key-mismatch"
  | "missing-claim"
  | "unknown-claim"
  | "ambiguous-claim"
  | "invocation-mismatch"
  | "task-run-mismatch"
  | "owner-mismatch"
  | "consumer-mismatch"
  | "input-conflict"
  | "answer-mismatch"
  | "conflicting-identity";

function rejection(p: Occurrence, e: Effect, scans: Scan[], covered: boolean): Rejection | null {
  if (!matches(p, e)) return "key-mismatch";
  const claims = scans.flatMap((scan) =>
    scan.acquired.filter((a) => a.id === p.id).map((a) => ({ scan, a })),
  );
  const claim = claims[0];
  if (!claim) return covered ? "missing-claim" : "unknown-claim";
  if (
    claims.length !== 1 ||
    scans.some((scan) =>
      scan.acquired.some((a) => a.id !== p.id && a.taskRunId === claim.a.taskRunId),
    ) ||
    scans.filter((s) => s.invocationId === claim.scan.invocationId).length !== 1
  )
    return "ambiguous-claim";
  if (!matches(p, claim.a)) return "key-mismatch";
  if (!e.invocationId || claim.scan.invocationId !== e.invocationId) return "invocation-mismatch";
  const link = e.taskRunLink;
  if (!e.taskRunId || e.taskRunId !== claim.a.taskRunId || link.taskRunId !== e.taskRunId)
    return "task-run-mismatch";
  if (
    link.owningRunId !== e.owningRunId ||
    link.conversationId !== e.conversationId ||
    (e.owningRunId !== null && (!e.owningRunId || !e.conversationId))
  )
    return "owner-mismatch";
  const c = e.consumer;
  if (
    c &&
    (!c.executionId ||
      !c.runId ||
      !e.conversationId ||
      c.conversationId !== e.conversationId ||
      (e.owningRunId !== null && e.owningRunId !== c.runId))
  )
    return "consumer-mismatch";
  if (c && !inputMarkers(c)) return "input-conflict";
  if (
    e.answers.some((a) => a.conversationId !== e.conversationId || a.executionId !== c?.executionId)
  )
    return "answer-mismatch";
  return null;
}

type Assigned = { index: number; effect: Effect };

// Check shared identities only after excluding foreign records. A stray
// effect cannot discredit a separately evidenced occurrence.
function conflictingIndices(candidates: Assigned[]) {
  const conflicts = new Set<number>();
  function checkIdentity(key: (e: Effect) => string | null | undefined) {
    const owners = new Map<string, string | null>();
    for (const { effect } of candidates) {
      const value = key(effect);
      if (!value) continue;
      const owner = owners.get(value);
      if (owner === undefined) owners.set(value, effect.id);
      else if (owner !== effect.id) owners.set(value, null);
    }
    for (const { effect, index } of candidates) {
      const value = key(effect);
      if (value && owners.get(value) === null) conflicts.add(index);
    }
  }
  checkIdentity((e) => e.conversationId);
  checkIdentity((e) => e.consumer?.executionId);
  checkIdentity((e) => e.owningRunId ?? e.consumer?.runId);
  return conflicts;
}

// Contradictory evidence can prevent a measured miss without establishing
// ownership of any answer. Only current claims can supply a run identity.
function disputes(p: Occurrence, scans: Scan[], rejected: Effect[]) {
  const runs = new Set(
    scans.flatMap((scan) => scan.acquired.filter((a) => matches(p, a)).map((a) => a.taskRunId)),
  );
  return rejected.some(
    (e) =>
      e.id === p.id ||
      (e.taskId === p.taskId && e.scheduledFor === p.scheduledFor) ||
      runs.has(e.taskRunId) ||
      runs.has(e.taskRunLink.taskRunId),
  );
}

// A repeated observation may agree, but never choose between competing
// marker identities for the same message in this conversation.
function inputMarkers(consumer: NonNullable<Effect["consumer"]>) {
  const markers = new Map<number, string>();
  for (const { seq, marker } of consumer.modelInput) {
    if (markers.has(seq) && markers.get(seq) !== marker) return null;
    markers.set(seq, marker);
  }
  return markers;
}

function inputBound(p: Occurrence, e: Effect) {
  const c = e.consumer;
  return !!(
    c &&
    e.messageSeq !== null &&
    c.consumedUpToSeq >= e.messageSeq &&
    inputMarkers(c)?.get(e.messageSeq) === p.marker
  );
}

function settlementFailed(e: Effect) {
  return e.settlement === "failed" || e.settlement === "skipped";
}

function consumerFailed(p: Occurrence, e: Effect) {
  return (
    (e.consumer?.outcome === "aborted" || e.consumer?.outcome === "failed") &&
    (e.owningRunId !== null || inputBound(p, e))
  );
}

function assessItem(
  p: Occurrence,
  records: Assigned[],
  complete: boolean,
  unresolved: boolean,
  partialFailure: boolean,
) {
  const e = records[0]?.effect;
  const c = e?.consumer;
  const completed = e?.settlement === "completed";
  const consumed = !!(e && c?.outcome === "success" && inputBound(p, e));
  const absorbed = consumed && e?.owningRunId === null;
  const incorrectAnswer = records.some(({ effect }) =>
    effect.answers.some((a) => a.text !== p.expectedAnswer),
  );
  const upstreamFailure = partialFailure || records.some(({ effect }) => consumerFailed(p, effect));
  const failed =
    upstreamFailure ||
    incorrectAnswer ||
    records.length > 1 ||
    records.some(({ effect }) => effect.answers.length > 1);
  // Loss cannot undo positive evidence of failure. A missing effect is
  // measurable only with intact coverage and no unresolved attribution.
  const useful = failed
    ? false
    : !complete || (!e && unresolved)
      ? null
      : completed && consumed && e?.answers.length === 1;
  return {
    id: p.id,
    joined: !!e,
    upstreamFailure,
    effectIndices: records.map((r) => r.index),
    incorrectAnswer,
    completed,
    consumed,
    absorbed,
    useful,
  };
}

export function assessOccurrence(
  plan: Occurrence[],
  scans: Scan[],
  effects: Effect[],
  context: WindowContext,
): Assessment {
  const ticks = [120000, 180000, 240000].map((offset) => context.originMs + offset);
  const covered = context.scansComplete && scans.every((s) => s.complete);
  const missedTicks = context.scansComplete
    ? ticks.filter((t) => !scans.some((s) => s.tickMs === t))
    : [];
  const exposure = !covered
    ? "unknown"
    : validExposure(plan, scans, context.arm, ticks)
      ? "valid"
      : "invalid";
  const unassigned: Assessment["unassigned"] = [];
  const rejected: Effect[] = [];
  const candidates: Assigned[] = [];
  const rejectedAnswers: Assigned[] = [];
  const upstreamFailures = new Set<string>();
  const skipped = new Map<string, number>();
  effects.forEach((effect, index) => {
    const p = plan.find((p) => p.id === effect.id);
    const reason =
      context.arm === "control"
        ? "unexpected-control"
        : p
          ? rejection(p, effect, scans, covered)
          : "unknown-id";
    // Settlement depends on the committed task run and owner. A later
    // consumer or answer conflict cannot invalidate that binding.
    if (
      !reason ||
      reason === "consumer-mismatch" ||
      reason === "input-conflict" ||
      reason === "answer-mismatch"
    ) {
      if (settlementFailed(effect)) upstreamFailures.add(effect.id);
      if (effect.settlement === "skipped") {
        const skipReason = effect.skipReason ?? "unknown";
        skipped.set(skipReason, (skipped.get(skipReason) ?? 0) + 1);
      }
    }
    if (context.disputedEffects?.has(index) && (!reason || reason === "answer-mismatch")) {
      unassigned.push({ index, reason: "external-conflict" });
      rejected.push(effect);
      return;
    }
    if (!reason) {
      candidates.push({ index, effect });
      return;
    }
    unassigned.push({ index, reason });
    rejected.push(effect);
    if (reason === "answer-mismatch") rejectedAnswers.push({ index, effect });
  });
  // An invalid answer cannot erase an independently bound abort. Check
  // partial rows for collisions without letting them discredit clean rows.
  if (rejectedAnswers.length) {
    const disputedConsumers = conflictingIndices([...candidates, ...rejectedAnswers]);
    for (const { index, effect } of rejectedAnswers) {
      const p = plan.find((p) => p.id === effect.id);
      if (p && !disputedConsumers.has(index) && consumerFailed(p, effect))
        upstreamFailures.add(p.id);
    }
  }
  const conflicts = conflictingIndices(candidates);
  const assigned = candidates.filter(({ index, effect }) => {
    if (!conflicts.has(index)) return true;
    unassigned.push({ index, reason: "conflicting-identity" });
    rejected.push(effect);
    return false;
  });
  unassigned.sort((a, b) => a.index - b.index);
  const items = plan.map((p) =>
    assessItem(
      p,
      assigned.filter((r) => r.effect.id === p.id),
      context.effectsComplete && covered,
      disputes(p, scans, rejected),
      upstreamFailures.has(p.id),
    ),
  );
  const linked = assigned.map((r) => r.effect);
  const counts = {
    skipped: Object.fromEntries(skipped),
    pending: linked.filter((e) => e.settlement === "pending").length,
    catchUp: linked.filter((e) => e.catchUp).length,
    duplicates:
      linked.length -
      new Set(linked.map((e) => e.id)).size +
      linked.reduce((total, e) => total + Math.max(0, e.answers.length - 1), 0),
  };
  return { counts, exposure, missedTicks, scans, effects, unassigned, items };
}
