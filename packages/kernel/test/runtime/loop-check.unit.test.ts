import { describe, expect, it, vi } from "vitest";
import type { AppendEvent } from "../../src/conversations/event-log.js";
import { ModelPurposesService, PurposeAttemptError } from "../../src/models/purposes.js";
import type { LoopContext } from "../../src/runtime/loop.js";
import { checkProgress, checkSummary } from "../../src/runtime/loop-check.js";
import type { LoopFingerprint } from "../../src/runtime/loop-detection.js";
import { RunExecution } from "../../src/runtime/run-execution.js";

const failure: LoopFingerprint = {
  calls: "raw-id",
  success: null,
  error: "private-error",
  text: "private-text",
};
const ok = { ...failure, success: "new-success", error: null };
describe("auxiliary evidence", () => {
  it("uses bounded equality labels, never original identifiers or content", () => {
    expect(checkSummary([failure], 2)).toBeNull();
    expect(checkSummary([failure, failure], 2)).toBe("[[1,0,2,3],[1,0,2,3]]");
    expect(checkSummary(Array(33).fill(failure), 33)).toBeNull();
    expect(checkSummary(Array(32).fill(failure), 32)?.length).toBeLessThan(4096);
  });
  it("waits for a full interval after a new result or check", () => {
    expect(checkSummary([failure, ok], 2)).toBeNull();
    expect(checkSummary([ok, ok, ok], 2)).not.toBeNull();
    const checked = { ...failure, checked: true as const };
    expect(checkSummary([checked, failure], 2)).toBeNull();
    expect(checkSummary([checked, failure, failure], 2)).not.toBeNull();
  });
});

const ctx = {
  orgId: "o",
  runId: "r",
  agentId: "a",
  triggerAccountId: "u",
  agentVersion: 1,
  conversationId: "c",
  conversationKind: "chat",
  signal: new AbortController().signal,
  shutdown: new AbortController().signal,
} as LoopContext;
const usage = { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
type Deps = Parameters<typeof checkProgress>[0];
function fixture(reply = "STUCK") {
  const rows: AppendEvent[] = [];
  const record = async (_: string, events: AppendEvent[]) => {
    rows.push(...events);
    return { written: events, toSeq: rows.length };
  };
  const chat = vi.fn<Deps["purposes"]["chat"]>(async (_org, _purpose, req, _signal, opts) => {
    if (reply === "disabled") throw new Error("disabled");
    const target = { provider: "p", model: "m" };
    await opts.beforeSend?.(target, { ...req, model: "m", params: {} });
    expect(rows.at(-1)?.payload).toMatchObject({ phase: "dispatch" });
    if (reply === "timeout") throw new PurposeAttemptError(new Error("timeout"), 15, "p", "m", 2);
    return {
      ...target,
      usage,
      content: [{ type: "text" as const, text: reply }],
      stopReason: "end_turn" as const,
    };
  });
  const deps = {
    purposes: { chat },
    eventLog: {
      findByIdem: async (_: string, key: string) => rows.find((r) => r.idemKey === key),
      append: record,
      notify: vi.fn(),
    },
    stepLog: {
      appendReported: record,
      appendCounted: vi.fn(async (id: string, _counter: unknown, events: AppendEvent[]) =>
        record(id, events),
      ),
    },
  } as unknown as Deps;
  return { rows, chat, deps, run: () => checkProgress(deps, ctx, 2, "[[1,0,2,0],[1,0,2,0]]") };
}
// Exercise the real purpose, stream opener and consumer. Only resolution and storage are fake.
function streamFixture() {
  const { deps, rows } = fixture();
  const controller = new AbortController();
  const failure = new Error("provider failed on open");
  const stream = vi.fn(() => {
    throw failure;
  });
  const service: ModelPurposesService = Object.assign(
    Object.create(ModelPurposesService.prototype),
    {
      resolve: async () => ({ model: { provider: "p", model: "m" }, params: {} }),
      providers: {
        resolve: async () => ({
          provider: { stream },
          info: { id: "m", parameters: [], maxOutputTokens: 16, streamIdleTimeoutMs: 30000 },
        }),
      },
    },
  );
  const errors: unknown[] = [];
  deps.purposes = {
    chat: async (...args) => {
      try {
        return await service.chat(...args);
      } catch (error) {
        errors.push(error);
        throw error;
      }
    },
  };
  const run = () =>
    checkProgress(
      deps,
      {
        ...ctx,
        signal: controller.signal,
        parent: {
          runId: "parent",
          budgetRunId: "budget",
          conversationId: "root",
          callId: "x",
          depth: 0,
          rootConversationId: "root",
        },
      },
      2,
      "[]",
    );
  return { run, rows, controller, stream, errors, failure, counted: deps.stepLog.appendCounted };
}

describe("loop check dispatch boundary", () => {
  it.each(["cancel", "deadline"])(
    "does not bill or dispatch after a late second claim on %s",
    async (mode) => {
      const { run, rows, controller, stream, errors, counted } = streamFixture();
      let entered!: () => void;
      let release!: () => void;
      const parked = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const claim = vi
        .spyOn(RunExecution, "assertClaim")
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => {
          entered();
          return gate;
        });
      const pending = run();
      try {
        await parked;
        expect(claim).toHaveBeenCalledTimes(2);
        expect(rows.map((e) => e.payload)).toMatchObject([{ phase: "dispatch" }]);
        if (mode === "cancel") controller.abort();
        else await vi.advanceTimersByTimeAsync(10000);
        expect(await pending).toBe(false);
        const settled = structuredClone(rows);
        release();
        // Drain the resumed generator and its queued return before checking for late effects.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(await run()).toBe(false);
        expect(rows).toEqual(settled);
        expect(stream).not.toHaveBeenCalled();
        expect(rows.filter((e) => e.type === "usage")).toEqual([]);
        expect(counted).not.toHaveBeenCalled();
        expect(errors).toMatchObject([{ name: "StepAborted" }]);
        expect(rows.map((e) => e.payload)).toMatchObject([
          { phase: "dispatch" },
          { phase: "result" },
        ]);
      } finally {
        release();
        controller.abort();
        claim.mockRestore();
        vi.useRealTimers();
        await pending;
      }
    },
  );

  it("estimates once when provider.stream itself throws after the second claim", async () => {
    const { run, rows, stream, errors, failure, counted } = streamFixture();
    expect(await run()).toBe(false);
    expect(await run()).toBe(false);
    expect(stream).toHaveBeenCalledOnce();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(PurposeAttemptError);
    expect((errors[0] as PurposeAttemptError).cause).toBe(failure);
    expect(rows.map((e) => e.type)).toEqual(["loop_check", "loop_check", "usage"]);
    expect(rows[1]?.payload).toMatchObject({ phase: "result", outcome: "failed" });
    expect(rows[2]?.payload).toMatchObject({ purpose: "loop_check", outputTokens: 0 });
    const billed = rows[2]?.payload as { inputTokens?: number } | undefined;
    expect(billed?.inputTokens).toBeGreaterThan(0);
    expect(counted).toHaveBeenCalledOnce();
    expect(counted).toHaveBeenCalledWith(
      "c",
      { parentRunId: "parent", budgetRunId: "budget" },
      rows.slice(1),
    );
  });
});

