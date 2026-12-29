import type { ModelUsage } from "@capybara-hq/plugin-sdk";
import type { ConversationEvent, EventPayload } from "../conversations/events.js";
import {
  addUsageCost,
  emptyUsageCost,
  snapshotCost,
  type UsageCost,
} from "../models/price-snapshot.js";

/** Build run, step and tool details from the recorded events, including snapshot cost. */
/** 一次模型请求（一条 `model_call` 事件）。 */
export interface TrajectoryModelCall {
  seq: number;
  step: number;
  attempt: number;
  provider: string;
  model: string;
  fallback: boolean;
  startedAt: string;
  /** 该步 `usage` 时间 − `model_call` 时间；失败 / 进行中为 null。 */
  latencyMs: number | null;
  /** 该步写了 usage 且本次是最后一次尝试 → ok；运行未结束且该步还没有回复 → pending；其余为 failed。 */
  outcome: "ok" | "failed" | "pending";
  usage: ModelUsage | null;
  /** Cost from this call’s recorded usage. Null if the call has no usage. */
  cost: UsageCost | null;
  request: EventPayload<"model_call">["request"];
}

/** A plugin policy hook's denial (`hook_denied`): cause and sanitized reason (raw errors: audit log). */
export interface TrajectoryHookDenial {
  plugin: string;
  reason: string;
  cause: "deny" | "hook_error" | "timeout" | "release_queue_full";
}

/** 一次工具调用（模型回复里的一个 `tool_call` 块）。 */
export interface TrajectoryToolCall {
  callId: string;
  step: number;
  toolKey: string;
  /** 取自该步 `assistant_message` 里的 `tool_call` 块。 */
  input: unknown;
  /** 最后一次 `tool_call_started`（输入请求之后会再次执行）；从未开始执行（如审批被拒）为 null。 */
  startedAt: string | null;
  /** `tool_result` − 最后一次 `tool_call_started`；不含等待审批 / 用户输入的时间。 */
  durationMs: number | null;
  result: { content: string; isError: boolean; outputId?: string } | null;
  /**
   * The command review's decision on the call (auto mode spec §5.4; display only): the recorded
   * `tool_result.review`, never re-derived.
   */
  review?: EventPayload<"tool_result">["review"];
  /** 最近一次审批（定义变了会重新审批）。 */
  approval: {
    approvalId: string;
    requestedAt: string;
    decision: "approved" | "denied" | "expired" | "cancelled" | "skipped" | "superseded" | null;
    scope?: "once" | "session" | "always";
    byAccountId: string | null;
    decidedAt: string | null;
  } | null;
  /** 最近一次输入请求（`AskUserQuestion`、插件 `input_required`、MCP elicitation）。 */
  question: {
    questionId: string;
    askedAt: string;
    outcome: "answered" | "skipped" | "expired" | "cancelled" | "woken" | null;
    byAccountId: string | null;
    /** A skipped question: the seq of the user message that skipped it. */
    skippedBySeq?: number;
  } | null;
  /** A `tool.preExecute` policy hook denied the call (it never started). */
  hookDenied?: TrajectoryHookDenial;
  /**
   * The network hosts the command was refused (`network_blocked`, display only; network
   * ask-to-allow spec §6.5). A network ask about them is the call's `approval`.
   */
  networkBlocked?: EventPayload<"network_blocked">["hosts"];
  /**
   * An `Agent` call that dispatched (or resumed) a sub-agent (phase C, spec §15.4): the child
   * conversation (`subagentId`, whose trajectory the viewer links to), the run it started and that
   * run's end (`running` until its `subagent_finished`).
   */
  subagent?: {
    subagentId: string;
    childRunId: string;
    agentType: string;
    resumed: boolean;
    status: EventPayload<"subagent_finished">["status"] | "running";
  };
}

export interface TrajectoryStep {
  step: number;
  /**
   * A `model.request` policy hook denied the step's request (attempt number included). The denied
   * attempt has no `model_call` (it was never sent), so the denial sits on the step, next to
   * `modelCalls`.
   */
  modelHookDenied?: TrajectoryHookDenial & { attempt?: number };
  modelCalls: TrajectoryModelCall[];
  toolCalls: TrajectoryToolCall[];
  /** 该步模型回复里的文本块（不含 thinking）按顺序拼接；还没有回复时为空串。 */
  text: string;
  stopReason: string | null;
}

/**
 * A run triggered by a person's fork invocation (phase D spec §6.3): the skill as typed, the
 * sub-agent it dispatched (`callId` `skill-<seq>`, no tool call; absent when none ran) and the
 * report logged for the parent (`skill_fork_result`, null until written).
 */
