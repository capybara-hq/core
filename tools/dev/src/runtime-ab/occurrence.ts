export interface WindowContext {
  arm: "spread" | "concentrated" | "control";
  originMs: number;
  scansComplete: boolean;
  effectsComplete: boolean;
}
export interface Occurrence {
  id: string;
  taskId: string;
  scheduledFor: number;
  dueMs: number;
  marker: string;
  expectedAnswer: string;
}
type Key = Pick<Occurrence, "id" | "taskId" | "scheduledFor">;
export interface Scan {
  invocationId: string;
  tickMs: number;
  cutoffMs: number;
  uncertaintyMs: number;
  complete: boolean;
  acquired: (Key & { acquiredMs: number; committedMs: number })[];
}
export interface Effect extends Key {
  invocationId: string;
  taskRunId: string;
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
  items: {
    id: string;
    completed: boolean;
    consumed: boolean;
    absorbed: boolean;
    useful: boolean | null;
  }[];
}

function matches(p: Occurrence, k: Key) {
  return p.id === k.id && p.taskId === k.taskId && p.scheduledFor === k.scheduledFor;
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

// Missing observations can hide success or duplicates, but cannot undo a
// witnessed failure of the intended occurrence.
function matchesRecordFailure(p: Occurrence, records: Effect[]) {
  return (
    records.length > 1 ||
    records.some(
      (e) =>
        matches(p, e) &&
        (e.settlement === "failed" ||
          e.settlement === "skipped" ||
          e.consumer?.outcome === "aborted" ||
          e.consumer?.outcome === "failed" ||
          e.answers.length > 1),
    )
  );
}

function assessItem(p: Occurrence, scans: Scan[], effects: Effect[], complete: boolean) {
  const records = effects.filter((e) => e.id === p.id);
  const e = records[0];
  const completed = e?.settlement === "completed";
  const c = e?.consumer;
  const consumed = !!(
    e &&
    c?.runId &&
    c.executionId &&
    c.outcome === "success" &&
    e.conversationId &&
    c.conversationId === e.conversationId &&
    e.messageSeq !== null &&
    c.consumedUpToSeq >= e.messageSeq &&
    c.modelInput.some((input) => input.seq === e.messageSeq && input.marker === p.marker)
  );
  const absorbed = consumed && e?.owningRunId === null;
  const answer = e?.answers[0];
  const exact = !!(
    answer &&
    e?.answers.length === 1 &&
    answer.conversationId === e.conversationId &&
    answer.executionId === c?.executionId &&
    answer.text === p.expectedAnswer
  );
  // Preserve useful work even when a cohort was shifted to another scan.
  const claims = scans.flatMap((scan) =>
    scan.acquired.filter((a) => a.id === p.id).map((a) => ({ scan, a })),
  );
  const claim = claims[0];
  const joined = !!(
    e &&
    records.length === 1 &&
    matches(p, e) &&
    e.taskRunId &&
    effects.every(
      (other) =>
        other === e ||
        (other.taskRunId !== e.taskRunId &&
          other.conversationId !== e.conversationId &&
          other.consumer?.executionId !== c?.executionId),
    ) &&
    claims.length === 1 &&
    claim &&
    matches(p, claim.a) &&
    e.invocationId &&
    claim.scan.invocationId === e.invocationId &&
    scans.filter((s) => s.invocationId === e.invocationId).length === 1
  );
  const witnessedFailure = matchesRecordFailure(p, records);
  const useful = complete
    ? joined && completed && consumed && exact
    : witnessedFailure
      ? false
      : null;
  return { id: p.id, completed, consumed, absorbed, useful };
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
  const items = plan.map((p) => assessItem(p, scans, effects, context.effectsComplete && covered));
  const skipped = new Map<string, number>();
  for (const e of effects) {
    if (e.settlement !== "skipped") continue;
    const reason = e.skipReason ?? "unknown";
    skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  }
  const counts = {
    skipped: Object.fromEntries(skipped),
    pending: effects.filter((e) => e.settlement === "pending").length,
    catchUp: effects.filter((e) => e.catchUp).length,
    duplicates:
      effects.length -
      new Set(effects.map((e) => e.id)).size +
      effects.reduce((total, e) => total + Math.max(0, e.answers.length - 1), 0),
  };
  return { counts, exposure, missedTicks, scans, effects, items };
}
