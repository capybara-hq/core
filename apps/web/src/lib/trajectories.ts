import type { Span, StatusMark } from "@capybara-hq/design";
import { apiFetch } from "./api";
import type { SubagentEndStatus } from "./conversations";
import { extensionLabel } from "./extension-label";
import { type PagedArgs, pageQueryOf, type SnapshotPage } from "./paged-url";
import type { PersonRef } from "./people";
import { toolLabelOfKey, toolLabelText } from "./tool-label";
import type { UsageCost } from "./usage-cost";

/**
 * 内核轨迹 API 的类型（`packages/kernel/src/evals/trajectory*.ts`；只声明界面用到的字段）。Web 层不 import 内核代码。
 * - 列表：`GET /orgs/:orgId/trajectories`（组织管理员看全部，agent 负责人看自己负责的；不写审计）；
 * - 详情：`GET /orgs/:orgId/trajectories/:conversationId?limit&before|runId`（按运行分页；每次查看写审计）。
 */

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputImages?: number;
}

export interface TrajectoryModelCall {
  seq: number;
  step: number;
  attempt: number;
  provider: string;
  model: string;
  fallback: boolean;
  startedAt: string;
  latencyMs: number | null;
  outcome: "ok" | "failed" | "pending";
  usage: ModelUsage | null;
  /** 估算成本（币种见详情的 `currency`）；没有用量或没有价格时为 null。 */
  cost: UsageCost | null;
  request: {
    params: Record<string, string | number | boolean>;
    tools: { key: string; specHash: string }[];
    [key: string]: unknown;
  };
}

/** A plugin policy hook's denial: cause and sanitized reason (raw hook errors are in the audit log). */
export interface TrajectoryHookDenial {
  plugin: string;
  reason: string;
  cause: "deny" | "hook_error" | "timeout" | "release_queue_full";
}

export interface TrajectoryToolCall {
  callId: string;
  step: number;
  toolKey: string;
  input: unknown;
  startedAt: string | null;
  durationMs: number | null;
  result: { content: string; isError: boolean; outputId?: string } | null;
  approval: {
    approvalId: string;
    requestedAt: string;
    decision: "approved" | "denied" | "expired" | "cancelled" | "skipped" | "superseded" | null;
    scope?: "once" | "session" | "always";
    byAccountId: string | null;
    decidedAt: string | null;
  } | null;
  question: {
    questionId: string;
    askedAt: string;
    /** `skipped`: the run's starter sent a message instead of answering. */
    outcome: "answered" | "skipped" | "expired" | "cancelled" | "woken" | null;
    byAccountId: string | null;
    /** `skipped` only: the seq of the user message that skipped it. */
    skippedBySeq?: number;
  } | null;
  /** A `tool.preExecute` policy hook denied the call. */
  hookDenied?: TrajectoryHookDenial;
  /** An `agent` call that dispatched (or resumed) a sub-agent: its conversation and run end. */
  subagent?: {
    subagentId: string;
    childRunId: string;
    agentType: string;
    resumed: boolean;
    status: SubagentEndStatus | "running";
  };
}

export interface TrajectoryStep {
  step: number;
  /** A `model.request` policy hook denied the step's request (that attempt was never sent). */
  modelHookDenied?: TrajectoryHookDenial & { attempt?: number };
  modelCalls: TrajectoryModelCall[];
  toolCalls: TrajectoryToolCall[];
  text: string;
  stopReason: string | null;
}

export interface TrajectoryRun {
  runId: string;
  agentVersion: number;
  triggerAccountId: string;
  startedAt: string;
  endedAt: string | null;
  end: { kind: "finished" | "failed" | "aborted"; detail: string } | null;
  steps: TrajectoryStep[];
  totals: {
    usage: ModelUsage;
    cost: UsageCost;
    modelCalls: number;
    toolCalls: number;
    durationMs: number | null;
  };
}

export interface TrajectoryDetail {
  conversation: {
    id: string;
    agentId: string;
    accountId: string;
    title: string | null;
    kind: "chat" | "eval" | "subagent";
    /** A sub-agent's conversation: the parent call that first dispatched it. */
    parent?: { conversationId: string; runId: string; callId: string };
  };
  /** 本页的运行，按时间正序。 */
  runs: TrajectoryRun[];
  /** Every account the runs name (and the conversation's owner), by id; absent = departed. */
  people: Record<string, PersonRef>;
  /** 更早一页的游标（作为 `before` 传回）；没有更早的运行为 null。 */
  next?: string | null;
}