export interface TrajectorySkillFork {
  invokedSeq: number;
  skill: { name: string; plugin?: string; arguments: string };
  subagent?: {
    subagentId: string;
    childRunId: string;
    agentType: string;
    status: EventPayload<"subagent_finished">["status"] | "running";
  };
  report: string | null;
}

export interface TrajectoryRun {
  runId: string;
  agentVersion: number;
  triggerAccountId: string;
  startedAt: string;
  endedAt: string | null;
  /** `detail`：结束原因（finished / aborted 的 `reason`）或失败码（`error.code`）。 */
  end: { kind: "finished" | "failed" | "aborted"; detail: string } | null;
  /** Phase D: the run's fork invocation (its trigger), when it has one. */
  skillFork?: TrajectorySkillFork;
  steps: TrajectoryStep[];
  totals: {
    /**
     * Usage of the step calls plus the non-step calls (`usage` with a `purpose`: a compaction,
     * title or `web_fetch` call). A compact run has only the latter, so its totals are the sum of
     * its (possibly chunked) compaction calls, and it has no steps.
     */
    usage: ModelUsage;
    /** Recorded cost by currency, including auxiliary usage. */
    cost: UsageCost;
    modelCalls: number;
    toolCalls: number;
    /** `endedAt − startedAt`（含等待审批 / 输入的时间）；运行未结束为 null。 */
    durationMs: number | null;
  };
}

type Ev<T extends ConversationEvent["type"]> = Extract<ConversationEvent, { type: T }>;

const iso = (d: Date): string => d.toISOString();

const denialOf = (e: Ev<"hook_denied">): TrajectoryHookDenial => ({
  plugin: e.payload.plugin,
  reason: e.payload.reason,
  cause: e.payload.cause,
});
const ms = (from: Date, to: Date): number => to.getTime() - from.getTime();

const zeroUsage = (): ModelUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

/** Stored events can predate today's usage validation. */
function storedCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.sign(value) * Math.round(Math.abs(value));
}

const usageOf = (p: EventPayload<"usage">): ModelUsage => ({
  inputTokens: storedCount(p.inputTokens),
  outputTokens: storedCount(p.outputTokens),
  cacheReadTokens: storedCount(p.cacheReadTokens),
  cacheWriteTokens: storedCount(p.cacheWriteTokens),
  ...(p.outputImages !== undefined && { outputImages: storedCount(p.outputImages) }),
  ...(p.cacheWriteByTtl !== undefined && { cacheWriteByTtl: p.cacheWriteByTtl }),
});

function sumUsage(total: ModelUsage, usage: ModelUsage): void {
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
  total.cacheReadTokens += usage.cacheReadTokens;
  total.cacheWriteTokens += usage.cacheWriteTokens;
  if (usage.outputImages !== undefined) {
    total.outputImages = (total.outputImages ?? 0) + usage.outputImages;
  }
}

/** 一次运行的事件，按 seq 升序。 */
interface RunEvents {
  started: Ev<"run_started">;
  events: ConversationEvent[];
}

/**
 * 由会话事件推出各次运行的轨迹，按 `run_started` 的 seq 排序。没有 `run_started` 的运行（排队时就被中止 /
 * 判为孤儿，从未开始）不出现；没有 `runId` 的事件（用户消息等）不属于任何运行。
 */
export function buildTrajectory(events: readonly ConversationEvent[]): TrajectoryRun[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const byRun = new Map<string, ConversationEvent[]>();
  for (const e of sorted) {
    if (e.runId === null) continue;
    let list = byRun.get(e.runId);
    if (!list) {
      list = [];
      byRun.set(e.runId, list);
    }
    list.push(e);
  }
  const runs: RunEvents[] = [];
  for (const list of byRun.values()) {
    const started = list.find((e): e is Ev<"run_started"> => e.type === "run_started");
    if (started) runs.push({ started, events: list });
  }
  runs.sort((a, b) => a.started.seq - b.started.seq);
  // fork invocations (phase D) by seq: the message itself belongs to no run
  const forks = new Map<number, ForkInvocation>();
  for (const e of sorted) {
    if (e.type === "user_message" && e.payload.skill?.mode === "fork") {
      forks.set(e.seq, e.payload.skill);
    }
  }
  return runs.map((r) => buildRun(r, forks));
}

type ForkInvocation = NonNullable<EventPayload<"user_message">["skill"]>;

