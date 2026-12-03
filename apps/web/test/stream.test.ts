import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../src/lib/conversations";
import { DRAFT_RETRY_MS, DRAFT_SLOW_RETRY_MS } from "../src/lib/live-drafts";
import { type DraftTool, fetchRunDrafts, type RunDraftSnapshot } from "../src/lib/run-drafts";
import {
  type ChatState,
  initialChatState,
  openConversationStream,
  reduceChat,
  type StreamDelta,
} from "../src/lib/stream";
import { buildTimeline, type TimelineEntry } from "../src/lib/timeline";

vi.mock("../src/lib/run-drafts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/run-drafts")>()),
  fetchRunDrafts: vi.fn(),
}));

/** The thread of a state (the timeline builder over its events and drafts). */
const chatItems = (s: ChatState): TimelineEntry[] =>
  buildTimeline(s.events, s.drafts, new Map(), "zh");

const CONV = "c1";
const RUN = "r1";

let createdAt = 0;
function ev(
  seq: number,
  type: ConversationEvent["type"],
  payload: unknown,
  runId: string | null = RUN,
): ConversationEvent {
  createdAt += 1;
  return {
    conversationId: CONV,
    seq,
    type,
    payload,
    runId,
    createdAt: new Date(createdAt).toISOString(),
  } as ConversationEvent;
}

const user = (seq: number, text: string) =>
  ev(seq, "user_message", { content: [{ type: "text", text }], authorAccountId: "a1" }, null);
const started = (seq: number, runId = RUN) =>
  ev(
    seq,
    "run_started",
    { agentVersion: 1, model: { provider: "p", model: "m" }, triggerAccountId: "a1" },
    runId,
  );
const assistant = (seq: number, step: number, text: string, stopReason = "end_turn", runId = RUN) =>
  ev(seq, "assistant_message", { step, content: [{ type: "text", text }], stopReason }, runId);
const thought = (seq: number, step: number, text: string, runId = RUN) =>
  ev(
    seq,
    "assistant_message",
    { step, content: [{ type: "thinking", text }], stopReason: "end_turn" },
    runId,
  );
const finished = (seq: number, runId = RUN) =>
  ev(seq, "run_finished", { reason: "completed", consumedUpToSeq: seq - 1 }, runId);
const aborted = (seq: number, runId = RUN) =>
  ev(seq, "run_aborted", { byAccountId: "a1", reason: "user" }, runId);

const delta = (text: string, step = 0, runId = RUN): StreamDelta => ({
  runId,
  step,
  delta: "text",
  text,
});

function apply(state: ChatState, ...inputs: (ConversationEvent[] | StreamDelta)[]): ChatState {
  let s = state;
  for (const input of inputs) {
    s = reduceChat(
      s,
      Array.isArray(input) ? { kind: "events", events: input } : { kind: "delta", delta: input },
    );
  }
  return s;
}

const texts = (s: ChatState) => chatItems(s).map((i) => `${i.kind}:${"text" in i ? i.text : ""}`);

