import { expect, it } from "vitest";
import {
  assessOccurrence,
  type Effect,
  type Scan,
  type WindowContext,
} from "../../src/runtime-ab/occurrence.ts";

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Incomplete fixture");
  return value;
}

function fixture(arm: WindowContext["arm"] = "spread") {
  const originMs = 720000;
  const context = { arm, originMs, scansComplete: true, effectsComplete: true };
  const plan = Array.from({ length: arm === "control" ? 0 : 12 }, (_, i) => {
    const id = String(i + 1).padStart(2, "0");
    const scheduledFor =
      originMs + (arm === "spread" ? 120000 + 60000 * Math.floor(i / 4) : 180000);
    return {
      id,
      taskId: `t${id}`,
      scheduledFor,
      dueMs: scheduledFor,
      marker: `input-${id}`,
      expectedAnswer: `answer-${id}`,
    };
  });
  const scans: Scan[] = [120000, 180000, 240000].map((offset) => {
    const tickMs = originMs + offset;
    return {
      tickMs,
      invocationId: `scan${offset}`,
      cutoffMs: tickMs,
      uncertaintyMs: 0,
      complete: true,
      acquired: plan
        .filter((p) => p.scheduledFor === tickMs)
        .map(({ id, taskId, scheduledFor }) => ({
          id,
          taskId,
          scheduledFor,
          acquiredMs: tickMs + 5,
          committedMs: tickMs + 10,
        })),
    };
  });
  const effects: Effect[] = plan.map(({ id, taskId, scheduledFor, marker, expectedAnswer }, i) => {
    const conversationId = `c${id}`,
      executionId = `e${id}`;
    return {
      id,
      taskId,
      scheduledFor,
      invocationId: `scan${scheduledFor - originMs}`,
      taskRunId: `taskrun${id}`,
      settlement: "completed",
      catchUp: false,
      fireMs: scheduledFor + 20 + i,
      admissionMs: scheduledFor + 40 + i * 2,
      conversationId,
      messageSeq: 2,
      owningRunId: id,
      consumer: {
        conversationId,
        executionId,
        runId: id,
        consumedUpToSeq: 2,
        modelInput: [{ seq: 2, marker }],
        outcome: "success",
      },
      answers: [{ conversationId, executionId, text: expectedAnswer }],
    };
  });
  return {
    plan,
    scans,
    effects,
    context,
    check: () => assessOccurrence(plan, scans, effects, context),
  };
}