describe("auxiliary execution", () => {
  it.each(["STUCK", "PROGRESS", "not STUCK", "disabled", "timeout"])(
    "records %s once across a retried boundary",
    async (reply) => {
      const { run, rows, chat } = fixture(reply);
      expect(await run()).toBe(reply === "STUCK");
      expect(await run()).toBe(reply === "STUCK");
      expect(chat).toHaveBeenCalledTimes(1);
      const bills = rows.filter((r) => r.type === "usage");
      expect(bills).toHaveLength(reply === "disabled" ? 0 : 1);
      if (reply === "timeout")
        expect(bills[0]?.payload).toMatchObject({
          purpose: "loop_check",
          inputTokens: 15,
          outputTokens: 2,
        });
    },
  );
  it("does not bill when stopped during intent persistence", async () => {
    const { deps, rows } = fixture();
    const controller = new AbortController();
    const append = deps.eventLog.append;
    deps.eventLog.append = async (id, events) => {
      const result = await append(id, events);
      controller.abort();
      return result;
    };
    expect(await checkProgress(deps, { ...ctx, signal: controller.signal }, 2, "[]")).toBe(false);
    expect(rows.some((e) => e.type === "usage")).toBe(false);
  });
  it("never resends an intent with an uncertain outcome", async () => {
    const { rows, chat, run } = fixture();
    rows.push({ type: "loop_check", idemKey: "loop_check:r:2", payload: { phase: "dispatch" } });
    expect(await run()).toBe(false);
    expect(rows.at(-1)?.payload).toMatchObject({ outcome: "unknown" });
    expect(chat).not.toHaveBeenCalled();
  });
  it("charges child usage to the parent budget window", async () => {
    const { deps } = fixture();
    await checkProgress(
      deps,
      {
        ...ctx,
        parent: {
          runId: "parent",
          budgetRunId: "budget",
          conversationId: "root",
          callId: "x",
          depth: 0,
          rootConversationId: "root",
        },
      },
      2,
      "[]",
    );
    expect(deps.stepLog.appendCounted).toHaveBeenCalledWith(
      "c",
      { parentRunId: "parent", budgetRunId: "budget" },
      expect.arrayContaining([expect.objectContaining({ type: "usage" })]),
    );
  });
});
