import type { ModelUsage } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import type {
  ConversationEvent,
  ConversationEventBody,
  EventPayload,
} from "../../src/conversations/events.js";
import { buildTrajectory } from "../../src/evals/trajectory.js";
import { costOf, type ModelPrice } from "../../src/models/prices.js";

const T0 = Date.parse("2026-10-22T08:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms);
const iso = (ms: number) => at(ms).toISOString();

/** 按顺序编号的事件构造器：`e(ms, runId, body)`。 */
function log() {
  const events: ConversationEvent[] = [];
  const e = (ms: number, runId: string | null, body: ConversationEventBody) => {
    events.push({
      ...body,
      conversationId: "conv-1",
      seq: events.length + 1,
      runId,
      createdAt: at(ms),
    } as ConversationEvent);
  };
  return { events, e };
}

const request = (
  over: Partial<EventPayload<"model_call">["request"]> = {},
): EventPayload<"model_call">["request"] => ({
  fromSeq: 1,
  toSeq: 2,
  summarySeq: null,
  systemHash: "sys",
  reminderSeqs: [],
  maxOutputTokens: 4096,
  params: {},
  absorbedUpToSeq: 1,
  tools: [],
  ...over,
});

const usage = (input: number, output: number, read = 0, write = 0): ModelUsage => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadTokens: read,
  cacheWriteTokens: write,
});

const PRICE_M1: ModelPrice = {
  provider: "p",
  model: "m1",
  inputPerMTok: 3,
  outputPerMTok: 15,
  cacheReadPerMTok: 0.3,
  cacheWritePerMTok: 3.75,
};
const PRICE_M2: ModelPrice = {
  provider: "p",
  model: "m2",
  inputPerMTok: 1,
  outputPerMTok: 5,
  cacheReadPerMTok: null,
  cacheWritePerMTok: null,
};
function pricedTrajectory(events: ConversationEvent[], ...prices: ModelPrice[]) {
  return buildTrajectory(
    events.map((event) => {
      if (event.type !== "usage") return event;
      const price = prices.find(
        (p) => p.provider === event.payload.provider && p.model === event.payload.model,
      );
      return price === undefined
        ? event
        : {
            ...event,
            payload: {
              ...event.payload,
              priceSnapshot: {
                version: 1,
                status: "priced",
                currency: "USD",
                inputPerMTok: String(price.inputPerMTok),
                outputPerMTok: String(price.outputPerMTok),
                cacheReadPerMTok:
                  price.cacheReadPerMTok === null ? null : String(price.cacheReadPerMTok),
                cacheWritePerMTok:
                  price.cacheWritePerMTok === null ? null : String(price.cacheWritePerMTok),
                cacheWritePerMTokByTtl: Object.fromEntries(
                  Object.entries(price.cacheWritePerMTokByTtl ?? {}).map(([ttl, rate]) => [
                    ttl,
                    String(rate),
                  ]),
                ),
              },
            },
          };
    }),
  );
}

const U0 = usage(1000, 200, 500, 100);
const U1 = usage(2000, 50, 0, 0);