/** The run's fork span (phase D): from its fork dispatch or its fork report. */
function skillForkOf(
  events: readonly ConversationEvent[],
  forks: ReadonlyMap<number, ForkInvocation>,
): TrajectorySkillFork | undefined {
  const dispatch = events.find(
    (e): e is Ev<"subagent_dispatched"> =>
      e.type === "subagent_dispatched" && e.payload.invokedSeq !== undefined,
  );
  const report = events.find((e): e is Ev<"skill_fork_result"> => e.type === "skill_fork_result");
  const seq = dispatch?.payload.invokedSeq ?? report?.payload.invokedSeq;
  const skill = seq === undefined ? undefined : forks.get(seq);
  if (seq === undefined || skill === undefined) return undefined;
  const d = dispatch?.payload;
  const end =
    d === undefined
      ? undefined
      : events.find(
          (e): e is Ev<"subagent_finished"> =>
            e.type === "subagent_finished" && e.payload.childRunId === d.childRunId,
        );
  return {
    invokedSeq: seq,
    skill: {
      name: skill.name,
      ...(skill.plugin !== undefined && { plugin: skill.plugin }),
      arguments: skill.arguments,
    },
    ...(d !== undefined && {
      subagent: {
        subagentId: d.subagentId,
        childRunId: d.childRunId,
        agentType: d.agentType,
        status: end?.payload.status ?? "running",
      },
    }),
    report: report?.payload.text ?? null,
  };
}

function runEndOf(
  endEvent: Ev<"run_finished" | "run_failed" | "run_aborted"> | undefined,
): TrajectoryRun["end"] {
  if (endEvent === undefined) return null;
  if (endEvent.type === "run_finished") {
    return { kind: "finished", detail: endEvent.payload.reason };
  }
  if (endEvent.type === "run_failed") {
    return { kind: "failed", detail: endEvent.payload.error.code };
  }
  // Include the specific stop reason when an eval replay is aborted
  // (capped / too_many_errors / claim_lost / cancelled / shutdown)
  return { kind: "aborted", detail: endEvent.payload.detail ?? endEvent.payload.reason };
}

function modelCallOutcome(
  ok: boolean,
  last: boolean,
  msg: Ev<"assistant_message"> | undefined,
  end: TrajectoryRun["end"],
): "ok" | "pending" | "failed" {
  if (ok) return "ok";
  if (last && msg === undefined && end === null) return "pending";
  return "failed";
}

