import type { StopReason } from "@capybara-hq/plugin-sdk";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import type { ToolPipeline } from "../tools/pipeline.js";
import type { KyselyCheckpointSaver } from "./checkpointer.js";
import { MAX_TRUNCATED_STEPS } from "./context/output-truncated.js";
import type { AgentLoop, LoopContext, LoopOutcome, WaitingFor } from "./loop.js";
import type { LoopFingerprint } from "./loop-detection.js";
import type { LoopGuard } from "./loop-guard.js";
import { MediaCache } from "./media-cache.js";
import {
  type ModelStepDeps,
  type ModelStepInput,
  type ModelStepResult,
  runFinalWrapUp,
  runModelStep,
} from "./model-call.js";
import { withExclusiveAdmission } from "./run-execution.js";
import { budgetRunOf, subagentBudgetUsedUp } from "./subagents/limits.js";
import type { SubagentStep } from "./subagents/progress.js";
import { isForkInvocation, type SkillForks } from "./subagents/skill-fork.js";

/** loop 的依赖：单步模型调用依赖 + 工具执行管线（tools 节点）。 */
export interface LoopDeps extends ModelStepDeps {
  loopGuard?: LoopGuard;
  toolPipeline: Pick<ToolPipeline, "runStep">;
  /**
   * After a sub-agent's tools node finished a step: publishes its progress on the parent's topic
   * (sub-agents spec §14.2, `publishSubagentProgress`). Never throws. Replays omit it.
   */
  subagentProgress?(s: SubagentStep): Promise<void>;
  /**
   * Phase D forked skills: in the run's first `prepare`, a fork invocation the run absorbed is
   * dispatched (live) or its recorded report appended (full-run replay), before any model call.
   * Without it a fork invocation is answered like any message.
   */
  skillForks?: SkillForks;
}

/** 测试钩子。 */
export interface LangGraphLoopHooks {
  /**
   * `model` / `wrapUp` 节点里 `runModelStep` / `runFinalWrapUp` 返回之后、节点返回之前调用：
   * 抛错即模拟「回复已写入日志、checkpoint 尚未保存」时进程崩溃。
   */
  afterModelStep?(runId: string, step: number, result: ModelStepResult): Promise<void>;
}

type EndKind = Exclude<LoopOutcome["kind"], "interrupted" | "suspended">;

/**
 * 图状态：只记录进度，消息每步从事件日志重建（runModelStep 自己读日志），checkpoint 很小。
 * - `step`：当前（最近一次进入的）步骤编号，prepare 节点 +1；
 * - `consumedUpToSeq`：已吸收的最大可吸收事件 seq（user_message / background_task_finished /
 *   subagent_delivery; a finish TaskOutput or TaskStop already reported is absorbed like any
 *   other, rendered short）；
 * - `lastStopReason`：最近一步模型调用的停止原因；
 * - `outcome`：图的结束方式（在决定结束的节点里写入，续跑已结束的图时直接读出，不依赖当前时间）。
 * - `budgetWrapUp`: set when a sub-agent's tree used its token budget after the run made a step: the
 *   run goes to the `wrapUp` node for one tool-less call that hands back what it found, then ends
 *   with `budget` (sub-agents spec §8.3). Null otherwise (the step limit routes there by `step`; a channel cannot share the
 *   node's name).
 *
 * 所有 channel 都是默认的 LastValue（不用实验性的 DeltaChannel，也没有子图）：
 * 每个 checkpoint 自带完整状态，`pruneToLatest` 之后仍能独立还原（R19）。
 */
const LoopState = Annotation.Root({
  step: Annotation<number>(),
  consumedUpToSeq: Annotation<number>(),
  lastStopReason: Annotation<StopReason | "aborted" | null>(),
  outcome: Annotation<EndKind | null>(),
  budgetWrapUp: Annotation<boolean | null>(),
  fingerprints: Annotation<LoopFingerprint[]>(),
  stoppedByInitiator: Annotation<boolean>(),
  truncatedSteps: Annotation<number | null>(),
});