/** 一次运行：第 0 步主模型失败 + 兜底成功，调用一个需审批的工具和 AskUserQuestion；第 1 步收尾。 */
function scenario() {
  const { events, e } = log();
  e(0, null, {
    type: "user_message",
    payload: { content: [{ type: "text", text: "hi" }], authorAccountId: "acc-1" },
  });
  e(10, "r1", {
    type: "run_started",
    payload: {
      agentVersion: 3,
      model: { provider: "p", model: "m1" },
      triggerAccountId: "acc-1",
    },
  });
  e(100, "r1", {
    type: "model_call",
    payload: {
      step: 0,
      attempt: 0,
      provider: "p",
      model: "m1",
      fallback: false,
      request: request(),
    },
  });
  e(300, "r1", {
    type: "model_call",
    payload: {
      step: 0,
      attempt: 1,
      provider: "p",
      model: "m2",
      fallback: true,
      request: request({ maxOutputTokens: 1024 }),
    },
  });
  e(1300, "r1", {
    type: "assistant_message",
    payload: {
      step: 0,
      content: [
        { type: "thinking", text: "hmm" },
        { type: "text", text: "Let me " },
        { type: "text", text: "check." },
        { type: "tool_call", id: "c1", name: "lookup", input: { q: 1 } },
        { type: "tool_call", id: "c2", name: "AskUserQuestion", input: { question: "Which?" } },
      ],
      stopReason: "tool_use",
    },
  });
  e(1300, "r1", { type: "usage", payload: { step: 0, provider: "p", model: "m2", ...U0 } });
  e(1400, "r1", {
    type: "approval_requested",
    payload: {
      step: 0,
      callId: "c1",
      approvalId: "ap1",
      toolKey: "lookup",
      expiresAt: iso(9e6),
      requestedFor: "acc-1",
      approverRole: null,
    },
  });
  e(2400, "r1", {
    type: "approval_decided",
    payload: {
      approvalId: "ap1",
      callId: "c1",
      decision: "approved",
      scope: "once",
      byAccountId: "acc-2",
    },
  });
  e(2500, "r1", {
    type: "tool_call_started",
    payload: { step: 0, callId: "c1", toolKey: "lookup", specHash: "h1" },
  });
  e(2750, "r1", {
    type: "tool_result",
    payload: { step: 0, callId: "c1", toolKey: "lookup", content: "42", isError: false },
  });
  e(2800, "r1", {
    type: "tool_call_started",
    payload: { step: 0, callId: "c2", toolKey: "AskUserQuestion", specHash: "h2" },
  });
  e(2810, "r1", {
    type: "question_asked",
    payload: {
      step: 0,
      callId: "c2",
      questionId: "q1",
      form: { title: "Which?", fields: [] },
      expiresAt: iso(9e6),
    },
  });
  e(5000, "r1", {
    type: "question_answered",
    payload: {
      questionId: "q1",
      callId: "c2",
      answer: { pick: "a" },
      byAccountId: "acc-1",
      outcome: "answered",
    },
  });
  e(5010, "r1", {
    type: "tool_call_started",
    payload: { step: 0, callId: "c2", toolKey: "AskUserQuestion", specHash: "h2" },
  });
  e(5020, "r1", {
    type: "tool_result",
    payload: {
      step: 0,
      callId: "c2",
      toolKey: "AskUserQuestion",
      content: "pick: a",
      isError: false,
      outputId: "out-1",
    },
  });
  e(5100, "r1", {
    type: "model_call",
    payload: {
      step: 1,
      attempt: 0,
      provider: "p",
      model: "m1",
      fallback: false,
      request: request(),
    },
  });
  e(5600, "r1", {
    type: "assistant_message",
    payload: { step: 1, content: [{ type: "text", text: "Done" }], stopReason: "end_turn" },
  });
  e(5600, "r1", { type: "usage", payload: { step: 1, provider: "p", model: "m1", ...U1 } });
  e(5700, "r1", {
    type: "run_finished",
    payload: { reason: "completed", consumedUpToSeq: 1 },
  });
  return events;
}

describe("costOf", () => {
  it("applies TTL prices, including zero, and falls back for missing rates and breakdowns", () => {
    const price = { ...PRICE_M1, cacheWritePerMTokByTtl: { 300: 0, 3600: 7 } };
    const tiered = {
      ...usage(0, 0, 0, 100),
      cacheWriteByTtl: [
        { ttl: 300, tokens: 10 },
        { ttl: 3600, tokens: 25 },
        { ttl: 43200, tokens: 65 },
      ],
    };
    expect(costOf(tiered, price)).toBe((25 * 7 + 65 * 3.75) / 1e6);
    expect(costOf(tiered, { ...price, cacheWritePerMTok: null })).toBe((25 * 7 + 65 * 3) / 1e6);
    expect(costOf(usage(0, 0, 0, 100), price)).toBe((100 * 3.75) / 1e6);
    expect(costOf({ ...tiered, cacheWriteTokens: 101 }, price)).toBe((101 * 3.75) / 1e6);
  });

  it("按每百万 token 计价；没有价格 → null", () => {
    expect(costOf(U1, PRICE_M1)).toBeCloseTo((2000 * 3 + 50 * 15) / 1e6, 12);
    expect(costOf(U0, PRICE_M1)).toBeCloseTo(
      (1000 * 3 + 200 * 15 + 500 * 0.3 + 100 * 3.75) / 1e6,
      12,
    );
    expect(costOf(U1, undefined)).toBeNull();
  });

  it("缓存价为 null 时按输入价", () => {
    expect(costOf(U0, PRICE_M2)).toBeCloseTo((1000 + 200 * 5 + 500 + 100) / 1e6, 12);
  });
});

