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

function answerMatches(e: Effect, answer: Effect["answers"][number]) {
  return (
    answer.conversationId === e.conversationId && answer.executionId === e.consumer?.executionId
  );
}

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
  if (e.answers.some((a) => !answerMatches(e, a))) return "answer-mismatch";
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
  failedSettlement: boolean,
  partial: Assigned[],
) {
  const e = records[0]?.effect;
  const c = e?.consumer;
  const completed = e?.settlement === "completed";
  const consumed = !!(e && c?.outcome === "success" && inputBound(p, e));
  const absorbed = consumed && e?.owningRunId === null;
  // A partial row can prove a stop, never a join or consumption.
  // Ownerless consumers require independent proof of absorption.
  const evidence = [
    ...records,
    ...partial.filter(({ effect }) => effect.owningRunId !== null || inputBound(p, effect)),
  ];
  // Full records are separate effects. A partial observation only proves
  // the bound answers it contains. Repeated views of one execution give
  // a lower bound on its multiplicity, not additional independent effects.
  const byExecution = new Map<string, number>();
  let incorrectAnswer = false;
  let fullEffects = 0;
  for (const [index, { effect }] of evidence.entries()) {
    const full = index < records.length;
    const answers = effect.answers.filter((a) => answerMatches(effect, a));
    if (full) fullEffects += Math.max(1, answers.length);
    if (answers.some((a) => a.text !== p.expectedAnswer)) incorrectAnswer = true;
    if (!effect.consumer || !answers.length) continue;
    const id = effect.consumer.executionId;
    const previous = byExecution.get(id) ?? 0;
    byExecution.set(id, full ? previous + answers.length : Math.max(previous, answers.length));
  }
  const boundAnswers = [...byExecution.values()].reduce((sum, count) => sum + count, 0);
  const duplicates = Math.max(0, fullEffects - 1, boundAnswers - 1);
  const upstreamFailure =
    failedSettlement || evidence.some(({ effect }) => consumerFailed(p, effect));
  const failed = upstreamFailure || incorrectAnswer || duplicates > 0;
  // Loss cannot undo positive evidence of failure. A missing effect is
  // measurable only with intact coverage and no unresolved attribution.
  let useful: boolean | null;
  if (failed) useful = false;
  else if (!complete || (!e && unresolved)) useful = null;
  else useful = completed && consumed && e?.answers.length === 1;
  return {
    duplicates,
    item: {
      id: p.id,
      joined: !!e,
      upstreamFailure,
      effectIndices: records.map((r) => r.index),
      incorrectAnswer,
      completed,
      consumed,
      absorbed,
      useful,
    },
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
  let exposure: Assessment["exposure"];
  if (!covered) exposure = "unknown";
  else if (validExposure(plan, scans, context.arm, ticks)) exposure = "valid";
  else exposure = "invalid";
  const unassigned: Assessment["unassigned"] = [];
  const rejected: Effect[] = [];
  const candidates: Assigned[] = [];
  const partial: Assigned[] = [];
  const failedSettlements = new Set<string>();
  const skipped = new Map<string, number>();
  effects.forEach((effect, index) => {
    const p = plan.find((p) => p.id === effect.id);
    let reason: Rejection | null;
    if (context.arm === "control") reason = "unexpected-control";
    else if (p) reason = rejection(p, effect, scans, covered);
    else reason = "unknown-id";
    // Settlement depends on the committed task run and owner. A later
    // consumer or answer conflict cannot invalidate that binding.
    if (
      !reason ||
      reason === "consumer-mismatch" ||
      reason === "input-conflict" ||
      reason === "answer-mismatch"
    ) {
      if (settlementFailed(effect)) failedSettlements.add(effect.id);
      if (effect.settlement === "skipped") {
        const skipReason = effect.skipReason ?? "unknown";
        skipped.set(skipReason, (skipped.get(skipReason) ?? 0) + 1);
      }
    }
    const external = context.disputedEffects?.has(index);
    if (!reason && !external) {
      candidates.push({ index, effect });
      return;
    }
    const rejectionReason = external && reason === "answer-mismatch" ? "external-conflict" : reason;
    unassigned.push({ index, reason: rejectionReason ?? "external-conflict" });
    rejected.push(effect);
    if (!external && (reason === "answer-mismatch" || reason === "input-conflict"))
      partial.push({ index, effect });
  });
  // Check partial claims against all eligible identities without letting
  // incomplete evidence discredit a clean row.
  const disputed = partial.length ? conflictingIndices([...candidates, ...partial]) : undefined;
  const independent = partial.filter(({ index }) => !disputed?.has(index));
  const conflicts = conflictingIndices(candidates);
  const assigned = candidates.filter(({ index, effect }) => {
    if (!conflicts.has(index)) return true;
    unassigned.push({ index, reason: "conflicting-identity" });
    rejected.push(effect);
    return false;
  });
  unassigned.sort((a, b) => a.index - b.index);
  const results = plan.map((p) =>
    assessItem(
      p,
      assigned.filter((r) => r.effect.id === p.id),
      context.effectsComplete && covered,
      disputes(p, scans, rejected),
      failedSettlements.has(p.id),
      independent.filter((r) => r.effect.id === p.id),
    ),
  );
  const linked = assigned.map((r) => r.effect);
  const counts = {
    skipped: Object.fromEntries(skipped),
    pending: linked.filter((e) => e.settlement === "pending").length,
    catchUp: linked.filter((e) => e.catchUp).length,
    duplicates: results.reduce((total, r) => total + r.duplicates, 0),
  };
  const items = results.map((r) => r.item);
  return { counts, exposure, missedTicks, scans, effects, unassigned, items };
}