function indexRunEvents(events: ConversationEvent[]) {
  const modelCalls = new Map<number, Ev<"model_call">[]>();
  const assistants = new Map<number, Ev<"assistant_message">[]>();
  const usages = new Map<number, Ev<"usage">[]>();
  const compactions: Ev<"usage">[] = [];
  const toolStarts = new Map<string, Ev<"tool_call_started">>(); // callId -> latest
  const toolResults = new Map<string, Ev<"tool_result">>();
  const approvals = new Map<string, Ev<"approval_requested">>(); // callId -> latest
  const decisions = new Map<string, Ev<"approval_decided">>(); // approvalId -> decision
  const questions = new Map<string, Ev<"question_asked">>(); // callId -> latest
  const answers = new Map<string, Ev<"question_answered">>(); // questionId -> answer
  const toolDenials = new Map<string, Ev<"hook_denied">>(); // callId -> denial
  const networkBlocks = new Map<string, Ev<"network_blocked">>(); // callId -> refused hosts
  const modelDenials = new Map<number, Ev<"hook_denied">>(); // step -> denial
  const dispatches = new Map<string, Ev<"subagent_dispatched">>(); // callId -> dispatch
  const childEnds = new Map<string, Ev<"subagent_finished">>(); // childRunId -> end
  /** Call ids seen in each step (in first-seen order), as a fallback for calls missing from assistant_message. */
  const stepCalls = new Map<number, string[]>();
  const steps = new Set<number>();
  const noteCall = (step: number, callId: string) => {
    steps.add(step);
    const list = stepCalls.get(step) ?? [];
    if (!list.includes(callId)) list.push(callId);
    stepCalls.set(step, list);
  };

  for (const e of events) {
    switch (e.type) {
      case "model_call": {
        steps.add(e.payload.step);
        const list = modelCalls.get(e.payload.step) ?? [];
        list.push(e);
        modelCalls.set(e.payload.step, list);
        break;
      }
      case "assistant_message":
        steps.add(e.payload.step);
        assistants.set(e.payload.step, [...(assistants.get(e.payload.step) ?? []), e]);
        break;
      case "usage":
        // a compaction, title, web_fetch or review call's usage is not a step call's: counted in the
        // totals only (I-1). A compact run's chunked calls land here too (step 0, no model step), so
        // no step is paired with them.
        if (e.payload.purpose !== undefined) {
          compactions.push(e);
          break;
        }
        steps.add(e.payload.step);
        usages.set(e.payload.step, [...(usages.get(e.payload.step) ?? []), e]);
        break;
      case "tool_call_started":
        noteCall(e.payload.step, e.payload.callId);
        toolStarts.set(e.payload.callId, e);
        break;
      case "tool_result":
        noteCall(e.payload.step, e.payload.callId);
        if (!toolResults.has(e.payload.callId)) toolResults.set(e.payload.callId, e);
        break;
      case "approval_requested":
        noteCall(e.payload.step, e.payload.callId);
        approvals.set(e.payload.callId, e);
        break;
      case "approval_decided":
        decisions.set(e.payload.approvalId, e);
        break;
      case "question_asked":
        if (e.payload.loopConfirmation) break;
        noteCall(e.payload.step, e.payload.callId);
        questions.set(e.payload.callId, e);
        break;
      case "question_answered":
        answers.set(e.payload.questionId, e);
        break;
      case "subagent_dispatched":
        dispatches.set(e.payload.callId, e);
        break;
      case "subagent_finished":
        childEnds.set(e.payload.childRunId, e);
        break;
      case "network_blocked":
        noteCall(e.payload.step, e.payload.callId);
        networkBlocks.set(e.payload.callId, e);
        break;
      case "hook_denied":
        if (e.payload.callId !== undefined) {
          noteCall(e.payload.step, e.payload.callId);
          toolDenials.set(e.payload.callId, e);
        } else {
          steps.add(e.payload.step);
          modelDenials.set(e.payload.step, e);
        }
        break;
      default:
        break;
    }
  }

  return {
    modelCalls,
    assistants,
    usages,
    compactions,
    toolStarts,
    toolResults,
    approvals,
    decisions,
    questions,
    answers,
    toolDenials,
    networkBlocks,
    modelDenials,
    dispatches,
    childEnds,
    stepCalls,
    steps,
  };
}