describe("buildTrajectory", () => {
  it("失败尝试 + 兜底成功、需审批的工具、AskUserQuestion：延迟、审批链与成本", () => {
    const runs = pricedTrajectory(scenario(), PRICE_M1, PRICE_M2);
    expect(runs).toHaveLength(1);
    const run = runs[0];
    if (!run) throw new Error("no run");
    expect(run).toMatchObject({
      runId: "r1",
      agentVersion: 3,
      triggerAccountId: "acc-1",
      startedAt: iso(10),
      endedAt: iso(5700),
      end: { kind: "finished", detail: "completed" },
    });
    expect(run.steps.map((s) => s.step)).toEqual([0, 1]);
    const [s0, s1] = run.steps;
    if (!s0 || !s1) throw new Error("missing steps");

    // 第 0 步：主模型失败（后无 usage），兜底成功
    expect(s0.modelCalls).toHaveLength(2);
    expect(s0.modelCalls[0]).toMatchObject({
      seq: 3,
      step: 0,
      attempt: 0,
      provider: "p",
      model: "m1",
      fallback: false,
      startedAt: iso(100),
      latencyMs: null,
      outcome: "failed",
      usage: null,
      cost: null,
    });
    const ok = s0.modelCalls[1];
    expect(ok).toMatchObject({
      seq: 4,
      attempt: 1,
      model: "m2",
      fallback: true,
      outcome: "ok",
      latencyMs: 1000,
      usage: U0,
    });
    expect(ok?.request.maxOutputTokens).toBe(1024);
    expect(ok?.cost?.amounts.USD).toBe("0.0026");
    expect(s0.text).toBe("Let me check.");
    expect(s0.stopReason).toBe("tool_use");

    // 工具调用：input 取自 assistant_message 的 tool_call 块；耗时 = tool_result − tool_call_started
    expect(s0.toolCalls.map((t) => t.callId)).toEqual(["c1", "c2"]);
    const [c1, c2] = s0.toolCalls;
    expect(c1).toEqual({
      callId: "c1",
      step: 0,
      toolKey: "lookup",
      input: { q: 1 },
      startedAt: iso(2500),
      durationMs: 250,
      result: { content: "42", isError: false },
      approval: {
        approvalId: "ap1",
        requestedAt: iso(1400),
        decision: "approved",
        scope: "once",
        byAccountId: "acc-2",
        decidedAt: iso(2400),
      },
      question: null,
    });
    expect(c2).toMatchObject({
      callId: "c2",
      toolKey: "AskUserQuestion",
      input: { question: "Which?" },
      // 输入请求之后再次执行：耗时只算产出结果的那次执行
      durationMs: 10,
      result: { content: "pick: a", isError: false, outputId: "out-1" },
      approval: null,
      question: { questionId: "q1", askedAt: iso(2810), outcome: "answered", byAccountId: "acc-1" },
    });

    expect(s1.modelCalls).toHaveLength(1);
    expect(s1.modelCalls[0]).toMatchObject({ outcome: "ok", latencyMs: 500, usage: U1 });
    expect(s1.text).toBe("Done");
    expect(s1.stopReason).toBe("end_turn");
    expect(s1.toolCalls).toEqual([]);

    expect(run.totals.usage).toEqual(usage(3000, 250, 500, 100));
    expect(run.totals.modelCalls).toBe(3);
    expect(run.totals.toolCalls).toBe(2);
    expect(run.totals.durationMs).toBe(5690);
    expect(run.totals.cost.amounts.USD).toBe("0.00935");
  });

  it("projects incomplete historical usage safely and keeps image output separate", () => {
    const { e, events } = log();
    e(10, "r1", {
      type: "run_started",
      payload: {
        agentVersion: 1,
        model: { provider: "p", model: "m1" },
        triggerAccountId: "acc-1",
      },
    });
    e(20, "r1", {
      type: "usage",
      payload: {
        step: 0,
        purpose: "image",
        inputTokens: 6.5,
        cacheReadTokens: "bad",
        outputImages: 2,
      },
    } as unknown as ConversationEventBody);
    const [run] = buildTrajectory(events);
    expect(run?.totals).toMatchObject({
      usage: {
        inputTokens: 7,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputImages: 2,
      },
      cost: { amounts: {}, unpricedTokens: 0, historicalUnknownTokens: 7 },
    });
  });

  it("prices a trajectory's recorded write tiers", () => {
    const events = scenario().map((e) =>
      e.type === "usage" && e.payload.model === "m2"
        ? { ...e, payload: { ...e.payload, cacheWriteByTtl: [{ ttl: 3600, tokens: 100 }] } }
        : e,
    );
    const price = { ...PRICE_M2, cacheWritePerMTokByTtl: { 3600: 8 } };
    const [run] = pricedTrajectory(events, PRICE_M1, price);
    expect(run?.steps[0]?.modelCalls[1]?.cost?.amounts.USD).toBe("0.0033");
    expect(run?.steps[0]?.modelCalls[1]?.usage?.cacheWriteByTtl).toEqual([
      { ttl: 3600, tokens: 100 },
    ]);
  });

  it("shows the known subtotal and preserves distinct coverage counts in trajectories", () => {
    const events = scenario().map(
      (event): ConversationEvent =>
        event.type === "usage" && event.payload.model === "m1"
          ? {
              ...event,
              payload: {
                ...event.payload,
                priceSnapshot: { version: 1, currency: "USD", status: "unpriced" },
              },
            }
          : event,
    );
    const [unknown] = buildTrajectory(events);
    expect(unknown?.totals.cost).toEqual({
      amounts: {},
      unpricedTokens: 2050,
      historicalUnknownTokens: 1800,
    });
    const [run] = pricedTrajectory(events, PRICE_M1);
    expect(run?.steps[0]?.modelCalls[1]?.cost).toEqual({
      amounts: {},
      unpricedTokens: 0,
      historicalUnknownTokens: 1800,
    });
    expect(run?.totals.cost).toEqual({
      amounts: { USD: "0.00675" },
      unpricedTokens: 0,
      historicalUnknownTokens: 1800,
    });
  });

  it("拒绝的审批、超时的提问、失败与进行中的运行", () => {
    const { events, e } = log();
    e(0, "r1", {
      type: "run_started",
      payload: { agentVersion: 1, model: { provider: "p", model: "m1" }, triggerAccountId: "a" },
    });
    e(10, "r1", {
      type: "model_call",
      payload: {
        step: 0,
        attempt: 0,
        provider: "p",
        model: "m1",
        fallback: false,
        request: request(),
      },
    });
    e(20, "r1", {
      type: "assistant_message",
      payload: {
        step: 0,
        content: [
          { type: "tool_call", id: "x", name: "danger", input: {} },
          { type: "tool_call", id: "y", name: "AskUserQuestion", input: {} },
        ],
        stopReason: "tool_use",
      },
    });
    e(20, "r1", { type: "usage", payload: { step: 0, provider: "p", model: "m1", ...U1 } });
    e(30, "r1", {
      type: "approval_requested",
      payload: {
        step: 0,
        callId: "x",
        approvalId: "apx",
        toolKey: "danger",
        expiresAt: iso(1),
        requestedFor: null,
        approverRole: "admin",
      },
    });
    e(40, "r1", {
      type: "approval_decided",
      payload: { approvalId: "apx", callId: "x", decision: "denied", byAccountId: "boss" },
    });
    e(41, "r1", {
      type: "tool_result",
      payload: { step: 0, callId: "x", toolKey: "danger", content: "denied", isError: true },
    });
    e(50, "r1", {
      type: "tool_call_started",
      payload: { step: 0, callId: "y", toolKey: "AskUserQuestion", specHash: "h" },
    });
    e(51, "r1", {
      type: "question_asked",
      payload: {
        step: 0,
        callId: "y",
        questionId: "qy",
        form: { title: "?", fields: [] },
        expiresAt: iso(1),
      },
    });
    e(60, "r1", {
      type: "question_answered",
      payload: {
        questionId: "qy",
        callId: "y",
        answer: null,
        byAccountId: null,
        outcome: "expired",
      },
    });
    e(70, "r1", {
      type: "model_call",
      payload: {
        step: 1,
        attempt: 0,
        provider: "p",
        model: "m1",
        fallback: false,
        request: request(),
      },
    });
    e(80, "r1", {
      type: "run_failed",
      payload: { error: { code: "model.overloaded", message: "busy" } },
    });
    // 第二轮：还在进行中
    e(100, "r2", {
      type: "run_started",
      payload: { agentVersion: 2, model: { provider: "p", model: "m1" }, triggerAccountId: "b" },
    });
    e(110, "r2", {
      type: "model_call",
      payload: {
        step: 0,
        attempt: 0,
        provider: "p",
        model: "m1",
        fallback: false,
        request: request(),
      },
    });
    // 从未开始的运行（排队时被中止）不出现
    e(120, "r3", { type: "run_aborted", payload: { byAccountId: "b", reason: "user" } });

    const runs = pricedTrajectory(events, PRICE_M1);
    expect(runs.map((r) => r.runId)).toEqual(["r1", "r2"]);
    const [r1, r2] = runs;
    expect(r1?.end).toEqual({ kind: "failed", detail: "model.overloaded" });
    expect(r1?.endedAt).toBe(iso(80));
    const [x, y] = r1?.steps[0]?.toolCalls ?? [];
    expect(x).toMatchObject({
      toolKey: "danger",
      startedAt: null,
      durationMs: null,
      result: { content: "denied", isError: true },
      approval: { decision: "denied", byAccountId: "boss", decidedAt: iso(40) },
    });
    expect(x?.approval?.scope).toBeUndefined();
    expect(y).toMatchObject({
      result: null,
      durationMs: null,
      question: { questionId: "qy", outcome: "expired", byAccountId: null },
    });
    expect(r1?.steps[1]?.modelCalls[0]).toMatchObject({ outcome: "failed", usage: null });
    expect(r1?.steps[1]?.text).toBe("");
    expect(r1?.steps[1]?.stopReason).toBeNull();

    expect(r2).toMatchObject({ agentVersion: 2, endedAt: null, end: null });
    expect(r2?.totals.durationMs).toBeNull();
    expect(r2?.steps[0]?.modelCalls[0]).toMatchObject({ outcome: "pending", latencyMs: null });
    // 没有成功调用：合计成本为 0（没有需要定价的用量）
    expect(r2?.totals.cost).toEqual({ amounts: {}, unpricedTokens: 0, historicalUnknownTokens: 0 });
  });

  it("a question skipped by a message: outcome skipped, the message's seq, the author", () => {
    const { events, e } = log();
    e(0, "r1", {
      type: "run_started",
      payload: { agentVersion: 1, model: { provider: "p", model: "m1" }, triggerAccountId: "a" },
    });
    e(10, "r1", {
      type: "model_call",
      payload: {
        step: 0,
        attempt: 0,
        provider: "p",
        model: "m1",
        fallback: false,
        request: request(),
      },
    });
    e(20, "r1", {
      type: "assistant_message",
      payload: {
        step: 0,
        content: [{ type: "tool_call", id: "y", name: "AskUserQuestion", input: {} }],
        stopReason: "tool_use",
      },
    });
    e(30, "r1", {
      type: "tool_call_started",
      payload: { step: 0, callId: "y", toolKey: "AskUserQuestion", specHash: "h" },
    });
    e(40, "r1", {
      type: "question_asked",
      payload: {
        step: 0,
        callId: "y",
        questionId: "qy",
        form: { title: "?", fields: [] },
        expiresAt: iso(1),
      },
    });
    e(50, null, {
      type: "user_message",
      payload: { content: [{ type: "text", text: "never mind" }], authorAccountId: "a" },
    });
    const messageSeq = events.length;
    e(50, "r1", {
      type: "question_answered",
      payload: {
        questionId: "qy",
        callId: "y",
        answer: null,
        byAccountId: "a",
        outcome: "skipped",
        skippedBySeq: messageSeq,
      },
    });
    const [r1] = pricedTrajectory(events, PRICE_M1);
    expect(r1?.steps[0]?.toolCalls[0]?.question).toEqual({
      questionId: "qy",
      askedAt: iso(40),
      outcome: "skipped",
      byAccountId: "a",
      skippedBySeq: messageSeq,
    });
  });

  it("中止：被中止的步骤没有 usage，按失败计；end 为 aborted", () => {
    const { events, e } = log();
    e(0, "r1", {
      type: "run_started",
      payload: { agentVersion: 1, model: { provider: "p", model: "m1" }, triggerAccountId: "a" },
    });
    e(10, "r1", {
      type: "model_call",
      payload: {
        step: 0,
        attempt: 0,
        provider: "p",
        model: "m1",
        fallback: false,
        request: request(),
      },
    });
    e(20, "r1", {
      type: "assistant_message",
      payload: { step: 0, content: [{ type: "text", text: "par" }], stopReason: "aborted" },
    });
    e(30, "r1", { type: "run_aborted", payload: { byAccountId: "a", reason: "user" } });
    const [run] = buildTrajectory(events);
    expect(run?.end).toEqual({ kind: "aborted", detail: "user" });
    expect(run?.steps[0]?.modelCalls[0]?.outcome).toBe("failed");
    expect(run?.steps[0]?.text).toBe("par");
    expect(run?.steps[0]?.stopReason).toBe("aborted");
  });

  it("步骤在 usage 之后被重新发起：用量、回复与延迟都按最后一次 model_call 之后的事件配对", () => {
    const { events, e } = log();
    e(0, "r1", {
      type: "run_started",
      payload: { agentVersion: 1, model: { provider: "p", model: "m1" }, triggerAccountId: "a" },
    });
    const call = (ms: number, attempt: number) =>
      e(ms, "r1", {
        type: "model_call",
        payload: {
          step: 0,
          attempt,
          provider: "p",
          model: "m1",
          fallback: false,
          request: request(),
        },
      });
    call(10, 1);
    e(20, "r1", {
      type: "assistant_message",
      payload: { step: 0, content: [{ type: "text", text: "old" }], stopReason: "end_turn" },
    });
    e(20, "r1", { type: "usage", payload: { step: 0, provider: "p", model: "m1", ...U0 } });
    call(100, 2);
    e(400, "r1", {
      type: "assistant_message",
      payload: { step: 0, content: [{ type: "text", text: "new" }], stopReason: "end_turn" },
    });
    e(400, "r1", { type: "usage", payload: { step: 0, provider: "p", model: "m1", ...U1 } });
    e(410, "r1", { type: "run_finished", payload: { reason: "completed", consumedUpToSeq: 0 } });
    const [run] = pricedTrajectory(events, PRICE_M1);
    const [first, second] = run?.steps[0]?.modelCalls ?? [];
    expect(first?.outcome).toBe("failed");
    expect(second).toMatchObject({ outcome: "ok", latencyMs: 300, usage: U1 });
    expect(second?.cost?.amounts.USD).toBe("0.00675");
    expect(run?.steps[0]?.text).toBe("new");
    expect(run?.totals.usage).toEqual(U1);
  });
});