/** 运行状态（`runs.status`）。 */
export const RUN_STATUSES = [
  "queued",
  "running",
  "waiting",
  "completed",
  "failed",
  "aborted",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

type MarkStatus = Parameters<typeof StatusMark>[0]["status"];

/** 运行状态在 `StatusMark` 上的编码（spec §2.4：中止按已取消显示）。 */
export const runStatusMark = (s: RunStatus): MarkStatus => {
  if (s === "completed") return "success";
  if (s === "aborted") return "cancelled";
  return s;
};

export interface TrajectoryListItem {
  conversationId: string;
  agentId: string;
  agentName: string;
  accountId: string;
  title: string | null;
  updatedAt: string;
  lastRun: { runId: string; status: RunStatus; startedAt: string | null } | null;
}

const org = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}`;

const query = (params: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s === "" ? "" : `?${s}`;
};

/** The trajectory list's filters as the address holds them (`""`: any). */
export type TrajectoryFilters = { agentId: string; status: string };
export const TRAJECTORY_BLANK: TrajectoryFilters = { agentId: "", status: "" };

/**
 * A page of the trajectory list by number on a time snapshot (table pagination spec §2.3); an
 * unknown status is no filter.
 */
export const listTrajectories = (orgId: string, args: PagedArgs<TrajectoryFilters>) =>
  apiFetch<SnapshotPage<TrajectoryListItem>>(
    `${org(orgId)}/trajectories?${pageQueryOf(
      {
        ...args,
        filters: {
          ...args.filters,
          status: (RUN_STATUSES as readonly string[]).includes(args.filters.status)
            ? args.filters.status
            : "",
        },
      },
      { asOf: "time" },
    )}`,
  );

/** 按运行分页读轨迹：最新的 `limit` 次运行，或 `before` 之前的 `limit` 次。 */
export const getTrajectory = (
  orgId: string,
  conversationId: string,
  q: { limit: number; before?: string },
) =>
  apiFetch<TrajectoryDetail>(
    `${org(orgId)}/trajectories/${encodeURIComponent(conversationId)}${query({ limit: q.limit, before: q.before })}`,
  );

/** 瀑布图里一个 span 对应的轨迹对象（详情区按它渲染）。 */
export type SpanSource =
  | { kind: "run"; run: TrajectoryRun }
  | { kind: "step"; run: TrajectoryRun; step: TrajectoryStep }
  | { kind: "model"; run: TrajectoryRun; call: TrajectoryModelCall }
  | { kind: "tool"; run: TrajectoryRun; call: TrajectoryToolCall }
  | { kind: "approval"; run: TrajectoryRun; call: TrajectoryToolCall }
  | { kind: "question"; run: TrajectoryRun; call: TrajectoryToolCall };

/** 本次请求的输入总量（未缓存 + 缓存读 + 缓存写，见 SDK `ModelUsage`）。 */
export const inputTotal = (u: ModelUsage) => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;

const grouped = new Intl.NumberFormat("en-US");

/** 瀑布 span 的名称（界面文案，调用方按语言给出）。模型与工具 span 用供应商 / 模型名与工具 key，不翻译。 */
export interface SpanLabels {
  run(version: number): string;
  step(n: number): string;
  approval: string;
  question: string;
}

/**
 * 由轨迹推出瀑布图的 span 与各 span 的来源。层级：run → step → model / tool → wait（审批、提问），按深度优先排列；
 * `startMs` 相对最早一次运行的开始。未结束的为 pending、时长 null；失败 / 中止的运行、出错或没有结果就结束的工具、
 * 运行已结束却仍为 pending 的模型调用为 error。
 */
type SpanStatus = Span["status"];

function runSpanStatus(end: TrajectoryRun["end"]): SpanStatus {
  if (end === null) return "pending";
  return end.kind === "finished" ? "ok" : "error";
}

function modelSpanStatus(outcome: TrajectoryModelCall["outcome"], ended: boolean): SpanStatus {
  if (outcome === "ok") return "ok";
  if (outcome === "failed" || ended) return "error";
  return "pending";
}

function toolSpanStatus(result: TrajectoryToolCall["result"], ended: boolean): SpanStatus {
  if (result === null) return ended ? "error" : "pending";
  return result.isError ? "error" : "ok";
}

function approvalSpanStatus(
  decision: NonNullable<TrajectoryToolCall["approval"]>["decision"],
  ended: boolean,
): SpanStatus {
  if (decision === null) return ended ? "error" : "pending";
  return decision === "approved" ? "ok" : "error";
}

function questionSpanStatus(
  outcome: NonNullable<TrajectoryToolCall["question"]>["outcome"],
  ended: boolean,
): SpanStatus {
  if (outcome === null) return ended ? "error" : "pending";
  return outcome === "answered" || outcome === "skipped" ? "ok" : "error";
}

function stepSpanStatus(pending: boolean, last: TrajectoryModelCall | undefined): SpanStatus {
  if (pending) return "pending";
  return last === undefined || last.outcome !== "ok" ? "error" : "ok";
}

type SpanBuilder = {
  add: (span: Span, source: SpanSource) => Span;
  off: (iso: string) => number;
  diff: (from: string, to: string) => number;
  labels: SpanLabels;
};

function indexModelCalls(
  run: TrajectoryRun,
  step: TrajectoryStep,
  stepId: string,
  ended: boolean,
  builder: SpanBuilder,
  children: Span[],
): void {
  for (const call of step.modelCalls) {
    const meta =
      call.usage === null
        ? undefined
        : `↑${grouped.format(inputTotal(call.usage))} ↓${grouped.format(call.usage.outputTokens)}`;
    children.push(
      builder.add(
        {
          id: `model:${run.runId}:${call.seq}`,
          parentId: stepId,
          kind: "model",
          // A recorded call carries no providers list: the provider id stands in.
          label: `${extensionLabel({ name: call.provider }, "en")}/${call.model}`,
          startMs: builder.off(call.startedAt),
          durationMs: call.latencyMs,
          // A call that never recorded a result after the run ended is treated as failed.
          status: modelSpanStatus(call.outcome, ended),
          ...(meta !== undefined && { meta }),
        },
        { kind: "model", run, call },
      ),
    );
  }
}

function indexToolCalls(
  run: TrajectoryRun,
  step: TrajectoryStep,
  stepId: string,
  ended: boolean,
  builder: SpanBuilder,
  children: Span[],
): void {
  for (const call of step.toolCalls) {
    const toolId = `tool:${run.runId}:${call.callId}`;
    const start =
      call.startedAt ??
      call.approval?.requestedAt ??
      call.question?.askedAt ??
      step.modelCalls.at(-1)?.startedAt ??
      run.startedAt;
    children.push(
      builder.add(
        {
          id: toolId,
          parentId: stepId,
          kind: "tool",
          label: toolLabelText(toolLabelOfKey(call.toolKey)),
          startMs: builder.off(start),
          durationMs: call.durationMs,
          status: toolSpanStatus(call.result, ended),
        },
        { kind: "tool", run, call },
      ),
    );
    const ap = call.approval;
    if (ap !== null) {
      children.push(
        builder.add(
          {
            id: `approval:${run.runId}:${ap.approvalId}`,
            parentId: toolId,
            kind: "wait",
            label: builder.labels.approval,
            startMs: builder.off(ap.requestedAt),
            durationMs: ap.decidedAt === null ? null : builder.diff(ap.requestedAt, ap.decidedAt),
            status: approvalSpanStatus(ap.decision, ended),
          },
          { kind: "approval", run, call },
        ),
      );
    }
    const q = call.question;
    if (q !== null) {
      children.push(
        builder.add(
          {
            id: `question:${run.runId}:${q.questionId}`,
            parentId: toolId,
            kind: "wait",
            label: builder.labels.question,
            startMs: builder.off(q.askedAt),
            durationMs: null,
            status: questionSpanStatus(q.outcome, ended),
          },
          { kind: "question", run, call },
        ),
      );
    }
  }
}

function indexRunStep(
  run: TrajectoryRun,
  step: TrajectoryStep,
  runId: string,
  ended: boolean,
  builder: SpanBuilder,
): void {
  const stepId = `step:${run.runId}:${step.step}`;
  const stepSpan = builder.add(
    {
      id: stepId,
      parentId: runId,
      kind: "step",
      label: builder.labels.step(step.step),
      startMs: 0,
      durationMs: null,
      status: "ok",
    },
    { kind: "step", run, step },
  );
  const children: Span[] = [];
  indexModelCalls(run, step, stepId, ended, builder, children);
  indexToolCalls(run, step, stepId, ended, builder, children);
  const start =
    children.length === 0
      ? builder.off(run.startedAt)
      : Math.min(...children.map((c) => c.startMs));
  const pending = children.some((c) => c.status === "pending");
  const end = Math.max(start, ...children.map((c) => c.startMs + (c.durationMs ?? 0)));
  stepSpan.startMs = start;
  stepSpan.durationMs = pending ? null : end - start;
  stepSpan.status = stepSpanStatus(pending, step.modelCalls.at(-1));
}

export function indexTrajectory(
  runs: readonly TrajectoryRun[],
  labels: SpanLabels,
): {
  spans: Span[];
  sources: Map<string, SpanSource>;
} {
  const spans: Span[] = [];
  const sources = new Map<string, SpanSource>();
  if (runs.length === 0) return { spans, sources };
  const base = Math.min(...runs.map((r) => Date.parse(r.startedAt)));
  const builder: SpanBuilder = {
    off: (iso: string) => Date.parse(iso) - base,
    diff: (from: string, to: string) => Date.parse(to) - Date.parse(from),
    add: (span: Span, source: SpanSource) => {
      spans.push(span);
      sources.set(span.id, source);
      return span;
    },
    labels,
  };

  for (const run of runs) {
    const ended = run.end !== null;
    const runId = `run:${run.runId}`;
    builder.add(
      {
        id: runId,
        kind: "run",
        label: labels.run(run.agentVersion),
        startMs: builder.off(run.startedAt),
        durationMs: run.totals.durationMs,
        status: runSpanStatus(run.end),
      },
      { kind: "run", run },
    );
    for (const step of run.steps) indexRunStep(run, step, runId, ended, builder);
  }
  return { spans, sources };
}

/** 瀑布图的 span（见 {@link indexTrajectory}）。 */
export function trajectorySpans(runs: TrajectoryRun[], labels: SpanLabels): Span[] {
  return indexTrajectory(runs, labels).spans;
}
