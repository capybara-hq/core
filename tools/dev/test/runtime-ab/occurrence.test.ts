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
      ownerId: `member${id}`,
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
          ownerId: `member${id}`,
          taskRunId: `taskrun${id}`,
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
      ownerId: `member${id}`,
      taskRunLink: { taskRunId: `taskrun${id}`, conversationId, owningRunId: id },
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
  e.taskRunLink.owningRunId = null;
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
  if (["scan", "taskRun", "conversation", "execution"].includes(kind)) {
    expect(f.check().items[0]?.useful).toBeNull();
    expect(f.check().unassigned).toHaveLength(1);
  } else expect(required(f.check().items[0]).useful).toBe(false);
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
  expect(f.check().items[0]?.useful).toBeNull();
  expect(f.check().unassigned).toEqual([{ index: 0, reason: "ambiguous-claim" }]);
});

it.each(["control", "spread", "concentrated"] as const)(
  "reports foreign work in %s independently of scans",
  (arm) => {
    const f = fixture(arm);
    const extra = required(fixture().effects[0]);
    Object.assign(extra, {
      id: "13",
      taskId: "t13",
      ownerId: "member13",
      taskRunId: "taskrun13",
      conversationId: "c13",
      owningRunId: "13",
      taskRunLink: { taskRunId: "taskrun13", conversationId: "c13", owningRunId: "13" },
    });
    Object.assign(required(extra.consumer), {
      conversationId: "c13",
      runId: "13",
      executionId: "e13",
      modelInput: [{ seq: 2, marker: "input-13" }],
    });
    extra.answers = [{ conversationId: "c13", executionId: "e13", text: "answer-13" }];
    const index = f.effects.push(extra) - 1;
    const a = f.check();
    expect(a.exposure).toBe("valid");
    expect(a.items).toHaveLength(arm === "control" ? 0 : 12);
    expect(a.items.every((i) => i.useful)).toBe(true);
    expect(a.unassigned).toEqual([
      { index, reason: arm === "control" ? "unexpected-control" : "unknown-id" },
    ]);
    f.context.effectsComplete = false;
    expect(f.check().unassigned).toEqual(a.unassigned);
  },
);
it.each(["id", "taskId", "scheduledFor"])(
  "isolates an extra %s mismatch even with reused downstream identities",
  (field) => {
    const f = fixture();
    const extra = { ...required(f.effects[0]) };
    if (field === "scheduledFor") extra.scheduledFor++;
    else if (field === "id") extra.id = "13";
    else extra.taskId = "wrong";
    f.effects.push(extra);
    const a = f.check();
    expect(a.items.every((i) => i.useful)).toBe(true);
    expect(a.counts.duplicates).toBe(0);
    expect(a.unassigned).toEqual([
      { index: 12, reason: field === "id" ? "unknown-id" : "key-mismatch" },
    ]);
  },
);
it.each(["taskRunId", "owningRunId", "ownerId"] as const)(
  "rejects an independent swap of %s",
  (field) => {
    const f = fixture();
    const a = required(f.effects[0]),
      b = required(f.effects[1]);
    const original = a[field];
    Object.assign(a, { [field]: b[field] });
    Object.assign(b, { [field]: original });
    const result = f.check();
    expect(result.unassigned?.map((u) => u.index)).toEqual([0, 1]);
    expect(result.items.slice(0, 2).map((i) => i.useful)).toEqual([null, null]);
    expect(result.items.filter((i) => i.useful)).toHaveLength(10);
  },
);
it.each([
  "claim-run",
  "claim-owner",
  "link-run",
  "link-conversation",
  "consumer",
  "false-absorption",
])("requires independent identity evidence for %s", (kind) => {
  const f = fixture();
  const e = required(f.effects[0]);
  const claim = required(required(f.scans[0]).acquired[0]);
  if (kind === "claim-run") claim.taskRunId = "foreign";
  if (kind === "claim-owner") claim.ownerId = "foreign";
  if (kind === "link-run") e.taskRunLink.taskRunId = "foreign";
  if (kind === "link-conversation") e.taskRunLink.conversationId = "foreign";
  if (kind === "consumer") required(e.consumer).runId = "foreign";
  if (kind === "false-absorption") e.owningRunId = null;
  expect(f.check().items[0]).toMatchObject({
    useful: null,
    completed: false,
    consumed: false,
    absorbed: false,
  });
  expect(f.check().unassigned).toHaveLength(1);
});
it.each([true, false])(
  "withholds unlinked aborts but keeps proven failures with effectsComplete=%s",
  (complete) => {
    const f = fixture();
    f.context.effectsComplete = complete;
    const e = required(f.effects[0]);
    required(e.consumer).outcome = "aborted";
    e.invocationId = "wrong";
    required(required(f.effects[1]).consumer).outcome = "aborted";
    const a = f.check();
    expect(a.items[0]).toMatchObject({
      joined: false,
      completed: false,
      consumed: false,
      useful: null,
    });
    expect(a.items[1]).toMatchObject({
      joined: true,
      completed: true,
      consumed: false,
      useful: false,
    });
    expect(a.unassigned).toEqual([{ index: 0, reason: "invocation-mismatch" }]);
  },
);
it.each([true, false])(
  "does not turn unrelated records into a duplicate or a success with coverage=%s",
  (complete) => {
    const f = fixture();
    f.context.effectsComplete = complete;
    const e = required(f.effects[0]);
    e.taskId = "other";
    e.owningRunId = null;
    e.taskRunLink.owningRunId = null;
    f.effects.push({ ...e, taskId: "another" });
    const a = f.check();
    expect(a.counts.duplicates).toBe(0);
    expect(a.items[0]).toMatchObject({
      joined: false,
      completed: false,
      consumed: false,
      absorbed: false,
      useful: null,
    });
    expect(a.unassigned).toHaveLength(2);
  },
);
it("distinguishes missing claim evidence from a measured missing effect", () => {
  const f = fixture();
  required(f.scans[0]).acquired.shift();
  f.effects.splice(1, 1);
  expect(f.check().items[1]?.useful).toBe(false);
  expect(f.check().unassigned).toEqual([{ index: 0, reason: "missing-claim" }]);
  f.context.scansComplete = false;
  expect(f.check().unassigned).toEqual([{ index: 0, reason: "unknown-claim" }]);
  expect(f.check().items[0]?.useful).toBeNull();
});
it("retains confirmed duplicate and incorrect answers under loss", () => {
  const f = fixture();
  f.context.effectsComplete = false;
  f.effects.push(required(f.effects[0]));
  required(required(f.effects[1]).answers[0]).text = "wrong";
  const a = f.check();
  expect(a.counts.duplicates).toBe(1);
  expect(a.items[0]?.useful).toBe(false);
  expect(a.items[1]).toMatchObject({ incorrectAnswer: true, useful: false });
  expect(a.unassigned).toEqual([]);
});
it("withholds conflicting execution identities across independently matched claims", () => {
  const f = fixture();
  const e = required(f.effects[0]);
  required(e.consumer).executionId = "e02";
  required(e.answers[0]).executionId = "e02";
  expect(f.check().items[0]?.useful).toBeNull();
  expect(f.check().unassigned).toHaveLength(2);
});