describe("buildTrajectory: hook denials", () => {
  it("a tool.preExecute denial sits on the tool call; a model.request denial on the step", () => {
    const { events, e } = log();
    e(0, null, {
      type: "user_message",
      payload: { content: [{ type: "text", text: "hi" }], authorAccountId: "acc-1" },
    });
    e(10, "r1", {
      type: "run_started",
      payload: {
        agentVersion: 1,
        model: { provider: "p", model: "m1" },
        triggerAccountId: "acc-1",
      },
    });
    e(20, "r1", {
      type: "model_call",
      payload: {
        step: 1,
        attempt: 1,
        provider: "p",
        model: "m1",
        fallback: false,
        request: request(),
      },
    });
    e(30, "r1", {
      type: "assistant_message",
      payload: {
        step: 1,
        content: [{ type: "tool_call", id: "c1", name: "mcp__t__x", input: { a: 1 } }],
        stopReason: "tool_use",
      },
    });
    e(31, "r1", { type: "usage", payload: { step: 1, provider: "p", model: "m1", ...U1 } });
    e(40, "r1", {
      type: "hook_denied",
      payload: {
        mount: "tool.preExecute",
        plugin: "guard",
        reason: "nope",
        cause: "deny",
        step: 1,
        callId: "c1",
      },
    });
    e(41, "r1", {
      type: "tool_result",
      payload: {
        step: 1,
        callId: "c1",
        toolKey: "mcp__t__x",
        content: 'Tool call blocked by the "guard" policy hook: nope',
        isError: true,
      },
    });
    e(50, "r1", {
      type: "hook_denied",
      payload: {
        mount: "model.request",
        plugin: "guard",
        reason: "The guard policy check did not respond in time",
        cause: "timeout",
        step: 2,
        attempt: 1,
      },
    });
    e(60, "r1", {
      type: "run_failed",
      payload: { error: { code: "run.hook_denied", message: "blocked" } },
    });
    const [run] = buildTrajectory(events);
    const [s1, s2] = run?.steps ?? [];
    expect(s1?.toolCalls[0]?.hookDenied).toEqual({
      plugin: "guard",
      reason: "nope",
      cause: "deny",
    });
    expect(s1?.toolCalls[0]?.startedAt).toBeNull();
    expect(s1?.modelHookDenied).toBeUndefined();
    expect(s2?.modelCalls).toEqual([]);
    expect(s2?.modelHookDenied).toEqual({
      plugin: "guard",
      reason: "The guard policy check did not respond in time",
      cause: "timeout",
      attempt: 1,
    });
    expect(run?.end).toEqual({ kind: "failed", detail: "run.hook_denied" });
  });

  it("a compaction call's usage counts in the totals, never as a step call's usage (I-1)", () => {
    const { events, e } = log();
    e(0, null, {
      type: "user_message",
      payload: { content: [{ type: "text", text: "hi" }], authorAccountId: "acc-1" },
    });
    e(10, "r1", {
      type: "run_started",
      payload: {
        agentVersion: 1,
        model: { provider: "p", model: "m1" },
        triggerAccountId: "acc-1",
      },
    });
    // the compaction call before step 1's model_call, then a step 2 that was denied (no model_call)
    e(15, "r1", {
      type: "compaction_summary",
      payload: { coversUpToSeq: 1, text: "summary", savedTokens: 0, step: 1 },
    });
    e(15, "r1", {
      type: "usage",
      payload: { step: 1, provider: "p", model: "m1", ...U0, purpose: "compaction" },
    });
    e(20, "r1", {
      type: "model_call",
      payload: {
        step: 1,
        attempt: 1,
        provider: "p",
        model: "m1",
        fallback: false,
        request: request(),
      },
    });
    e(30, "r1", {
      type: "assistant_message",
      payload: { step: 1, content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    });
    e(31, "r1", { type: "usage", payload: { step: 1, provider: "p", model: "m1", ...U1 } });
    e(40, "r1", { type: "compaction_failed", payload: { attempt: 1, reason: "x", step: 2 } });
    e(40, "r1", {
      type: "usage",
      payload: { step: 2, provider: "p", model: "m1", ...U1, purpose: "compaction" },
    });
    e(50, "r1", { type: "run_finished", payload: { reason: "completed", consumedUpToSeq: 1 } });
    const [run] = pricedTrajectory(events, PRICE_M1);
    expect(run?.steps.map((s) => s.step)).toEqual([1]);
    expect(run?.steps[0]?.modelCalls[0]?.usage).toEqual(U1);
    expect(run?.totals.modelCalls).toBe(1);
    expect(run?.totals.usage).toEqual(usage(5000, 300, 500, 100));
    expect(run?.totals.cost.amounts.USD).toBe("0.020025");
  });

  it("a compact run has no step: its chunked compaction usages sum into the run's totals", () => {
    const { events, e } = log();
    e(0, "r9", {
      type: "run_started",
      payload: {
        agentVersion: 1,
        model: { provider: "p", model: "m1" },
        triggerAccountId: "acc-1",
        trigger: "compact",
      },
    });
    // the two chunk calls as the kernel writes them: one usage per call, purpose compaction
    e(100, "r9", {
      type: "usage",
      payload: {
        step: 0,
        provider: "p",
        model: "m1",
        ...U0,
        purpose: "compaction",
        chunk: 1,
        chunks: 2,
      },
    });
    e(200, "r9", {
      type: "usage",
      payload: {
        step: 0,
        provider: "p",
        model: "m1",
        ...U1,
        purpose: "compaction",
        chunk: 2,
        chunks: 2,
      },
    });
    // the summary's own estimate is not usage: it never enters the totals
    e(300, "r9", {
      type: "compaction_summary",
      payload: { coversUpToSeq: 0, text: "summary", savedTokens: 5000, step: 0 },
    });
    e(400, "r9", { type: "run_finished", payload: { reason: "completed", consumedUpToSeq: 0 } });
    const [run] = pricedTrajectory(events, PRICE_M1);
    // no model step to pair: the usage lands in the totals only
    expect(run?.steps).toEqual([]);
    expect(run?.totals.modelCalls).toBe(0);
    expect(run?.totals.toolCalls).toBe(0);
    expect(run?.totals.usage).toEqual(usage(3000, 250, 500, 100));
    expect(run?.totals.cost.amounts.USD).toBe("0.013275");
    expect(run?.end).toEqual({ kind: "finished", detail: "completed" });
  });

  it("a fork invocation's run carries the fork span: the skill, the child it ran and its report (phase D)", () => {
    const { events, e } = log();
    const forkRun = (runId: string, ms: number, skill: string) => {
      e(ms, null, {
        type: "user_message",
        payload: {
          content: [{ type: "text", text: `The user ran the skill "${skill}" …` }],
          authorAccountId: "acc-1",
          skill: {
            id: `sk-${skill}`,
            version: 2,
            source: "o",
            name: skill,
            plugin: "acme",
            arguments: "src",
            mode: "fork",
            agentType: "general-purpose",
          },
        },
      });
      const invokedSeq = events.length;
      e(ms + 1, runId, {
        type: "run_started",
        payload: {
          agentVersion: 1,
          model: { provider: "p", model: "m1" },
          triggerAccountId: "acc-1",
        },
      });
      return invokedSeq;
    };
    const s1 = forkRun("r1", 0, "review");
    e(2, "r1", {
      type: "subagent_dispatched",
      payload: {
        step: 0,
        callId: `skill-${s1}`,
        subagentId: "child-1",
        childRunId: "child-run-1",
        agentType: "acme:code-reviewer",
        description: "review",
        resumed: false,
        model: { provider: "p", model: "m1" },
        invokedSeq: s1,
      },
    });
    e(5, "r1", {
      type: "subagent_finished",
      payload: {
        subagentId: "child-1",
        childRunId: "child-run-1",
        callId: `skill-${s1}`,
        status: "completed",
        toolCalls: 0,
        durationMs: 3,
        usage: U1,
      },
    });
    e(6, "r1", {
      type: "skill_fork_result",
      payload: {
        invokedSeq: s1,
        subagentId: "child-1",
        childRunId: "child-run-1",
        text: 'Report from the sub-agent that ran the skill "review":\n\nok',
      },
    });
    e(7, "r1", { type: "run_finished", payload: { reason: "completed", consumedUpToSeq: s1 } });
    // a fork whose run ended before anything was dispatched
    const s2 = forkRun("r2", 10, "audit");
    e(12, "r2", {
      type: "skill_fork_result",
      payload: { invokedSeq: s2, text: "not started" },
    });
    e(13, "r2", { type: "run_aborted", payload: { byAccountId: "acc-1", reason: "user" } });
    // a plain run has no fork span
    e(20, null, {
      type: "user_message",
      payload: { content: [{ type: "text", text: "hi" }], authorAccountId: "acc-1" },
    });
    e(21, "r3", {
      type: "run_started",
      payload: {
        agentVersion: 1,
        model: { provider: "p", model: "m1" },
        triggerAccountId: "acc-1",
      },
    });
    const runs = buildTrajectory(events);
    expect(runs.map((r) => r.skillFork)).toEqual([
      {
        invokedSeq: s1,
        skill: { name: "review", plugin: "acme", arguments: "src" },
        subagent: {
          subagentId: "child-1",
          childRunId: "child-run-1",
          agentType: "acme:code-reviewer",
          status: "completed",
        },
        report: 'Report from the sub-agent that ran the skill "review":\n\nok',
      },
      {
        invokedSeq: s2,
        skill: { name: "audit", plugin: "acme", arguments: "src" },
        report: "not started",
      },
      undefined,
    ]);
    // the dispatch is not a tool call of any step
    expect(runs[0]?.steps).toEqual([]);
  });
});

it("a loop confirmation creates no synthetic tool step in a trajectory", () => {
  const { events, e } = log();
  e(0, "r1", {
    type: "run_started",
    payload: { agentVersion: 1, model: { provider: "p", model: "m1" }, triggerAccountId: "a" },
  });
  e(5, "r1", {
    type: "question_asked",
    payload: {
      step: 4,
      callId: "loop-4",
      questionId: "q",
      form: { title: "?", fields: [] },
      expiresAt: iso(100),
      loopConfirmation: true,
    },
  });
  expect(pricedTrajectory(events, PRICE_M1)[0]?.steps).toEqual([]);
});
