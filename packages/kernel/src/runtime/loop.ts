import type { ConversationSource } from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../agents/definition.js";
import type { KernelConfig } from "../config/schema.js";
import type { AbsorbableEvent } from "../conversations/events.js";
import type { OrgRole } from "../orgs/roles.js";
import type { StreamSink } from "./model-call.js";

/** 一次运行交给 loop 的上下文（spec 4.4）。 */
export interface LoopContext {
  /** 会话所属组织。 */
  orgId: string;
  conversationId: string;
  runId: string;
  /** 会话的 agent（工具调用上下文、策略判定用）。 */
  agentId: string;
  /** 发起本次运行的人（对话发起人）：工具调用用其个人凭据，审计记为 actor。 */
  triggerAccountId: string;
  /** The conversation's source, read once per run (memory plugin spec §6.2). */
  source: ConversationSource;
  /** The conversation's owner (`conversations.account_id`); plugin tool handlers receive it. */
  ownerAccountId: string;
  /** The trigger account's org role when the run starts; plugin tool handlers receive it. */
  role: OrgRole;
  agent: AgentDefinition;
  agentVersion: number;
  /** 用户中止或到达 deadline 时触发：进行中的模型调用立即停下。 */
  signal: AbortSignal;
  /**
   * 停机信号（与用户中止不同）：loop 在下一个步骤边界返回 `interrupted`，不打断进行中的步骤。
   */
  shutdown: AbortSignal;
  sink: StreamSink;
  /** Restore the last durable cursor before a guard can end this run without absorbing new input. */
  restoreConsumed?(seq: number): void;
  /** Only live web chat roots triggered by a person's message may ask to continue. */
  humanRoot?: boolean;
  /**
   * 下一个步骤间隙要吸收的事件：返回 seq > afterSeq 的可吸收事件（`user_message`、
   * `background_task_finished` 与 `subagent_delivery`, `isAbsorbable`；且只含本轮开始时尚未被消费的，
   * 即 seq 也大于会话的 `consumed_seq`），按 seq 升序。loop 记录吸收到的最大 seq 作为 `consumedUpToSeq`。
   */
  pendingAbsorbable(afterSeq: number): Promise<AbsorbableEvent[]>;
  /**
   * The run's limits; an absent one is no limit (`runtime.maxSteps` / `runtime.maxRunSeconds` 0):
   * `maxSteps` model steps before the final wrap-up, `deadline` in epoch ms.
   */
  limits: { maxSteps?: number; deadline?: number };
  /**
   * Kind of the conversation: plugin hooks fire for `chat` and `subagent` (F10, P-18, sub-agents
   * spec §11). Eval replays pass `eval`; when absent, hooks do not fire.
   */
  conversationKind?: "chat" | "eval" | "subagent";
  /**
   * Set for a sub-agent's run (phase C): the dispatch this run serves. Its tools use the root
   * conversation's sandbox (spec §10.1), and it dispatches sub-agents only while its depth is
   * below `subagents.maxDepth` (agent map spec §4.1).
   */
  parent?: SubagentParent;
  /**
   * The run is a sub-agent's without a live `parent`: a child case's eval replay. Its requests
   * offer the message tools a sub-agent has (`SendMessage`, `SubagentHandback`), as the recorded
   * run's did; not for a fork invocation's child (`SubagentParent.forSkill`). Implied by `parent`.
   */
  subagent?: boolean;
}

/** Where a sub-agent's run was dispatched from (its `subagent_dispatches` row). */
export interface SubagentParent {
  conversationId: string;
  runId: string;
  callId: string;
  /**
   * The parent conversation's depth below the root (0: the parent is the root); this run's own
   * depth is one more (agent map spec §6, `conversations.subagent_depth`).
   */
  depth: number;
  /** The root conversation of the tree: its sandbox is the one every sub-agent works in. */
  rootConversationId: string;
  /**
   * The child runs another org agent than its parent conversation's (§5.5, `template.source`
   * `agent`): only then the parent agent's current policies are read on top of its own.
   */
  otherAgent?: boolean;
  /**
   * The tree's budget run of this child run (agent map spec §6): the run's own `budget_run_id`
   * (a dispatched run's, or a wake run's current window of the root), else its dispatch row's, read
   * once when the run starts. The loop's budget check and the token counter (`appendCounted`) use
   * it; absent only when unknown, then read with `budgetRunOf(runId)` (the parent run's window,
   * stale for a wake run, whose `runId` is the first dispatch's).
   */
  budgetRunId?: string;
  /**
   * The run is a person's fork invocation's child (phase D, its dispatch's `for_skill`): its parent
   * run waits for its final reply as the skill's report, so it gets neither `SubagentHandback` nor
   * `SendMessage` to its parent (agent map spec §5.4: the fork's behaviour does not change).
   */
  forSkill?: boolean;
}

/**
 * 运行在等什么人处理：审批（`approvals` 行）或输入请求（`questions` 行，统一承载 `AskUserQuestion`、
 * 插件工具的 `input_required` 与 MCP elicitation）。`expiresAt` 为 ISO 时间。
 * `subagents` (phase C, spec §7.2): sub-agents dispatched in a step are still running; the id is
 * `sa-<runId>-<step>` (no `:`, it is part of BullMQ job ids).
 */
export interface WaitingFor {
  kind: "approval" | "input" | "subagents";
  id: string;
  expiresAt: string;
  /** `subagents` only: the step whose sub-agents the run waits for (its timeout stops them). */
  step?: number;
}

/**
 * Idempotency key of a parent's `subagent_waiting` event: one per child run and wait (an approval
 * or question id, or `connect-<callId>` for a connect card).
 */
export const subagentWaitingIdemKey = (childRunId: string, waitId: string): string =>
  `subagent_waiting:${childRunId}:${waitId}`;

/** The id of a run's `subagents` wait in `step` (part of BullMQ job ids, so no `:`). */
export const subagentsWaitId = (runId: string, step: number): string => `sa-${runId}-${step}`;

export type LoopOutcome =
  /**
   * `budget`: a sub-agent run stopped at its parent run's token cap (phase C). `max_output`: the
   * model's steps kept stopping at the output token limit (issue #951).
   */
  | {
      kind: "completed" | "max_steps" | "max_duration" | "budget" | "max_output";
      consumedUpToSeq: number;
    }
  | { kind: "aborted"; byAccountId?: string }
  /** 停机：已在步骤边界保存好进度，任务需要回到队列。 */
  | { kind: "interrupted" }
  /** 等待人处理：checkpoint 停在 tools 节点之前，处理后从这里续跑。 */
  | { kind: "suspended"; waitingFor: WaitingFor };

export interface AgentLoop {
  run(ctx: LoopContext): Promise<LoopOutcome>;
}

/**
 * The wait of a step whose sub-agents still run (spec §7.2): id `sa-<runId>-<step>`, expiring after
 * the approval timeout plus one run's duration plus 10 minutes (a child may itself wait for an
 * approval); the timeout is a safety net. Without a run duration limit (`runtime.maxRunSeconds` 0)
 * it is the approval timeout plus 10 minutes.
 */
export function subagentsWait(
  runId: string,
  step: number,
  config: Pick<KernelConfig, "tools" | "runtime">,
  now = Date.now(),
): WaitingFor {
  const ms =
    config.tools.approvalTimeoutHours * 3_600_000 + config.runtime.maxRunSeconds * 1000 + 600_000;
  return {
    kind: "subagents",
    id: subagentsWaitId(runId, step),
    expiresAt: new Date(now + ms).toISOString(),
    step,
  };
}