type State = typeof LoopState.State;

const INITIAL: State = {
  step: 0,
  consumedUpToSeq: 0,
  lastStopReason: null,
  outcome: null,
  budgetWrapUp: null,
  fingerprints: [],
  stoppedByInitiator: false,
  truncatedSteps: null,
};

/**
 * prepare 节点在停机信号下抛出：本次 invoke 以它结束，checkpoint 停在 prepare 之前
 * （LangGraph 把出错的任务记为该 checkpoint 上的 pending error，`invoke(null)` 续跑时重新执行它）。
 *
 * 选它而不是 `interrupt()` / `GraphInterrupt`：`interrupt()` 是「等待人类输入」语义，续跑需要
 * `Command({ resume })`，且节点会从头重放；停机只是「换个进程从同一位置继续」，用普通异常即可，
 * 续跑时 prepare 正常重新执行，语义更直接。
 */
class LoopInterrupted extends Error {
  constructor() {
    super("agent loop interrupted at a step boundary");
    this.name = "LoopInterrupted";
  }
}

/**
 * tools 节点在某个调用需要等人处理（审批 / 输入请求）时抛出：与 {@link LoopInterrupted} 相同的机制——
 * 本次 invoke 以它结束，checkpoint 停在 tools 之前，处理后 `invoke(null)` 重新执行 tools 节点
 * （按 (runId, callId) 幂等：已有结果的调用跳过，读到审批 / 输入结果的调用继续）。
 *
 * 不用 `interrupt()`：续跑由另一个副本的新任务发起，读到的结果都在 PG（审批 / 输入请求表）里，
 * 不需要经 `Command({ resume })` 传值；用普通异常与停机共用一条已验证的续跑路径。
 */
class LoopSuspended extends Error {
  constructor(readonly waitingFor: WaitingFor) {
    super("agent loop suspended waiting for a human");
    this.name = "LoopSuspended";
  }
}

/**
 * 默认 AgentLoop：LangGraph 状态图，checkpoint 存在内核的 `KyselyCheckpointSaver`（thread_id = runId），
 * worker 崩溃后由其他副本从最近的 checkpoint 续跑（spec 4.4、Review Focus 1）。
 *
 * 图：`prepare → model →（tool_use）tools → prepare …`；prepare 发现步数超过上限 → `wrapUp` → 结束；
 * prepare finding the deadline passed → end; a sub-agent's run finding its tree's token budget used
 * up → `wrapUp` (one tool-less call that hands back its findings) → end, or end at once when the
 * run has made no step yet (nothing new to report);
 * 模型中止或正常结束 → 结束。`durability: "sync"`：每个节点的 checkpoint 在下一个节点开始前落库。
 *
 * 幂等：`runModelStep` / `runFinalWrapUp` 按 (runId, step) 幂等，续跑重新执行 model 节点时若回复已在日志里，
 * 直接复用（不再调用模型）；tools 节点按 (runId, callId) 幂等：已有结果的调用跳过，「有开始无结果」的
 * 调用记为结果未知、不再执行（spec 4.3）。
 *
 * 等人处理（Task 9）：tools 节点遇到需要审批 / 用户输入的调用时抛 {@link LoopSuspended}，run 返回 `suspended`；
 * worker 把运行置为 waiting、释放会话锁与配额，处理后新任务从同一 checkpoint 续跑 tools 节点。
 */
export class LangGraphLoop implements AgentLoop {
  constructor(
    private readonly saver: KyselyCheckpointSaver,
    private readonly stepDeps: LoopDeps,
    private readonly hooks: LangGraphLoopHooks = {},
  ) {}