it.each(["control", "concentrated", "spread"] as const)(
  "accepts exact %s scans and retains timing samples",
  (arm) => {
    const f = fixture(arm);
    const a = f.check();
    expect(a.exposure).toBe("valid");
    expect(a.items.filter((i) => i.useful)).toHaveLength(arm === "control" ? 0 : 12);
    expect(a.effects).toEqual(f.effects);
  },
);
it.each([1, 4])("rejects a concentrated cohort split by %i", (n) => {
  const f = fixture("concentrated");
  required(f.scans[2]).acquired.push(...required(f.scans[1]).acquired.splice(0, n));
  expect(f.check().exposure).toBe("invalid");
  expect(required(f.check().scans[2]).acquired).toHaveLength(n);
});
it.each(["control", "concentrated"] as const)(
  "measures missing empty scans for %s only with coverage",
  (arm) => {
    const f = fixture(arm);
    f.scans.splice(2);
    f.scans.shift();
    if (arm === "control") f.scans.pop();
    expect(f.check()).toMatchObject({
      exposure: "invalid",
      missedTicks: arm === "control" ? [840000, 900000, 960000] : [840000, 960000],
    });
    f.context.scansComplete = false;
    expect(f.check()).toMatchObject({ exposure: "unknown", missedTicks: [] });
  },
);
it("distinguishes incomplete observation from an observed miss", () => {
  const f = fixture();
  required(f.scans[0]).complete = false;
  expect(f.check().exposure).toBe("unknown");
});
it("does not infer control from an empty plan", () => {
  const f = fixture("control");
  f.context.arm = "spread";
  expect(f.check().exposure).toBe("invalid");
});
it.each([
  [-1, 0],
  [1001, 0],
  [950, 100],
  [900, 100],
])("checks cutoff offset %i with uncertainty %i", (offset, error) => {
  const f = fixture();
  const s = required(f.scans[0]);
  s.cutoffMs += offset;
  s.uncertaintyMs = error;
  if (offset > 0)
    for (const a of s.acquired) {
      a.acquiredMs += offset;
      a.committedMs += offset;
    }
  expect(f.check().exposure).toBe(offset === 900 ? "valid" : "invalid");
});
it.each(["id", "task", "due", "early", "commit", "invocation", "phase", "duplicate"])(
  "rejects broken scan identity or timing (%s)",
  (kind) => {
    const f = fixture();
    const s = required(f.scans[0]),
      a = required(s.acquired[0]);
    if (kind === "id") [a.id, required(s.acquired[1]).id] = [required(s.acquired[1]).id, a.id];
    if (kind === "task") a.taskId = "t05";
    if (kind === "due") required(f.plan[0]).dueMs++;
    if (kind === "early") a.acquiredMs = s.tickMs - 1;
    if (kind === "commit") a.committedMs = s.tickMs;
    if (kind === "invocation") s.invocationId = required(f.scans[1]).invocationId;
    if (kind === "phase") f.context.originMs += 60000;
    if (kind === "duplicate") s.acquired[1] = a;
    expect(f.check().exposure).toBe("invalid");
  },
);
it("separates completed settlement from an aborted consumer", () => {
  const f = fixture();
  required(required(f.effects[0]).consumer).outcome = "aborted";
  const a = f.check();
  expect(a.exposure).toBe("valid");
  expect(a.items[0]).toMatchObject({ completed: true, consumed: false, useful: false });
  expect(a.items.filter((i) => i.useful)).toHaveLength(11);
});
it("proves absorption without inventing an owner", () => {
  const f = fixture();
  const e = required(f.effects[0]);
  e.owningRunId = null;
  expect(f.check().items[0]).toMatchObject({ absorbed: true, useful: true });
  expect(e.owningRunId).toBeNull();
  required(e.consumer).modelInput = [];
  expect(required(f.check().items[0]).useful).toBe(false);
});
it.each([
  "pending",
  "sequence",
  "input",
  "execution",
  "conversation",
  "duplicate",
  "extra",
  "marker",
  "taskRun",
  "scan",
  "missing",
])("rejects insufficient effect evidence (%s)", (kind) => {
  const f = fixture();
  const e = required(f.effects[0]),
    c = required(e.consumer);
  if (kind === "pending") e.settlement = "pending";
  if (kind === "sequence") c.consumedUpToSeq = 1;
  if (kind === "input") required(c.modelInput[0]).seq = 3;
  if (kind === "execution") required(e.answers[0]).executionId = "e02";
  if (kind === "conversation") c.conversationId = "c02";
  if (kind === "duplicate") e.answers.push(required(e.answers[0]));
  if (kind === "extra") f.effects.push(e);
  if (kind === "marker") required(e.answers[0]).text += " extra";
  if (kind === "taskRun") e.taskRunId = required(f.effects[1]).taskRunId;
  if (kind === "scan") e.invocationId = "scan180000";
  if (kind === "missing") f.effects.shift();
  expect(required(f.check().items[0]).useful).toBe(false);
});
it("withholds missing effect conclusions under observation loss", () => {
  const f = fixture();
  f.effects.shift();
  f.context.effectsComplete = false;
  expect(required(f.check().items[0]).useful).toBeNull();
});

it("retains witnessed failures when other effects are unobserved", () => {
  const f = fixture();
  required(required(f.effects[0]).consumer).outcome = "aborted";
  f.context.effectsComplete = false;
  const a = f.check();
  expect(a.items[0]?.useful).toBe(false);
  expect(a.items[1]?.useful).toBeNull();
});
it("counts skips, pending settlements, catch-up and duplicate answers", () => {
  const f = fixture();
  Object.assign(required(f.effects[0]), { settlement: "skipped", skipReason: "busy" });
  required(f.effects[1]).settlement = "pending";
  required(f.effects[2]).catchUp = true;
  const e = required(f.effects[3]);
  e.answers.push(required(e.answers[0]));
  expect(f.check().counts).toEqual({ skipped: { busy: 1 }, pending: 1, catchUp: 1, duplicates: 1 });
});

it("keeps shifted useful work but refuses ambiguous repeated acquisitions", () => {
  const f = fixture();
  const first = required(f.scans[0]);
  const second = required(f.scans[1]);
  const claim = required(first.acquired.shift());
  claim.acquiredMs += 60000;
  claim.committedMs += 60000;
  second.acquired.push(claim);
  Object.assign(required(f.effects[0]), {
    invocationId: second.invocationId,
    fireMs: second.tickMs + 20,
    admissionMs: second.tickMs + 40,
  });
  expect(f.check().exposure).toBe("invalid");
  expect(f.check().items[0]?.useful).toBe(true);
  first.acquired.push(claim);
  expect(f.check().items[0]?.useful).toBe(false);
});