function buildRun(
  { started, events }: RunEvents,
  forks: ReadonlyMap<number, ForkInvocation>,
): TrajectoryRun {
  const runId = started.runId ?? "";
  const endEvent = events.find(
    (e): e is Ev<"run_finished" | "run_failed" | "run_aborted"> =>
      e.type === "run_finished" || e.type === "run_failed" || e.type === "run_aborted",
  );
  const end = runEndOf(endEvent);
  const {
    modelCalls,
    assistants,
    usages,
    compactions,
    toolStarts,
    toolResults,
    approvals,
    decisions,
    questions,
    answers,
    toolDenials,
    networkBlocks,
    modelDenials,
    dispatches,
    childEnds,
    stepCalls,
    steps,
  } = indexRunEvents(events);

  const totals: TrajectoryRun["totals"] = {
    usage: zeroUsage(),
    cost: emptyUsageCost(),
    modelCalls: 0,
    toolCalls: 0,
    durationMs: endEvent === undefined ? null : ms(started.createdAt, endEvent.createdAt),
  };

  const out: TrajectoryStep[] = [...steps]
    .sort((a, b) => a - b)
    .map((step) => {
      const calls = modelCalls.get(step) ?? [];
      // Pair replies and usage with the first entry after the last model_call of this step
      // (earlier entries belong to previous attempts if the step was retried)
      const after = calls.at(-1)?.seq ?? Number.NEGATIVE_INFINITY;
      const msg = assistants.get(step)?.find((x) => x.seq > after);
      const u = usages.get(step)?.find((x) => x.seq > after);
      const modelOut = calls.map((c, i): TrajectoryModelCall => {
        const last = i === calls.length - 1;
        const ok = last && u !== undefined;
        const callUsage = ok ? usageOf(u.payload) : null;
        const cost = callUsage === null ? null : snapshotCost(u?.payload.priceSnapshot, callUsage);
        return {
          seq: c.seq,
          step,
          attempt: c.payload.attempt,
          provider: c.payload.provider,
          model: c.payload.model,
          fallback: c.payload.fallback,
          startedAt: iso(c.createdAt),
          latencyMs: ok ? ms(c.createdAt, u.createdAt) : null,
          outcome: modelCallOutcome(ok, last, msg, end),
          usage: callUsage,
          cost,
          request: c.payload.request,
        };
      });

      // 工具调用：以模型回复里的 tool_call 块为准（带 input），其后补上日志里出现但不在块里的调用
      const blocks = (msg?.payload.content ?? []).flatMap((b) =>
        b.type === "tool_call" ? [b] : [],
      );
      const ids = blocks.map((b) => b.id);
      for (const id of stepCalls.get(step) ?? []) if (!ids.includes(id)) ids.push(id);
      const toolOut = ids.map((callId): TrajectoryToolCall => {
        const block = blocks.find((b) => b.id === callId);
        const startedEv = toolStarts.get(callId);
        const res = toolResults.get(callId);
        const ap = approvals.get(callId);
        const dec = ap === undefined ? undefined : decisions.get(ap.payload.approvalId);
        const q = questions.get(callId);
        const ans = q === undefined ? undefined : answers.get(q.payload.questionId);
        const denied = toolDenials.get(callId);
        const dispatch = dispatches.get(callId)?.payload;
        const blocked = networkBlocks.get(callId)?.payload.hosts;
        return {
          ...(denied !== undefined && { hookDenied: denialOf(denied) }),
          ...(blocked !== undefined && { networkBlocked: blocked }),
          ...(dispatch !== undefined && {
            subagent: {
              subagentId: dispatch.subagentId,
              childRunId: dispatch.childRunId,
              agentType: dispatch.agentType,
              resumed: dispatch.resumed,
              status: childEnds.get(dispatch.childRunId)?.payload.status ?? "running",
            },
          }),
          callId,
          step,
          toolKey:
            startedEv?.payload.toolKey ??
            res?.payload.toolKey ??
            ap?.payload.toolKey ??
            block?.name ??
            "",
          input: block?.input ?? null,
          startedAt: startedEv === undefined ? null : iso(startedEv.createdAt),
          durationMs:
            startedEv !== undefined && res !== undefined
              ? ms(startedEv.createdAt, res.createdAt)
              : null,
          result:
            res === undefined
              ? null
              : {
                  content: res.payload.content,
                  isError: res.payload.isError,
                  ...(res.payload.outputId !== undefined && { outputId: res.payload.outputId }),
                },
          ...(res?.payload.review !== undefined && { review: res.payload.review }),
          approval:
            ap === undefined
              ? null
              : {
                  approvalId: ap.payload.approvalId,
                  requestedAt: iso(ap.createdAt),
                  decision: dec?.payload.decision ?? null,
                  ...(dec?.payload.scope !== undefined && { scope: dec.payload.scope }),
                  byAccountId: dec?.payload.byAccountId ?? null,
                  decidedAt: dec === undefined ? null : iso(dec.createdAt),
                },
          question:
            q === undefined
              ? null
              : {
                  questionId: q.payload.questionId,
                  askedAt: iso(q.createdAt),
                  outcome: ans?.payload.outcome ?? null,
                  byAccountId: ans?.payload.byAccountId ?? null,
                  ...(ans?.payload.skippedBySeq !== undefined && {
                    skippedBySeq: ans.payload.skippedBySeq,
                  }),
                },
        };
      });

      for (const c of modelOut) {
        totals.modelCalls++;
        if (c.usage === null) continue;
        sumUsage(totals.usage, c.usage);
        if (c.cost !== null) addUsageCost(totals.cost, c.cost);
      }
      totals.toolCalls += toolOut.length;

      const modelDenied = modelDenials.get(step);
      return {
        step,
        ...(modelDenied !== undefined && {
          modelHookDenied: {
            ...denialOf(modelDenied),
            ...(modelDenied.payload.attempt !== undefined && {
              attempt: modelDenied.payload.attempt,
            }),
          },
        }),
        modelCalls: modelOut,
        toolCalls: toolOut,
        text: (msg?.payload.content ?? [])
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join(""),
        stopReason: msg?.payload.stopReason ?? null,
      };
    });

  for (const c of compactions) {
    const u = usageOf(c.payload);
    sumUsage(totals.usage, u);
    addUsageCost(totals.cost, snapshotCost(c.payload.priceSnapshot, u));
  }

  const skillFork = skillForkOf(events, forks);
  return {
    runId,
    agentVersion: started.payload.agentVersion,
    triggerAccountId: started.payload.triggerAccountId,
    startedAt: iso(started.createdAt),
    endedAt: endEvent === undefined ? null : iso(endEvent.createdAt),
    end,
    ...(skillFork !== undefined && { skillFork }),
    steps: out,
    totals,
  };
}