  async run(ctx: LoopContext): Promise<LoopOutcome> {
    const graph = this.build(ctx);
    const config = {
      configurable: { thread_id: ctx.runId },
      // 每步最多 3 个超步（prepare、model、tools），再加 wrapUp 与余量。
      // no step limit: no recursion limit either (the loop ends when the model stops calling tools)
      recursionLimit:
        ctx.limits.maxSteps === undefined ? Number.MAX_SAFE_INTEGER : ctx.limits.maxSteps * 3 + 10,
      durability: "sync" as const,
    };
    const existing = await this.saver.getTuple({ configurable: { thread_id: ctx.runId } });
    let final: State;
    try {
      if (existing) {
        const snapshot = await graph.getState(config);
        // 续跑 model / wrapUp 节点：此前进程可能已流出半截内容，先让订阅方丢弃。
        if (snapshot.next.includes("model") || snapshot.next.includes("wrapUp")) {
          ctx.sink({ kind: "step_reset", runId: ctx.runId, step: (snapshot.values as State).step });
        }
        final = (await graph.invoke(null, config)) as State;
      } else {
        final = (await graph.invoke(INITIAL, config)) as State;
      }
    } catch (e) {
      if (e instanceof LoopInterrupted) return { kind: "interrupted" };
      if (e instanceof LoopSuspended) return { kind: "suspended", waitingFor: e.waitingFor };
      throw e;
    }
    const outcome = final.outcome ?? "completed";
    if (outcome === "aborted") {
      ctx.restoreConsumed?.(final.consumedUpToSeq);
      return final.stoppedByInitiator
        ? { kind: "aborted", byAccountId: ctx.triggerAccountId }
        : { kind: "aborted" };
    }
    return { kind: outcome, consumedUpToSeq: final.consumedUpToSeq };
  }