it("requires unique committed task runs even if one effect is missing", () => {
  const f = fixture();
  const claims = required(f.scans[0]).acquired;
  required(claims[1]).taskRunId = required(claims[0]).taskRunId;
  f.effects.splice(1, 1);
  expect(f.check().unassigned).toEqual([{ index: 0, reason: "ambiguous-claim" }]);
  expect(f.check().items[0]?.useful).toBeNull();
});

it("partitions mixed evidence without losing an independently linked abort", () => {
  const f = fixture();
  const e = required(f.effects[0]);
  required(e.consumer).outcome = "aborted";
  f.effects.push({ ...e, invocationId: "wrong" }, required(f.effects[1]));
  f.context.effectsComplete = false;
  const a = f.check();
  expect(a.items[0]).toMatchObject({ joined: true, effectIndices: [0], useful: false });
  expect(a.items[1]?.effectIndices).toEqual([1, 13]);
  expect(a.unassigned).toEqual([{ index: 12, reason: "invocation-mismatch" }]);
  expect(a.counts.duplicates).toBe(1);
  expect(
    [...a.items.flatMap((i) => i.effectIndices), ...a.unassigned.map((u) => u.index)].sort(
      (a, b) => a - b,
    ),
  ).toEqual(f.effects.map((_, i) => i));
});

it("isolates conflicting executions without suppressing a separate proven abort", () => {
  const f = fixture();
  const e = required(f.effects[0]);
  const other = structuredClone(e);
  required(e.consumer).outcome = "aborted";
  required(other.consumer).executionId = "e02";
  required(other.answers[0]).executionId = "e02";
  f.effects.push(other);
  expect(f.check().items[0]).toMatchObject({ effectIndices: [0], useful: false });
  expect(f.check().unassigned.map((u) => u.index)).toEqual([1, 12]);
});