describe("reduceChat", () => {
  it("事件按 seq 合入：乱序到达也按 seq 排列", () => {
    const s = apply(initialChatState, [assistant(3, 0, "hi")], [user(1, "hello"), started(2)]);
    expect(s.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(s.lastSeq).toBe(3);
    expect(texts(s)).toEqual(["user:hello", "prose:hi"]);
  });

  it("重复事件被忽略（同 seq 第二次到达不重复显示）", () => {
    const s = apply(
      initialChatState,
      [user(1, "hello")],
      [user(1, "hello"), started(2)],
      [started(2)],
    );
    expect(s.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(texts(s)).toEqual(["user:hello"]);
  });

  it("delta 累积成当前步骤的流式草稿", () => {
    const s = apply(initialChatState, [user(1, "q"), started(2)], delta("hel"), delta("lo"));
    const items = chatItems(s);
    expect(items.at(-1)).toMatchObject({ kind: "prose", text: "hello", streaming: true });
  });

  it("thinking 增量单独累积", () => {
    const s = apply(initialChatState, [started(1)], {
      runId: RUN,
      step: 0,
      delta: "thinking",
      text: "hmm",
    });
    expect(chatItems(s).at(-1)).toMatchObject({ kind: "thinking", text: "hmm", live: true });
  });

  it("step_reset 清空该步草稿", () => {
    const s = apply(initialChatState, [started(1)], delta("partial"), {
      runId: RUN,
      step: 0,
      delta: "step_reset",
    });
    expect(chatItems(s).filter((i) => i.kind === "prose")).toEqual([]);
    const after = apply(s, delta("fresh"));
    expect(chatItems(after).at(-1)).toMatchObject({ text: "fresh", streaming: true });
  });

  it("对应 step 的 assistant_message 替换草稿", () => {
    const s = apply(initialChatState, [started(1)], delta("draft tex"), [
      assistant(2, 0, "final text"),
    ]);
    const items = chatItems(s);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "prose", text: "final text", streaming: false });
  });

  it("只替换同一 step 的草稿：下一步的草稿保留", () => {
    const s = apply(initialChatState, [started(1)], delta("a", 0), delta("b", 1), [
      assistant(2, 0, "A"),
    ]);
    expect(texts(s)).toEqual(["prose:A", "prose:b"]);
  });

  it("已定稿的 (runId, step) 之后到达的 delta 被忽略（回放期间排队的增量）", () => {
    const s = apply(initialChatState, [started(1), assistant(2, 0, "final")], delta("late"));
    expect(texts(s)).toEqual(["prose:final"]);
    // 不同 run 的同一 step 不受影响
    const other = apply(s, [started(3, "r2")], delta("new", 0, "r2"));
    expect(texts(other)).toEqual(["prose:final", "prose:new"]);
  });

  it("运行已到终态后到达的 delta 被忽略，终态时丢弃该运行的草稿", () => {
    const s = apply(initialChatState, [started(1)], delta("x"), [aborted(2)]);
    expect(chatItems(s).filter((i) => i.kind === "prose")).toEqual([]);
    expect(texts(apply(s, delta("y")))).toEqual(["run:"]);
  });

  it("run_started 之后、终态之前为运行中", () => {
    let s = apply(initialChatState, [user(1, "q")]);
    expect(s.running).toBe(false);
    s = apply(s, [started(2)]);
    expect(s.running).toBe(true);
    s = apply(s, [assistant(3, 0, "a")]);
    expect(s.running).toBe(true);
    s = apply(s, [finished(4)]);
    expect(s.running).toBe(false);
  });

  it("等人处理（审批 / 输入请求）时为 waiting、不算运行中，也不是终态；处理后回到运行中", () => {
    let s = apply(initialChatState, [started(1), assistant(2, 0, "")]);
    s = apply(s, [
      ev(3, "approval_requested", {
        step: 0,
        callId: "c1",
        approvalId: "a1",
        toolKey: "mcp__x__y",
        expiresAt: "2026-10-19T00:00:00.000Z",
      }),
    ]);
    expect(s).toMatchObject({ running: false, waiting: true });
    expect(s.closedRuns).toEqual({});
    s = apply(s, [
      ev(4, "approval_decided", {
        approvalId: "a1",
        callId: "c1",
        decision: "approved",
        byAccountId: "u1",
      }),
    ]);
    expect(s).toMatchObject({ running: true, waiting: false });
    s = apply(s, [
      ev(5, "question_asked", {
        step: 1,
        callId: "c2",
        questionId: "q1",
        form: { title: "t", fields: [] },
        expiresAt: "2026-10-19T00:00:00.000Z",
      }),
    ]);
    expect(s).toMatchObject({ running: false, waiting: true });
    s = apply(s, [finished(6)]);
    expect(s).toMatchObject({ running: false, waiting: false });
  });

  it("overlapping waits: the run waits until every open approval / question is answered (as runStats counts)", () => {
    const ask = (seq: number, approvalId: string) =>
      ev(seq, "approval_requested", {
        step: 0,
        callId: `c-${approvalId}`,
        approvalId,
        toolKey: "mcp__x__y",
        expiresAt: "2026-10-19T00:00:00.000Z",
      });
    const decide = (seq: number, approvalId: string) =>
      ev(seq, "approval_decided", {
        approvalId,
        callId: `c-${approvalId}`,
        decision: "approved",
        byAccountId: "u1",
      });
    let s = apply(initialChatState, [started(1), ask(2, "a1"), ask(3, "a2")]);
    expect(s).toMatchObject({ running: false, waiting: true });
    // one of two decided: still waiting for the other
    s = apply(s, [decide(4, "a1")]);
    expect(s).toMatchObject({ running: false, waiting: true });
    // a decision for a wait that is not open changes nothing
    s = apply(s, [decide(5, "a1")]);
    expect(s).toMatchObject({ running: false, waiting: true });
    s = apply(s, [decide(6, "a2")]);
    expect(s).toMatchObject({ running: true, waiting: false });
  });

  it("乱序：终态先于 run_started 到达仍判定为未运行", () => {
    const s = apply(initialChatState, [finished(3)], [started(2)]);
    expect(s.running).toBe(false);
  });

  it("an aborted run is a stopped run row, run_failed a failed one", () => {
    const s = apply(initialChatState, [
      started(1),
      assistant(2, 0, "part", "aborted"),
      aborted(3),
      started(4, "r2"),
      ev(5, "run_failed", { error: { code: "model.failed", message: "x" } }, "r2"),
    ]);
    const items = chatItems(s);
    expect(items[0]).toMatchObject({ kind: "prose", text: "part" });
    expect(items[1]).toMatchObject({ kind: "run", status: "stopped" });
    expect(items[2]).toMatchObject({ kind: "run", status: "failed", code: "model.failed" });
  });

  it("a pinned-skill failure (storage.unavailable) keeps the kernel's message", () => {
    const s = apply(initialChatState, [
      started(1, "r4"),
      ev(
        2,
        "run_failed",
        { error: { code: "storage.unavailable", message: 'Pinned skill "notes" cannot be read' } },
        "r4",
      ),
    ]);
    expect(chatItems(s).at(-1)).toMatchObject({
      status: "failed",
      code: "storage.unavailable",
      message: 'Pinned skill "notes" cannot be read',
    });
  });

  it("run.hook_denied names the plugin from the run's model.request hook_denied", () => {
    const s = apply(initialChatState, [
      started(1, "r3"),
      ev(
        2,
        "hook_denied",
        { mount: "model.request", plugin: "guard", reason: "nope", cause: "deny", step: 1 },
        "r3",
      ),
      ev(3, "run_failed", { error: { code: "run.hook_denied", message: "x" } }, "r3"),
    ]);
    expect(chatItems(s).at(-1)).toMatchObject({
      status: "failed",
      hook: { plugin: "guard", reason: "nope" },
    });
  });

  it("thinking carries the model that produced it: the step's model_call, else run_started's", () => {
    const call = (seq: number, step: number, provider: string, model: string) =>
      ev(seq, "model_call", {
        step,
        provider,
        model,
        request: { absorbedUpToSeq: seq, tools: [] },
      });
    const s = apply(
      initialChatState,
      [started(1), call(2, 0, "p", "m"), thought(3, 0, "a"), call(4, 1, "fb", "x")],
      { runId: RUN, step: 1, delta: "thinking", text: "draft" },
      [started(5, "r2"), thought(6, 0, "no call", "r2")],
    );
    expect(chatItems(s).map((i) => (i.kind === "thinking" ? i.model : null))).toEqual([
      { provider: "p", model: "m" },
      { provider: "p", model: "m" },
      { provider: "fb", model: "x" },
    ]);
  });

  it("工具项按 (runId, callId) 对应：不同运行复用同一个 callId 时结果与状态不串", () => {
    const call = (seq: number, runId: string, input: unknown) =>
      ev(
        seq,
        "assistant_message",
        {
          step: 0,
          content: [{ type: "tool_call", id: "call_1", name: "mcp__docs__search", input }],
          stopReason: "tool_use",
        },
        runId,
      );
    const s = apply(initialChatState, [
      started(1),
      call(2, RUN, { q: "first" }),
      aborted(3),
      started(4, "r2"),
      call(5, "r2", { q: "second" }),
      ev(
        6,
        "tool_call_started",
        { step: 0, callId: "call_1", toolKey: "mcp__docs__search", specHash: "h" },
        "r2",
      ),
      ev(
        7,
        "approval_requested",
        {
          step: 0,
          callId: "call_1",
          approvalId: "ap1",
          toolKey: "mcp__docs__search",
          expiresAt: "x",
        },
        "r2",
      ),
    ]);
    const tools = chatItems(s).flatMap((i) => (i.kind === "tools" ? i.rows : []));
    expect(tools.map((t) => [t.input, t.row.status])).toEqual([
      [{ q: "first" }, "cancelled"],
      [{ q: "second" }, "running"],
    ]);
    const approval = chatItems(s).find((i) => i.kind === "approval");
    expect(approval).toMatchObject({ item: { input: { q: "second" } } });
  });

  it("没有变化时返回同一个 state 引用", () => {
    const s = apply(initialChatState, [user(1, "q")]);
    expect(reduceChat(s, { kind: "events", events: [user(1, "q")] })).toBe(s);
  });
});