  private build(ctx: LoopContext) {
    // an absent limit is no limit (`runtime.maxSteps` / `runtime.maxRunSeconds` 0)
    const { maxSteps } = ctx.limits;
    const timedOut = () => {
      const deadline = ctx.limits.deadline;
      return deadline !== undefined && Date.now() >= deadline;
    };
    // 本次运行的附件字节缓存：各步共用，运行结束即丢弃（只是优化，见 MediaCache）
    const mediaCache = new MediaCache(this.stepDeps.config.get().attachments.requestMediaBytes);
    const input = (step: number, absorbedUpToSeq: number): ModelStepInput => ({
      orgId: ctx.orgId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      step,
      agent: ctx.agent,
      agentVersion: ctx.agentVersion,
      signal: ctx.signal,
      sink: ctx.sink,
      absorbedUpToSeq,
      ...(maxSteps !== undefined && { maxSteps }),
      ...(ctx.limits.deadline !== undefined && { deadline: ctx.limits.deadline }),
      mediaCache,
      agentId: ctx.agentId,
      accountId: ctx.triggerAccountId,
      source: ctx.source,
      ...(ctx.conversationKind !== undefined && { conversationKind: ctx.conversationKind }),
      ...(ctx.parent !== undefined && { parentRunId: ctx.parent.runId, parent: ctx.parent }),
      ...(ctx.subagent === true && { subagent: true }),
    });
    const deps = this.stepDeps;
    const hooks = this.hooks;

    const isBudgetUsedUp = async (): Promise<boolean> => {
      if (ctx.parent === undefined) return false;
      const budgetRunId = ctx.parent.budgetRunId ?? (await budgetRunOf(deps.db, ctx.parent.runId));
      return subagentBudgetUsedUp(deps.db, deps.config, ctx.orgId, budgetRunId);
    };

    const runLoopGuardStep = async (
      s: State,
    ): Promise<{ done: Partial<State> } | { fingerprints: LoopFingerprint[] }> => {
      if (!deps.loopGuard || ctx.conversationKind === "eval" || s.lastStopReason !== "tool_use") {
        return { fingerprints: [] };
      }
      ctx.restoreConsumed?.(s.consumedUpToSeq);
      if (ctx.signal.aborted) return { done: { outcome: "aborted" } };
      const check = await deps.loopGuard(ctx, s);
      if (check === "stop") return { done: { outcome: "aborted", stoppedByInitiator: true } };
      if (!Array.isArray(check)) throw new LoopSuspended(check);
      if (ctx.shutdown.aborted) throw new LoopInterrupted();
      if (timedOut()) return { done: { outcome: "max_duration" } };
      if (ctx.signal.aborted) return { done: { outcome: "aborted" } };
      // A billed auxiliary check can consume the remaining budget of a child tree.
      if (check.at(-1)?.checked && (await isBudgetUsedUp())) {
        return { done: { step: s.step + 1, budgetWrapUp: true } };
      }
      return { fingerprints: check };
    };

    const prepare = async (s: State): Promise<Partial<State>> => {
      if (ctx.shutdown.aborted) throw new LoopInterrupted();
      // Check deadline before absorbing (R33): a timed-out run must not consume messages it did
      // not reply to, or consumed_seq would skip past them without starting another turn.
      if (timedOut()) return { outcome: "max_duration" };
      // a sub-agent stops before its next request once its tree used its token budget (spec §8.3,
      // agent map §6: on the budget run; fresh read, in-flight requests of others may overshoot by
      // one each). A run that made a step hands back what it found in one final tool-less call
      // (one more over); a run stopped before its first step (a wake of a stopped tree) has
      // nothing new to report and ends at once.
      if (await isBudgetUsedUp()) {
        return s.step > 0 ? { step: s.step + 1, budgetWrapUp: true } : { outcome: "budget" };
      }
      const guard = await runLoopGuardStep(s);
      if ("done" in guard) return guard.done;
      let { fingerprints } = guard;
      let consumed = s.consumedUpToSeq;
      // the run's first prepare (also when it runs again after a suspend on its fork's sub-agent)
      const firstStep = s.step === 0;
      const absorbed = await ctx.pendingAbsorbable(consumed);
      for (const m of absorbed) consumed = Math.max(consumed, m.seq);
      // phase D: a run's own fork invocation is absorbed at step 1 (the run boundary,
      // `forkBoundary`, makes it the last message there); its sub-agent runs, and its report is
      // logged, before any model call. Found anywhere among the absorbed messages (the replay
      // feeds them by the original absorption, without the boundary). A sub-agent's task message
      // carries the record too, but a child never dispatches.
      const fork =
        firstStep && ctx.parent === undefined ? absorbed.find(isForkInvocation) : undefined;
      if (fork !== undefined && deps.skillForks) {
        const skillForks = deps.skillForks;
        // a dispatch, like a tool step: its writes are admitted exclusively (`RunExecution`)
        const r = await withExclusiveAdmission(() => skillForks.advance({ ctx, fork }));
        if (r.kind === "suspend") throw new LoopSuspended(r.waitingFor);
        if (r.kind === "aborted") {
          return { consumedUpToSeq: consumed, lastStopReason: "aborted", outcome: "aborted" };
        }
        if (r.kind === "end") return { consumedUpToSeq: consumed, outcome: "completed" };
      }
      if (absorbed.some(isHumanUserMessage)) fingerprints = [];
      return { step: s.step + 1, consumedUpToSeq: consumed, outcome: null, fingerprints };
    };

    const model = async (s: State): Promise<Partial<State>> => {
      const r = await runModelStep(deps, input(s.step, s.consumedUpToSeq));
      await hooks.afterModelStep?.(ctx.runId, s.step, r);
      // budget used up by a compaction call before the step's request: hand back in the wrap-up,
      // at this step (it logged no request)
      if (r.budget) return { budgetWrapUp: true };
      if (r.aborted) {
        return { lastStopReason: "aborted", outcome: timedOut() ? "max_duration" : "aborted" };
      }
      // cut off at the output token limit (issue #951): request building tells the model, and it
      // gets another step, up to MAX_TRUNCATED_STEPS in a row
      if (r.stopReason === "max_tokens") {
        const truncatedSteps = (s.truncatedSteps ?? 0) + 1;
        return {
          lastStopReason: r.stopReason,
          truncatedSteps,
          outcome: truncatedSteps >= MAX_TRUNCATED_STEPS ? "max_output" : null,
        };
      }
      return {
        lastStopReason: r.stopReason,
        truncatedSteps: null,
        outcome: r.stopReason === "tool_use" ? null : "completed",
      };
    };

    // 本步的全部工具调用都写下结果后才回到 prepare（不在「已记录调用、未记录结果」之间构建请求）。
    // 某个调用需要等人处理时抛 LoopSuspended（该调用之后的调用留到续跑时处理）。
    const tools = async (s: State): Promise<Partial<State>> => {
      // the tool step's writes are admitted exclusively, whatever they ask for (`RunExecution`):
      // tools take org-level locks after the conversation rows
      const r = await withExclusiveAdmission(() =>
        deps.toolPipeline.runStep({
          orgId: ctx.orgId,
          conversationId: ctx.conversationId,
          runId: ctx.runId,
          step: s.step,
          agentId: ctx.agentId,
          agentVersion: ctx.agentVersion,
          agent: ctx.agent,
          accountId: ctx.triggerAccountId,
          source: ctx.source,
          ownerAccountId: ctx.ownerAccountId,
          role: ctx.role,
          signal: ctx.signal,
          ...(ctx.limits.deadline !== undefined && { deadline: ctx.limits.deadline }),
          ...(ctx.conversationKind !== undefined && { conversationKind: ctx.conversationKind }),
          ...(ctx.parent !== undefined && { parent: ctx.parent }),
        }),
      );
      if (r.kind === "suspended") throw new LoopSuspended(r.waitingFor);
      if (ctx.parent !== undefined) {
        // fire and forget: an ephemeral message never delays the child's next step (a slow count
        // or a reconnecting Redis); each message carries absolute counts, so order does not
        // matter (batch 11 m2)
        void deps
          .subagentProgress?.({
            parentConversationId: ctx.parent.conversationId,
            conversationId: ctx.conversationId,
            runId: ctx.runId,
            step: s.step,
          })
          ?.catch(() => {});
      }
      return {};
    };

    const wrapUp = async (s: State): Promise<Partial<State>> => {
      const budget = s.budgetWrapUp === true;
      const r = await runFinalWrapUp(
        deps,
        input(s.step, s.consumedUpToSeq),
        budget ? "budget" : "max_steps",
      );
      await hooks.afterModelStep?.(ctx.runId, s.step, r);
      return {
        lastStopReason: r.aborted ? "aborted" : r.stopReason,
        outcome: wrapUpOutcome(r.aborted, timedOut(), budget || Boolean(r.budget)),
      };
    };

    return new StateGraph(LoopState)
      .addNode("prepare", prepare)
      .addNode("model", model)
      .addNode("tools", tools)
      .addNode("wrapUp", wrapUp)
      .addEdge(START, "prepare")
      .addConditionalEdges(
        "prepare",
        (s: State) => {
          // (aborted / completed: a fork invocation's run ended in its first prepare, phase D)
          if (s.outcome !== null) return END;
          return s.budgetWrapUp === true || (maxSteps !== undefined && s.step > maxSteps)
            ? "wrapUp"
            : "model";
        },
        ["model", "wrapUp", END],
      )
      .addConditionalEdges(
        "model",
        (s: State) => {
          if (s.budgetWrapUp === true) return "wrapUp";
          if (s.outcome !== null) return END;
          // a truncated step has no tool calls to run (providers drop a cut-off one)
          return s.lastStopReason === "max_tokens" ? "prepare" : "tools";
        },
        ["tools", "prepare", "wrapUp", END],
      )
      .addEdge("tools", "prepare")
      .addEdge("wrapUp", END)
      .compile({ checkpointer: this.saver });
  }
}

function isHumanUserMessage(
  e: Awaited<ReturnType<LoopContext["pendingAbsorbable"]>>[number],
): boolean {
  return (
    e.type === "user_message" &&
    !e.payload.schedule &&
    !e.payload.automationEvent &&
    !e.payload.dispatch
  );
}

function wrapUpOutcome(aborted: boolean, timedOut: boolean, budget: boolean): EndKind {
  if (aborted && !timedOut) return "aborted";
  if (budget) return "budget";
  return "max_steps";
}