/** 极简 EventSource 桩：记录 URL，可手动派发帧。 */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly listeners = new Map<string, ((e: Event) => void)[]>();
  readyState = 0;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, data?: unknown) {
    const e =
      data === undefined ? new Event(type) : new MessageEvent(type, { data: JSON.stringify(data) });
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
}

describe("openConversationStream", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeEventSource.instances = [];
  });

  it("订阅 stream 端点并把 event / delta 帧交给回调；返回的函数关闭连接", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onEvent = vi.fn();
    const onDelta = vi.fn();
    const close = openConversationStream("o1", "c1", 7, { onEvent, onDelta });
    const es = FakeEventSource.instances[0];
    expect(es?.url).toBe("/api/v1/orgs/o1/conversations/c1/stream?after=7");
    es?.emit("event", user(8, "x"));
    es?.emit("delta", { ...delta("hi"), offset: 0 });
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ seq: 8 }));
    // the channel's first delta (offset 0) starts it over: handed on as a replacing draft
    expect(onDelta).toHaveBeenCalledWith({
      runId: RUN,
      step: 0,
      delta: "draft",
      text: "hi",
      replace: true,
    });
    close();
    expect(es?.closed).toBe(true);
  });

  it("服务端 error 帧：关闭连接（不再重连）并带错误码回调", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onError = vi.fn();
    openConversationStream("o1", "c1", 0, { onEvent: vi.fn(), onDelta: vi.fn(), onError });
    const es = FakeEventSource.instances[0];
    es?.emit("error", { code: "auth.session_revoked" });
    expect(es?.closed).toBe(true);
    expect(onError).toHaveBeenCalledWith({ code: "auth.session_revoked" });
  });

  it("连接建立（open）时回调 onOpen", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onOpen = vi.fn();
    openConversationStream("o1", "c1", 0, { onEvent: vi.fn(), onDelta: vi.fn(), onOpen });
    FakeEventSource.instances[0]?.emit("open");
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("`event: compaction` 交给 onCompaction；别的会话（子智能体）的帧被丢弃", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onCompaction = vi.fn();
    openConversationStream("o1", "c1", 0, { onEvent: vi.fn(), onDelta: vi.fn(), onCompaction });
    const es = FakeEventSource.instances[0] as FakeEventSource;
    const own = {
      runId: "r1",
      conversationId: "c1",
      phase: "summarizing",
      step: 1,
      chunk: 1,
      chunks: 3,
      chars: 40,
      startedAt: 1000,
    };
    es.emit("compaction", own);
    expect(onCompaction).toHaveBeenCalledWith(own);
    // a child's frame says the child conversation: the root stream drops it
    es.emit("compaction", { ...own, conversationId: "child", runId: "r2" });
    expect(onCompaction).toHaveBeenCalledTimes(1);
  });

  it("连接错误且浏览器已放弃重连（CLOSED）：回调不带错误码；仍在重连时不回调", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onError = vi.fn();
    openConversationStream("o1", "c1", 0, { onEvent: vi.fn(), onDelta: vi.fn(), onError });
    const es = FakeEventSource.instances[0] as FakeEventSource;
    es.readyState = 0; // CONNECTING：浏览器自动重连中
    es.emit("error");
    expect(onError).not.toHaveBeenCalled();
    es.readyState = 2;
    es.emit("error");
    expect(onError).toHaveBeenCalledWith({});
  });
});

describe("reduceChat: live drafts", () => {
  const at = (
    text: string,
    offset: number,
    channel: "text" | "thinking" = "text",
  ): StreamDelta => ({
    runId: RUN,
    step: 0,
    delta: channel,
    text,
    offset,
  });
  const draft = (text: string, thinking = "", replace = true): StreamDelta => ({
    runId: RUN,
    step: 0,
    delta: "draft",
    text,
    thinking,
    replace,
  });

  it("a replacing draft sets the step's draft; deltas then add only what it does not hold", () => {
    const s = apply(
      initialChatState,
      [started(1)],
      delta("stale"),
      draft("Hello wor", "hmm"),
      at("world", 6),
      at("!", 11),
    );
    expect(s.drafts).toEqual([
      { runId: RUN, step: 0, text: "Hello world!", thinking: "hmm", tools: [] },
    ]);
  });

  it("a repeated delta changes nothing (same state)", () => {
    const s = apply(initialChatState, [started(1)], at("abc", 0));
    expect(reduceChat(s, { kind: "delta", delta: at("abc", 0) })).toBe(s);
    expect(reduceChat(s, { kind: "delta", delta: at("b", 1) })).toBe(s);
  });

  it("text and thinking offsets are per channel", () => {
    const s = apply(
      initialChatState,
      [started(1)],
      draft("abc", "xy"),
      at("z", 2, "thinking"),
      at("y", 1, "thinking"),
      at("d", 3),
    );
    expect(s.drafts[0]).toMatchObject({ text: "abcd", thinking: "xyz" });
  });

  it("reload at the step's end: a draft of a step the log finalized is ignored", () => {
    const s = apply(
      initialChatState,
      [user(1, "q"), started(2), assistant(3, 0, "final")],
      draft("fin"),
    );
    expect(s.drafts).toEqual([]);
    expect(texts(s)).toEqual(["user:q", "prose:final"]);
  });

  it("the assistant_message replaces a draft (never both)", () => {
    const s = apply(initialChatState, [started(1)], draft("fin"), [assistant(2, 0, "final")]);
    expect(texts(s)).toEqual(["prose:final"]);
  });

  it("a resync keeps a channel it is a prefix of, and replaces one it is not", () => {
    const resync = (text: string, thinking: string): StreamDelta => ({
      runId: RUN,
      step: 0,
      delta: "draft",
      text,
      thinking,
      resync: true,
    });
    const s = apply(initialChatState, [started(1)], draft("Hello world", "deep"));
    expect(apply(s, resync("Hello wor", "de")).drafts[0]).toMatchObject({
      text: "Hello world",
      thinking: "deep",
    });
    expect(apply(s, resync("Hi", "de")).drafts[0]).toMatchObject({ text: "Hi", thinking: "deep" });
    expect(apply(s, resync("Hello world!", "deep")).drafts[0]?.text).toBe("Hello world!");
    expect(apply(initialChatState, [started(1)], resync("abc", "")).drafts[0]?.text).toBe("abc");
  });

  it("an empty replacing draft leaves no draft", () => {
    const s = apply(initialChatState, [started(1)], at("abc", 0), draft(""));
    expect(s.drafts).toEqual([]);
  });

  it("a merging draft never shrinks a channel; a channel left out is kept", () => {
    const s = apply(
      initialChatState,
      [started(1)],
      draft("Hello wor", "deep"),
      draft("Hel", "", false),
    );
    expect(s.drafts[0]).toMatchObject({ text: "Hello wor", thinking: "deep" });
    const longer = apply(s, draft("Hello world", "de", false));
    expect(longer.drafts[0]).toMatchObject({ text: "Hello world", thinking: "deep" });
    const one = apply(longer, {
      runId: RUN,
      step: 0,
      delta: "draft",
      thinking: "new",
      replace: true,
    });
    expect(one.drafts[0]).toMatchObject({ text: "Hello world", thinking: "new" });
  });
});

describe("openConversationStream: live drafts", () => {
  const read = vi.mocked(fetchRunDrafts);
  let es: FakeEventSource;
  let out: StreamDelta[];
  let close: () => void;

  /** What the page would show: the handed-on updates over the log so far. */
  const shown = (events: ConversationEvent[] = [started(1)]) =>
    out.reduce(
      (s, d) => reduceChat(s, { kind: "delta", delta: d }),
      apply(initialChatState, events),
    );
  const at = (text: string, offset: number, channel: "text" | "thinking" = "text", step = 0) => ({
    runId: RUN,
    step,
    delta: channel,
    text,
    offset,
  });
  const frame = (text: string, thinking = "", step = 0) => ({ runId: RUN, step, text, thinking });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource);
    read.mockReset();
    out = [];
    close = openConversationStream("o1", "c1", 1, {
      onEvent: vi.fn(),
      onDelta: (d) => out.push(d),
    });
    es = FakeEventSource.instances[0] as FakeEventSource;
    es.emit("open");
  });
  afterEach(() => {
    close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    FakeEventSource.instances = [];
  });

  it("a snapshot then deltas: the exact text, overlaps trimmed, repeats dropped", () => {
    es.emit("draft", frame("Hello wor", "think"));
    es.emit("delta", at("Hello", 0));
    es.emit("delta", at("world", 6));
    es.emit("delta", at("world", 6));
    es.emit("delta", at("!", 11));
    es.emit("delta", at("ing", 5, "thinking"));
    expect(out).toEqual([
      {
        runId: RUN,
        step: 0,
        delta: "draft",
        text: "Hello wor",
        thinking: "think",
        tools: [],
        resync: true,
      },
      { runId: RUN, step: 0, delta: "text", text: "ld", offset: 9 },
      { runId: RUN, step: 0, delta: "text", text: "!", offset: 11 },
      { runId: RUN, step: 0, delta: "thinking", text: "ing", offset: 5 },
    ]);
    expect(shown().drafts).toEqual([
      { runId: RUN, step: 0, text: "Hello world!", thinking: "thinking", tools: [] },
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  it("a step's first delta on a connection replaces what an earlier connection left", () => {
    es.emit("delta", at("new", 0));
    expect(out).toEqual([{ runId: RUN, step: 0, delta: "draft", text: "new", replace: true }]);
    es.emit("delta", at(" text", 3));
    const before = reduceChat(apply(initialChatState, [started(1)]), {
      kind: "delta",
      delta: { runId: RUN, step: 0, delta: "text", text: "old execution" },
    });
    const s = out.reduce((st, d) => reduceChat(st, { kind: "delta", delta: d }), before);
    expect(s.drafts[0]?.text).toBe("new text");
  });

  it("a gap reads the draft again; a short read is retried until it covers the held deltas", async () => {
    read
      .mockResolvedValueOnce([{ step: 0, text: "abc", thinking: "", tools: [] }])
      .mockResolvedValueOnce([{ step: 0, text: "abcde", thinking: "", tools: [] }]);
    es.emit("draft", frame("ab"));
    es.emit("delta", at("fg", 5));
    es.emit("delta", at("h", 7));
    es.emit("delta", at("ef", 4));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith("o1", "c1", RUN);
    // still short: what follows on is shown, nothing past the gap
    expect(shown().drafts[0]?.text).toBe("abc");
    await vi.advanceTimersByTimeAsync(DRAFT_RETRY_MS[1] ?? 0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(shown().drafts[0]?.text).toBe("abcdefgh");
    es.emit("delta", at("i", 8));
    expect(out.at(-1)).toEqual({ runId: RUN, step: 0, delta: "text", text: "i", offset: 8 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(shown().drafts[0]?.text).toBe("abcdefghi");
  });

  it("a delta past the start of an unknown step reads the draft first", async () => {
    read.mockResolvedValueOnce([{ step: 0, text: "Hel", thinking: "t", tools: [] }]);
    es.emit("delta", at("lo", 3));
    expect(out).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown().drafts).toEqual([
      { runId: RUN, step: 0, text: "Hello", thinking: "t", tools: [] },
    ]);
  });

  it("the step finalized while a gap waits: no more reads, a late draft is ignored", async () => {
    read.mockResolvedValue([]);
    es.emit("draft", frame("ab"));
    es.emit("delta", at("zz", 9));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    es.emit("event", assistant(2, 0, "ab...zz"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(1);
    const n = out.length;
    es.emit("draft", frame("ab...z"));
    es.emit("delta", at("q", 0));
    expect(out).toHaveLength(n);
    expect(texts(shown([started(1), assistant(2, 0, "ab...zz")]))).toEqual(["prose:ab...zz"]);
  });

  it("text and thinking offsets are independent: no cross-channel gap or repeat", () => {
    es.emit("draft", frame("abc", "x"));
    es.emit("delta", at("y", 1, "thinking"));
    es.emit("delta", at("d", 3));
    es.emit("delta", at("x", 0, "thinking"));
    es.emit("delta", at("z", 2, "thinking"));
    expect(read).not.toHaveBeenCalled();
    expect(shown().drafts[0]).toMatchObject({ text: "abcd", thinking: "xyz" });
  });

  it("after the quick reads, a slow read every few seconds recovers while the step streams", async () => {
    read.mockResolvedValue([{ step: 0, text: "ab", thinking: "", tools: [] }]);
    es.emit("draft", frame("ab"));
    es.emit("delta", at("zz", 9));
    const quick = DRAFT_RETRY_MS.reduce((a, b) => a + b, 0);
    await vi.advanceTimersByTimeAsync(quick + 100);
    expect(read).toHaveBeenCalledTimes(DRAFT_RETRY_MS.length);
    es.emit("delta", at("zzz", 11));
    await vi.advanceTimersByTimeAsync(DRAFT_SLOW_RETRY_MS - 200);
    expect(read).toHaveBeenCalledTimes(DRAFT_RETRY_MS.length);
    expect(shown().drafts[0]?.text).toBe("ab");
    read.mockResolvedValue([{ step: 0, text: "abcdefghi", thinking: "", tools: [] }]);
    await vi.advanceTimersByTimeAsync(200);
    expect(read).toHaveBeenCalledTimes(DRAFT_RETRY_MS.length + 1);
    expect(shown().drafts[0]?.text).toBe("abcdefghizzzzz");
    await vi.advanceTimersByTimeAsync(DRAFT_SLOW_RETRY_MS * 3);
    expect(read).toHaveBeenCalledTimes(DRAFT_RETRY_MS.length + 1);
  });

  it("the slow reads stop when the run ends", async () => {
    read.mockResolvedValue([]);
    es.emit("draft", frame("ab"));
    es.emit("delta", at("zz", 9));
    await vi.advanceTimersByTimeAsync(DRAFT_RETRY_MS.reduce((a, b) => a + b, 0) + 100);
    es.emit("event", aborted(2));
    const n = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(DRAFT_SLOW_RETRY_MS * 3);
    expect(read).toHaveBeenCalledTimes(n);
  });

  it("a gap in one channel holds only that channel: the other's deltas go on", async () => {
    let answer: (v: RunDraftSnapshot[]) => void = () => {};
    read.mockReturnValueOnce(new Promise((r) => (answer = r)));
    es.emit("draft", frame("ab", "x"));
    es.emit("delta", at("zz", 5));
    es.emit("delta", at("y", 1, "thinking"));
    es.emit("delta", at("q", 7));
    es.emit("delta", at("z", 2, "thinking"));
    await vi.advanceTimersByTimeAsync(0);
    expect(shown().drafts[0]).toMatchObject({ text: "ab", thinking: "xyz" });
    answer([{ step: 0, text: "abcde", thinking: "xy", tools: [] }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown().drafts[0]).toMatchObject({ text: "abcdezzq", thinking: "xyz" });
  });

  it("a reconnect whose draft read fails or comes back empty keeps the draft shown", async () => {
    es.emit("draft", frame("Hello wor", "hmm"));
    // the browser reconnects; this time the server sends no `event: draft`
    es.emit("open");
    read.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([]);
    es.emit("delta", at("ld", 9));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(DRAFT_RETRY_MS[1] ?? 0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(shown().drafts).toEqual([
      { runId: RUN, step: 0, text: "Hello wor", thinking: "hmm", tools: [] },
    ]);
    read.mockResolvedValueOnce([{ step: 0, text: "Hello wor", thinking: "hmm", tools: [] }]);
    await vi.advanceTimersByTimeAsync(DRAFT_RETRY_MS[2] ?? 0);
    expect(shown().drafts).toEqual([
      { runId: RUN, step: 0, text: "Hello world", thinking: "hmm", tools: [] },
    ]);
  });

  it("a reconnect's frame that lags the screen keeps the longer text; another one replaces", () => {
    es.emit("draft", frame("Hello wor", "hmm"));
    es.emit("delta", at("ld", 9));
    es.emit("delta", at("mmm", 3, "thinking"));
    // the browser reconnects within the page: the store is up to 200 ms behind the screen
    es.emit("open");
    es.emit("draft", frame("Hello wor", "hmm"));
    expect(shown().drafts).toEqual([
      { runId: RUN, step: 0, text: "Hello world", thinking: "hmmmmm", tools: [] },
    ]);
    es.emit("delta", at("ld", 9));
    expect(shown().drafts[0]?.text).toBe("Hello world");
    // not a prefix (a new attempt of the step): it replaces that channel, the other stays longer
    es.emit("open");
    es.emit("draft", frame("Bonjour", "hmm"));
    expect(shown().drafts).toEqual([
      { runId: RUN, step: 0, text: "Bonjour", thinking: "hmmmmm", tools: [] },
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  it("a channel starting at offset 0 on a reconnect replaces that channel only", () => {
    es.emit("draft", frame("answer so far", "old thought"));
    es.emit("open");
    es.emit("delta", at("new", 0, "thinking"));
    expect(out.at(-1)).toEqual({
      runId: RUN,
      step: 0,
      delta: "draft",
      thinking: "new",
      replace: true,
    });
    expect(shown().drafts[0]).toMatchObject({ text: "answer so far", thinking: "new" });
    expect(read).not.toHaveBeenCalled();
  });

  it("step_reset drops the step; its next delta starts over from offset 0", () => {
    es.emit("draft", frame("first try"));
    es.emit("delta", { runId: RUN, step: 0, delta: "step_reset" });
    es.emit("delta", at("again", 0));
    expect(shown().drafts[0]?.text).toBe("again");
    expect(read).not.toHaveBeenCalled();
  });

  it("a read answered after the run ended changes nothing", async () => {
    let answer: (v: RunDraftSnapshot[]) => void = () => {};
    read.mockReturnValueOnce(new Promise((r) => (answer = r)));
    es.emit("draft", frame("ab"));
    es.emit("delta", at("zz", 9));
    await vi.advanceTimersByTimeAsync(0);
    es.emit("event", finished(2));
    const n = out.length;
    answer([{ step: 0, text: "abcdefghi", thinking: "", tools: [] }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(out).toHaveLength(n);
  });
});

describe("reduceChat: tool drafts", () => {
  const CALL = "call_a";
  const tool = (
    delta: "tool_start" | "tool_input" | "tool_base" | "tool_base_verdict",
    extra: Partial<StreamDelta> = {},
  ) => ({ runId: RUN, step: 0, delta, callId: CALL, ...extra }) as StreamDelta;
  const start = (callId = CALL, name = "Write") => tool("tool_start", { callId, name });
  const input = (text: string, offset: number, callId = CALL) =>
    tool("tool_input", { callId, text, offset });

  it("tool deltas build a draft tool", () => {
    const s = apply(
      initialChatState,
      [started(1)],
      start(),
      input('{"file_path":"/a",', 0),
      input('"content":"x', 18),
    );
    expect(s.drafts).toEqual([
      {
        runId: RUN,
        step: 0,
        text: "",
        thinking: "",
        tools: [{ id: CALL, name: "Write", input: '{"file_path":"/a","content":"x' }],
      },
    ]);
  });

  it("interleaved calls stay apart", () => {
    const s = apply(
      initialChatState,
      [started(1)],
      start("a", "Write"),
      start("b", "Edit"),
      input("{1", 0, "a"),
      input("{2", 0, "b"),
      input("}", 2, "a"),
      input("}", 2, "b"),
    );
    expect(s.drafts[0]?.tools).toEqual([
      { id: "a", name: "Write", input: "{1}" },
      { id: "b", name: "Edit", input: "{2}" },
    ]);
  });

  it("a repeated or overlapping tool_input adds only what is new", () => {
    const s = apply(initialChatState, [started(1)], start(), input("abc", 0));
    expect(reduceChat(s, { kind: "delta", delta: input("bc", 1) })).toBe(s);
    expect(apply(s, input("cde", 2)).drafts[0]?.tools[0]?.input).toBe("abcde");
  });

  it("draft frame then deltas do not duplicate", () => {
    const s = apply(
      initialChatState,
      [started(1)],
      {
        runId: RUN,
        step: 0,
        delta: "draft",
        resync: true,
        tools: [{ id: CALL, name: "Write", input: "abcd" }],
      },
      input("cd", 2),
      input("ef", 4),
    );
    expect(s.drafts[0]?.tools).toEqual([{ id: CALL, name: "Write", input: "abcdef" }]);
    // a draft frame that lags the screen keeps the longer input
    const lag = apply(s, {
      runId: RUN,
      step: 0,
      delta: "draft",
      resync: true,
      tools: [{ id: CALL, name: "Write", input: "abc" }],
    });
    expect(lag.drafts[0]?.tools[0]?.input).toBe("abcdef");
  });

  it("a resync drops the calls it does not list (a step reset while disconnected)", () => {
    const frame = (tools: DraftTool[], text = ""): StreamDelta => ({
      runId: RUN,
      step: 0,
      delta: "draft",
      resync: true,
      text,
      thinking: "",
      tools,
    });
    // the old attempt's calls, shown before the disconnect
    const s = apply(
      initialChatState,
      [started(1)],
      start("old1"),
      input("{1", 0, "old1"),
      start("old2", "Edit"),
      input("{2", 0, "old2"),
    );
    // the frame at the reopen holds the new attempt only
    const next = apply(s, frame([{ id: "new1", name: "Bash", input: "{n" }]));
    expect(next.drafts[0]?.tools).toEqual([{ id: "new1", name: "Bash", input: "{n" }]);
    // a frame of text alone drops every call
    const textOnly = apply(s, frame([], "Retrying"));
    expect(textOnly.drafts[0]).toMatchObject({ text: "Retrying", tools: [] });
    // a plain draft read (no resync) keeps a call it does not list
    const read = apply(s, {
      runId: RUN,
      step: 0,
      delta: "draft",
      tools: [{ id: "old1", name: "Write", input: "{1" }],
    });
    expect(read.drafts[0]?.tools.map((t) => t.id)).toEqual(["old1", "old2"]);
  });

  it("finalized step ignores late tool deltas", () => {
    const s = apply(
      initialChatState,
      [started(1), assistant(2, 0, "final")],
      start(),
      input("x", 0),
    );
    expect(s.drafts).toEqual([]);
    const closed = apply(initialChatState, [started(1), aborted(2)], start());
    expect(closed.drafts).toEqual([]);
  });

  it("tool_base sets the base once", () => {
    const base = (text: string, sha256: string) => tool("tool_base", { text, sha256 });
    const s = apply(
      initialChatState,
      [started(1)],
      start(),
      base("old", "h1"),
      base("newer", "h2"),
    );
    expect(s.drafts[0]?.tools[0]?.base).toEqual({ text: "old", sha256: "h1" });
    expect(reduceChat(s, { kind: "delta", delta: base("x", "h3") })).toBe(s);
  });

  describe("a guessed base (Write content-first)", () => {
    const guess = tool("tool_base", { text: "old", sha256: "h1", guess: { path: "/w/a.ts" } });
    const verdict = (confirmed: boolean) => tool("tool_base_verdict", { confirmed });
    const guessed = { text: "old", sha256: "h1", guess: { path: "/w/a.ts" } };

    it("keeps the guess, then its verdict once: confirmed", () => {
      const s = apply(initialChatState, [started(1)], start(), guess);
      expect(s.drafts[0]?.tools[0]?.base).toEqual(guessed);
      const c = apply(s, verdict(true));
      expect(c.drafts[0]?.tools[0]?.base).toEqual({ ...guessed, verdict: "confirmed" });
      // a second verdict changes nothing
      expect(reduceChat(c, { kind: "delta", delta: verdict(false) })).toBe(c);
      // an exact base after a confirmation is ignored
      const exact = tool("tool_base", { text: "new", sha256: "h2" });
      expect(reduceChat(c, { kind: "delta", delta: exact })).toBe(c);
    });

    it("rejected: marked, then the exact base read after it replaces it", () => {
      const r = apply(initialChatState, [started(1)], start(), guess, verdict(false));
      expect(r.drafts[0]?.tools[0]?.base).toEqual({ ...guessed, verdict: "rejected" });
      const exact = apply(r, tool("tool_base", { text: "real", sha256: "h2" }));
      expect(exact.drafts[0]?.tools[0]?.base).toEqual({ text: "real", sha256: "h2" });
      // the exact base stays: another base is ignored
      const again = tool("tool_base", { text: "x", sha256: "h3" });
      expect(reduceChat(exact, { kind: "delta", delta: again })).toBe(exact);
    });

    it("a stale draft does not resurrect a rejected guess", () => {
      const r = apply(initialChatState, [started(1)], start(), guess, verdict(false));
      const stale = apply(r, {
        runId: RUN,
        step: 0,
        delta: "draft",
        resync: true,
        tools: [{ id: CALL, name: "Write", input: "", base: guessed }],
      });
      expect(stale.drafts[0]?.tools[0]?.base).toEqual({ ...guessed, verdict: "rejected" });
    });

    it("a draft carries the verdict to a viewer that missed it", () => {
      const s = apply(initialChatState, [started(1)], start(), guess);
      const read = apply(s, {
        runId: RUN,
        step: 0,
        delta: "draft",
        tools: [{ id: CALL, name: "Write", input: "", base: { ...guessed, verdict: "confirmed" } }],
      });
      expect(read.drafts[0]?.tools[0]?.base?.verdict).toBe("confirmed");
      // and the exact base after a rejection it missed
      const exact = apply(s, {
        runId: RUN,
        step: 0,
        delta: "draft",
        resync: true,
        tools: [{ id: CALL, name: "Write", input: "", base: { text: "real", sha256: "h2" } }],
      });
      expect(exact.drafts[0]?.tools[0]?.base).toEqual({ text: "real", sha256: "h2" });
    });

    it("a verdict without a base, or for an exact base, is dropped", () => {
      const s = apply(initialChatState, [started(1)], start());
      expect(reduceChat(s, { kind: "delta", delta: verdict(true) })).toBe(s);
      // no draft at all: nothing is created
      const none = apply(initialChatState, [started(1)], verdict(true));
      expect(none.drafts).toEqual([]);
      const exact = apply(s, tool("tool_base", { text: "o", sha256: "h" }));
      expect(reduceChat(exact, { kind: "delta", delta: verdict(false) })).toBe(exact);
    });
  });

  it("step_reset drops the tools with the step", () => {
    const s = apply(initialChatState, [started(1)], start(), input("a", 0), {
      runId: RUN,
      step: 0,
      delta: "step_reset",
    });
    expect(s.drafts).toEqual([]);
  });

  it("a draft with tools alone makes a draft; a draft read keeps a base it already has", () => {
    const s = apply(
      initialChatState,
      [started(1)],
      start(),
      tool("tool_base", { text: "o", sha256: "h" }),
      {
        runId: RUN,
        step: 0,
        delta: "draft",
        tools: [{ id: CALL, name: "Write", input: "ab", inputTruncated: true }],
      },
    );
    expect(s.drafts[0]?.tools).toEqual([
      {
        id: CALL,
        name: "Write",
        input: "ab",
        inputTruncated: true,
        base: { text: "o", sha256: "h" },
      },
    ]);
  });
});

describe("openConversationStream: tool drafts", () => {
  const read = vi.mocked(fetchRunDrafts);
  let es: FakeEventSource;
  let out: StreamDelta[];
  let close: () => void;
  const shown = () =>
    out.reduce(
      (s, d) => reduceChat(s, { kind: "delta", delta: d }),
      apply(initialChatState, [started(1)]),
    );
  const tin = (text: string, offset: number, callId = "a"): StreamDelta => ({
    runId: RUN,
    step: 0,
    delta: "tool_input",
    callId,
    text,
    offset,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource);
    read.mockReset();
    out = [];
    close = openConversationStream("o1", "c1", 1, {
      onEvent: vi.fn(),
      onDelta: (d) => out.push(d),
    });
    es = FakeEventSource.instances[0] as FakeEventSource;
    es.emit("open");
  });
  afterEach(() => {
    close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    FakeEventSource.instances = [];
  });

  it("an event: draft frame carries the tools; deltas then add only what is new", () => {
    es.emit("draft", {
      runId: RUN,
      step: 0,
      text: "",
      thinking: "",
      tools: [
        { id: "a", name: "Write", input: "abcd", base: { text: "old", sha256: "h" } },
        { junk: 1 },
      ],
    });
    es.emit("delta", tin("cd", 2));
    es.emit("delta", tin("ef", 4));
    expect(shown().drafts[0]?.tools).toEqual([
      { id: "a", name: "Write", input: "abcdef", base: { text: "old", sha256: "h" } },
    ]);
  });

  it("a tool_input past the held offset asks for the draft", async () => {
    read.mockResolvedValueOnce([
      { step: 0, text: "", thinking: "", tools: [{ id: "a", name: "Write", input: "abc" }] },
    ]);
    es.emit("delta", { runId: RUN, step: 0, delta: "tool_start", callId: "a", name: "Write" });
    es.emit("delta", tin("ab", 0));
    es.emit("delta", tin("ef", 4));
    expect(shown().drafts[0]?.tools[0]?.input).toBe("ab");
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledWith("o1", "c1", RUN);
    // the read covers "abc", then the held "ef" at 4 is still past a gap at 3: retried
    expect(shown().drafts[0]?.tools[0]?.input).toBe("abc");
    read.mockResolvedValueOnce([
      { step: 0, text: "", thinking: "", tools: [{ id: "a", name: "Write", input: "abcd" }] },
    ]);
    await vi.advanceTimersByTimeAsync(DRAFT_RETRY_MS[1] ?? 0);
    expect(shown().drafts[0]?.tools[0]?.input).toBe("abcdef");
  });

  it("a gap in one call leaves the other call going", () => {
    read.mockResolvedValue([]);
    es.emit("delta", tin("xy", 0, "a"));
    es.emit("delta", tin("zz", 9, "a"));
    es.emit("delta", tin("pq", 0, "b"));
    es.emit("delta", tin("r", 2, "b"));
    const tools = shown().drafts[0]?.tools;
    expect(tools?.find((t) => t.id === "a")?.input).toBe("xy");
    expect(tools?.find((t) => t.id === "b")?.input).toBe("pqr");
  });

  it("a read brings a base the stream missed; tool_base passes once", async () => {
    read.mockResolvedValueOnce([
      {
        step: 0,
        text: "",
        thinking: "",
        tools: [{ id: "a", name: "Write", input: "abc", base: { text: "old", sha256: "h" } }],
      },
    ]);
    es.emit("delta", tin("ab", 0));
    es.emit("delta", tin("zz", 7));
    await vi.advanceTimersByTimeAsync(0);
    expect(shown().drafts[0]?.tools[0]?.base).toEqual({ text: "old", sha256: "h" });
    const base = {
      runId: RUN,
      step: 0,
      delta: "tool_base",
      callId: "b",
      text: "t",
      sha256: "s",
    } as const;
    es.emit("delta", base);
    es.emit("delta", { ...base, text: "other" });
    expect(out.filter((d) => d.delta === "tool_base")).toHaveLength(1);
  });

  it("a guessed base and its verdict pass through; a lagging frame keeps the rejection", () => {
    const guess = {
      runId: RUN,
      step: 0,
      delta: "tool_base",
      callId: "a",
      text: "old",
      sha256: "h",
      guess: { path: "/w/a.ts" },
    } as const;
    es.emit("delta", tin("ab", 0));
    es.emit("delta", guess);
    es.emit("delta", {
      runId: RUN,
      step: 0,
      delta: "tool_base_verdict",
      callId: "a",
      confirmed: false,
    });
    expect(shown().drafts[0]?.tools[0]?.base).toEqual({
      text: "old",
      sha256: "h",
      guess: { path: "/w/a.ts" },
      verdict: "rejected",
    });
    // the same guess again (a repeat) is not handed on
    es.emit("delta", guess);
    expect(out.filter((d) => d.delta === "tool_base")).toHaveLength(1);
    // a reconnect's frame that lags (the guess without its verdict) keeps the rejection
    es.emit("draft", {
      runId: RUN,
      step: 0,
      text: "",
      thinking: "",
      tools: [
        {
          id: "a",
          name: "Write",
          input: "ab",
          base: { text: "old", sha256: "h", guess: { path: "/w/a.ts" } },
        },
      ],
    });
    expect(shown().drafts[0]?.tools[0]?.base?.verdict).toBe("rejected");
    // the exact base read after the rejection replaces it, and is handed on
    es.emit("delta", {
      runId: RUN,
      step: 0,
      delta: "tool_base",
      callId: "a",
      text: "real",
      sha256: "r",
    });
    expect(shown().drafts[0]?.tools[0]?.base).toEqual({ text: "real", sha256: "r" });
  });

  it("a read brings a guess's verdict the stream missed", async () => {
    es.emit("delta", tin("ab", 0));
    es.emit("delta", {
      runId: RUN,
      step: 0,
      delta: "tool_base",
      callId: "a",
      text: "old",
      sha256: "h",
      guess: { path: "/w/a.ts" },
    });
    read.mockResolvedValueOnce([
      {
        step: 0,
        text: "",
        thinking: "",
        tools: [
          {
            id: "a",
            name: "Write",
            input: "abcdefg",
            base: { text: "old", sha256: "h", guess: { path: "/w/a.ts" }, verdict: "confirmed" },
          },
        ],
      },
    ]);
    es.emit("delta", tin("zz", 7));
    await vi.advanceTimersByTimeAsync(0);
    expect(shown().drafts[0]?.tools[0]?.base?.verdict).toBe("confirmed");
  });

  it("a step_reset clears the call's offsets: its input starts over at 0", () => {
    es.emit("delta", tin("first", 0));
    es.emit("delta", { runId: RUN, step: 0, delta: "step_reset" });
    es.emit("delta", tin("again", 0));
    expect(shown().drafts[0]?.tools).toEqual([{ id: "a", name: "", input: "again" }]);
    expect(read).not.toHaveBeenCalled();
  });

  it("a frame tool without a base keeps the base this connection knows", () => {
    es.emit("delta", {
      runId: RUN,
      step: 0,
      delta: "tool_base",
      callId: "a",
      text: "o",
      sha256: "h",
    });
    es.emit("draft", {
      runId: RUN,
      step: 0,
      text: "",
      thinking: "",
      tools: [{ id: "a", name: "Write", input: "ab" }],
    });
    expect(shown().drafts[0]?.tools[0]?.base).toEqual({ text: "o", sha256: "h" });
    es.emit("delta", tin("c", 2));
    expect(shown().drafts[0]?.tools[0]).toMatchObject({ input: "abc", base: { sha256: "h" } });
  });

  it("a truncated call holds no deltas and stops the reads", async () => {
    read.mockResolvedValue([
      {
        step: 0,
        text: "",
        thinking: "",
        tools: [{ id: "a", name: "Write", input: "ab", inputTruncated: true }],
      },
    ]);
    es.emit("delta", tin("ab", 0));
    es.emit("delta", tin("zz", 9));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DRAFT_SLOW_RETRY_MS * 3);
    expect(read).toHaveBeenCalledTimes(1);
    // later gaps of the truncated call are dropped, not held
    es.emit("delta", tin("yy", 20));
    await vi.advanceTimersByTimeAsync(DRAFT_SLOW_RETRY_MS * 3);
    expect(read).toHaveBeenCalledTimes(1);
    expect(shown().drafts[0]?.tools[0]).toMatchObject({ input: "ab", inputTruncated: true });
  });
});

describe("external conversations' live drafts (external_draft)", () => {
  const stored = (seq: number, messageId: string, text: string) =>
    ev(seq, "external_message", { messageId, role: "assistant", text }, null);

  it("an external_draft sets the draft of its messageId to the full text (the longer frame replaces)", () => {
    let s = reduceChat(initialChatState, {
      kind: "external_draft",
      messageId: "m1",
      text: "Hel",
    });
    expect(s.externalDrafts).toEqual({ m1: "Hel" });
    s = reduceChat(s, { kind: "external_draft", messageId: "m1", text: "Hello" });
    s = reduceChat(s, { kind: "external_draft", messageId: "m2", text: "other" });
    expect(s.externalDrafts).toEqual({ m1: "Hello", m2: "other" });
  });

  it("the stored external_message replaces its draft, and a late frame for it is ignored", () => {
    let s = reduceChat(initialChatState, { kind: "external_draft", messageId: "m1", text: "Hel" });
    s = reduceChat(s, { kind: "events", events: [stored(1, "m1", "Hello")] });
    expect(s.externalDrafts).toEqual({});
    s = reduceChat(s, { kind: "external_draft", messageId: "m1", text: "Hell" });
    expect(s.externalDrafts).toEqual({});
  });

  it("openConversationStream hands an `external_draft` frame to onExternalDraft", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onExternalDraft = vi.fn();
    openConversationStream("o1", "c1", 0, {
      onEvent: vi.fn(),
      onDelta: vi.fn(),
      onExternalDraft,
    });
    const es = FakeEventSource.instances.at(-1);
    es?.emit("external_draft", { messageId: "m1", text: "Hel" });
    es?.emit("external_draft", { text: "no id" });
    expect(onExternalDraft).toHaveBeenCalledTimes(1);
    expect(onExternalDraft).toHaveBeenCalledWith({ messageId: "m1", text: "Hel" });
  });

  it("a notification-only stream (eventsOnly) ignores external drafts", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onExternalDraft = vi.fn();
    openConversationStream(
      "o1",
      "c1",
      0,
      { onEvent: vi.fn(), onDelta: vi.fn(), onExternalDraft },
      { eventsOnly: true },
    );
    FakeEventSource.instances.at(-1)?.emit("external_draft", { messageId: "m1", text: "x" });
    expect(onExternalDraft).not.toHaveBeenCalled();
  });
});
